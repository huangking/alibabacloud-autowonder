import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  AcpClient,
  extractCatalogModelsFromConfigOptions,
  matchAcpModelOptionValue,
  matchAcpReasoningEffortValue,
  resolveAcpCommand,
} from '../src/acp-client.mjs';
import { CatalogHandler } from '../src/catalog-handler.mjs';
import { parseConnectArgs } from '../src/cli-args.mjs';
import { ConversationHandler } from '../src/conversation-handler.mjs';
import { DispatchHandler } from '../src/dispatch-handler.mjs';
import { DispatchRequestsBridge } from '../src/dispatch-requests-bridge.mjs';
import { parseZipEntries, unpackPackageZip } from '../src/package-unpacker.mjs';
import { PROTOCOL_FEATURES } from '../src/ws-client.mjs';

const FAKE_SERVER = path.resolve(import.meta.dirname, 'fake-acp-server.mjs');

/** Builds a minimal valid ZIP archive with deflate entries for unit testing. */
function makeZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.from(content, 'utf8');
    const compressed = deflateRawSync(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

test('parseConnectArgs parses AutoWonder connect command flags cleanly', () => {
  const cfg = parseConnectArgs([
    'connect',
    '--ws-url', 'ws://localhost:7001/ws/executor',
    '--token', 'exec_secret',
    '--executor-id', '42',
    '--provider', 'dsh',
    '--memory-mode', 'platform',
    '--max-tasks', '3',
    '--model', 'deepseek-v4-pro',
    '--reasoning-effort', 'high',
    '--debug',
  ]);
  assert.equal(cfg.executorId, 42);
  assert.equal(cfg.provider, 'dsh');
  assert.equal(cfg.maxTasks, 3);
  assert.equal(cfg.model, 'deepseek-v4-pro');
  assert.equal(cfg.reasoningEffort, 'high');
  assert.equal(cfg.debug, true);

  const copilotCfg = parseConnectArgs([
    'connect',
    '--ws-url', 'ws://localhost:7001/ws/executor',
    '--token', 'exec_secret',
    '--executor-id', '43',
    '--provider', 'copilot',
  ]);
  assert.equal(copilotCfg.provider, 'copilot');
  assert.equal(copilotCfg.model, 'auto');

  const resolvedCopilot = resolveAcpCommand('copilot');
  assert.ok(resolvedCopilot.args.includes('--acp'));
  assert.ok(resolvedCopilot.args.includes('--allow-all'));
});

test('unpackPackageZip mirrors bundled skills into .dsh/skills and .github/skills and rejects path traversal', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'aw-harness-zip-'));
  try {
    const zip = makeZip({
      'workitem.md': '# Test Task\nHello',
      'skills/admin-sec/SKILL.md': '---\nname: admin-sec\n---\nInstructions',
    });
    const entries = await unpackPackageZip(zip, path.join(tmp, 'pkg'), path.join(tmp, 'ws'));
    assert.equal(entries.size, 2);
    assert.equal(await readFile(path.join(tmp, 'pkg/workitem.md'), 'utf8'), '# Test Task\nHello');
    assert.equal(
      await readFile(path.join(tmp, 'ws/.dsh/skills/admin-sec/SKILL.md'), 'utf8'),
      '---\nname: admin-sec\n---\nInstructions',
    );
    assert.equal(
      await readFile(path.join(tmp, 'ws/.github/skills/admin-sec/SKILL.md'), 'utf8'),
      '---\nname: admin-sec\n---\nInstructions',
    );

    const badZip = makeZip({ '../evil.txt': 'nope' });
    assert.throws(() => parseZipEntries(badZip), /Path traversal/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('AcpClient + CatalogHandler + ConversationHandler + DispatchHandler end-to-end with fake ACP server', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'aw-harness-e2e-'));
  const taskZip = makeZip({
    'workitem.md': '# Draft memo\nPlease summarize.',
    'identity.json': JSON.stringify({ name: 'Admin Secretary', responsibilities: 'Draft crisp memos.' }),
    'sdlc.json': JSON.stringify({ steps: [{ order: 1, name: 'Draft', kind: 'WORK', instruction: 'Write memo.' }] }),
    'skills/memo/SKILL.md': '---\nname: memo\n---\nUse bullet points.',
  });

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/zip' });
    res.end(taskZip);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const sentFrames = [];
  const config = {
    wsUrl: `ws://127.0.0.1:${port}/ws/executor`,
    token: 'tok',
    executorId: 7,
    provider: 'dsh',
    maxTasks: 2,
    memoryMode: 'platform',
    model: 'deepseek-v4-pro',
    reasoningEffort: 'high',
    workspaceRoot: tmp,
    debug: false,
  };
  const acpCommand = { command: process.execPath, args: [FAKE_SERVER] };
  const sendFrame = (frame) => sentFrames.push(frame);

  try {
    // 1. Model catalog discovery via ACP configOptions
    const catalogHandler = new CatalogHandler({ config, acpCommand, sendFrame, log: () => {} });
    await catalogHandler.handleCatalogRequest({
      type: 'QODER_MODEL_CATALOG_REQUEST',
      requestId: 'req-1',
      executorId: 7,
      provider: 'dsh',
    });
    const catalogReply = sentFrames.find((f) => f.type === 'QODER_MODEL_CATALOG_RESULT');
    assert.ok(catalogReply);
    assert.equal(catalogReply.success, true);
    assert.deepEqual(catalogReply.models.map((m) => m.id), ['deepseek-v4-flash', 'deepseek-v4-pro']);

    // Verify option matcher directly
    const probeClient = new AcpClient({ ...acpCommand, cwd: tmp, log: () => {} });
    const created = await probeClient.newSession({ cwd: tmp });
    assert.equal(
      matchAcpModelOptionValue(created.configOptions, 'deepseek-v4-pro'),
      JSON.stringify(['deepseek-official', 'deepseek-v4-pro']),
    );
    assert.equal(extractCatalogModelsFromConfigOptions(created.configOptions).length, 2);
    await probeClient.dispose();

    // 2. Multi-turn conversation with MCP token, env injection, streaming events, and session resume
    const convHandler = new ConversationHandler({
      config,
      httpBaseUrl: `http://127.0.0.1:${port}`,
      acpCommand,
      sendFrame,
      log: () => {},
    });
    await convHandler.handleTurn({
      type: 'CONVERSATION_TURN',
      conversationId: 101,
      turnId: 1,
      content: 'Hello secretary',
      systemPrompt: 'You are an admin secretary.',
      mcpToken: 'mcp-tok-1',
      environmentVariables: { DEEPSEEK_API_KEY: 'dummy-deepseek-api-key' },
    });
    const ack1 = sentFrames.find((f) => f.type === 'CONVERSATION_TURN_ACK' && f.turnId === 1);
    assert.equal(ack1.status, 'SUCCESS');
    assert.ok(ack1.sessionId.startsWith('dsh-sess-'));
    assert.match(ack1.replyMarkdown, /mcp=1,key=true,perm=allow-once/);
    assert.ok(sentFrames.some((f) => f.type === 'CONVERSATION_TURN_EVENT' && f.turnId === 1 && f.eventType === 'text'));

    // Second turn resumes same sessionId
    await convHandler.handleTurn({
      type: 'CONVERSATION_TURN',
      conversationId: 101,
      turnId: 2,
      cliSessionRef: ack1.sessionId,
      content: 'Follow up',
      mcpToken: 'mcp-tok-2',
      environmentVariables: { DEEPSEEK_API_KEY: 'dummy-deepseek-api-key' },
    });
    const ack2 = sentFrames.find((f) => f.type === 'CONVERSATION_TURN_ACK' && f.turnId === 2);
    assert.equal(ack2.status, 'SUCCESS');
    assert.equal(ack2.sessionId, ack1.sessionId);
    assert.match(ack2.replyMarkdown, /turn=2/);
    await convHandler.dispose();

    // 3. Workitem TASK_DISPATCH download, unpack, execute, progress, and TASK_RESULT
    const dispatchHandler = new DispatchHandler({
      config,
      httpBaseUrl: `http://127.0.0.1:${port}`,
      acpCommand,
      sendFrame,
      log: () => {},
    });
    await dispatchHandler.handleDispatch({
      type: 'TASK_DISPATCH',
      dispatchId: 505,
      attempt: 1,
      downloadUrl: `http://127.0.0.1:${port}/pkg.zip`,
      dispatchMcpToken: 'dispatch-mcp-tok',
      environmentVariables: { DEEPSEEK_API_KEY: 'dummy-deepseek-api-key' },
    });
    assert.ok(sentFrames.some((f) => f.type === 'TASK_ACK' && f.dispatchId === 505));
    assert.ok(sentFrames.some((f) => f.type === 'TASK_PROGRESS' && f.dispatchId === 505));
    const result = sentFrames.find((f) => f.type === 'TASK_RESULT' && f.dispatchId === 505);
    assert.equal(result.success, true);
    assert.match(result.resultSummary, /Draft memo/);
    await dispatchHandler.dispose();
  } finally {
    server.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('GitHub Copilot CLI ACP mode supports catalog discovery, active session reuse, and session/load recovery', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'aw-harness-copilot-'));
  const sentFrames = [];
  const config = {
    wsUrl: 'ws://127.0.0.1:7001/ws/executor',
    token: 'tok',
    executorId: 8,
    provider: 'copilot',
    maxTasks: 2,
    memoryMode: 'platform',
    model: 'claude-sonnet-4.5',
    reasoningEffort: 'high',
    workspaceRoot: tmp,
    debug: false,
  };
  const acpCommand = { command: process.execPath, args: [FAKE_SERVER, '--mode', 'copilot'] };
  const sendFrame = (frame) => sentFrames.push(frame);

  try {
    // 1. Dynamic model catalog discovery via flat Copilot configOptions
    const catalogHandler = new CatalogHandler({ config, acpCommand, sendFrame, log: () => {} });
    await catalogHandler.handleCatalogRequest({
      type: 'QODER_MODEL_CATALOG_REQUEST',
      requestId: 'copilot-req-1',
      executorId: 8,
      provider: 'copilot',
    });
    const catalogReply = sentFrames.find((f) => f.type === 'QODER_MODEL_CATALOG_RESULT');
    assert.ok(catalogReply);
    assert.equal(catalogReply.success, true);
    assert.deepEqual(catalogReply.models.map((m) => m.id), ['auto', 'claude-sonnet-4.5', 'gpt-5.4']);

    // 2. Multi-turn conversation: Turn 2 reuses active session (no duplicate session/load),
    // and Turn 3 (after env change triggers child restart) recovers via session/load!
    const convHandler = new ConversationHandler({
      config,
      httpBaseUrl: 'http://127.0.0.1:7001',
      acpCommand,
      sendFrame,
      log: () => {},
    });
    await convHandler.handleTurn({
      type: 'CONVERSATION_TURN',
      conversationId: 201,
      turnId: 1,
      content: 'Turn 1 prompt',
      mcpToken: 'mcp-tok-1',
      environmentVariables: { COPILOT_GITHUB_TOKEN: 'dummy-copilot-token-1' },
    });
    const ack1 = sentFrames.find((f) => f.type === 'CONVERSATION_TURN_ACK' && f.turnId === 1);
    assert.equal(ack1.status, 'SUCCESS');
    assert.ok(ack1.sessionId.startsWith('copilot-sess-'));
    assert.match(ack1.replyMarkdown, /turn=1,mcp=1,key=true,perm=allow-once,model=claude-sonnet-4\.5/);

    // Turn 2 on same live process: must NOT call session/load (which throws "already loaded")
    await convHandler.handleTurn({
      type: 'CONVERSATION_TURN',
      conversationId: 201,
      turnId: 2,
      cliSessionRef: ack1.sessionId,
      content: 'Turn 2 prompt',
      mcpToken: 'mcp-tok-2',
      environmentVariables: { COPILOT_GITHUB_TOKEN: 'dummy-copilot-token-1' },
    });
    const ack2 = sentFrames.find((f) => f.type === 'CONVERSATION_TURN_ACK' && f.turnId === 2);
    assert.equal(ack2.status, 'SUCCESS');
    assert.equal(ack2.sessionId, ack1.sessionId);
    assert.match(ack2.replyMarkdown, /turn=2/);

    // Turn 3 with rotated token (restarts ACP child): must recover session via session/load
    await convHandler.handleTurn({
      type: 'CONVERSATION_TURN',
      conversationId: 201,
      turnId: 3,
      cliSessionRef: ack1.sessionId,
      content: 'Turn 3 after restart',
      mcpToken: 'mcp-tok-3',
      environmentVariables: { COPILOT_GITHUB_TOKEN: 'dummy-copilot-token-2' },
    });
    const ack3 = sentFrames.find((f) => f.type === 'CONVERSATION_TURN_ACK' && f.turnId === 3);
    assert.equal(ack3.status, 'SUCCESS');
    assert.equal(ack3.sessionId, ack1.sessionId);
    assert.match(ack3.replyMarkdown, /turn=11/);

    await convHandler.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('PROTOCOL_FEATURES advertises DISPATCH_REQUESTS_V1 and conversation/cleanup capabilities', () => {
  for (const required of [
    'AGENT_ENVIRONMENT_VARIABLES_V1',
    'TASK_MODEL_SELECTION_V1',
    'QODER_MODEL_CATALOG_V1',
    'CONVERSATION_TURN_EVENT',
    'CONVERSATION_TURN_CANCEL',
    'DISPATCH_REQUESTS_V1',
    'WORKITEM_WORKSPACE_CLEANUP',
  ]) {
    assert.ok(PROTOCOL_FEATURES.includes(required), `missing protocol feature: ${required}`);
  }
});

test('DISPATCH_REQUESTS_V1 MCP bridge and DispatchHandler human approval + revision loop', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'aw-harness-req-'));
  const taskZip = makeZip({
    'workitem.md': '# Fix checkout bug\nResolve race condition.',
    'teammates/BA/conclusion.md': 'BA analysis: reproduce via concurrent cart updates.',
    'sdlc.json': JSON.stringify({
      sdlcId: '90',
      currentStepId: '901',
      steps: [
        {
          id: '901',
          name: 'Implement & Verify Fix',
          kind: 'WORK',
          instruction: 'Fix the bug and request approval.',
          gatePolicy: { humanApprovalRequired: true, askWhenUnclear: true },
        },
      ],
    }),
  });

  const createdRequests = [];
  let nextReqId = 100;
  const pollCounts = new Map();

  const server = http.createServer(async (req, res) => {
    if (req.url === '/pkg.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(taskZip);
      return;
    }
    if (req.headers.authorization !== 'Bearer exec-tok-99') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'unauthorized' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/daemon/dispatches/777/requests') {
      let raw = '';
      for await (const chunk of req) raw += chunk.toString('utf8');
      const body = JSON.parse(raw);
      const id = nextReqId++;
      const record = { id, dispatchId: 777, kind: body.kind, key: body.key, body, status: 'PENDING', answer: null };
      createdRequests.push(record);
      pollCounts.set(id, 0);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(record));
      return;
    }
    const getMatch = req.method === 'GET' && req.url?.match(/^\/api\/daemon\/dispatches\/777\/requests\/(\d+)$/);
    if (getMatch) {
      const id = Number(getMatch[1]);
      const record = createdRequests.find((r) => r.id === id);
      const count = (pollCounts.get(id) || 0) + 1;
      pollCounts.set(id, count);
      if (count >= 2 && record.status === 'PENDING') {
        record.status = 'RESOLVED';
        if (record.kind === 'INPUT') {
          record.answer = { action: 'accept', content: { region: 'cn-hangzhou' } };
        } else {
          // Reject first approval request to test revision loop, approve second
          const approvalIdx = createdRequests.filter((r) => r.kind === 'APPROVAL').indexOf(record);
          record.answer = approvalIdx === 0
            ? { action: 'reject', content: { note: 'Please include rollback steps.' } }
            : { action: 'approve', content: {} };
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(record));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Directly test MCP JSON-RPC protocol on DispatchRequestsBridge
    const bridge = new DispatchRequestsBridge({
      httpBaseUrl: baseUrl,
      dispatchId: 777,
      attempt: 1,
      defaultStepId: '901',
      executorToken: 'exec-tok-99',
      pollIntervalMs: 20,
      log: () => {},
    });
    const mcpCfg = await bridge.start();
    const mcpCall = async (method, params) => {
      const r = await fetch(mcpCfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: mcpCfg.headers[0].value },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return r.json();
    };
    const initRes = await mcpCall('initialize', {});
    assert.ok(initRes.result?.capabilities?.tools);
    const toolsRes = await mcpCall('tools/list', {});
    assert.deepEqual(
      toolsRes.result.tools.map((t) => t.name),
      ['autowonder_request_human_input', 'autowonder_request_human_approval'],
    );
    const inputCallRes = await mcpCall('tools/call', {
      name: 'autowonder_request_human_input',
      arguments: {
        message: 'Which deployment region?',
        schema: { type: 'object', properties: { region: { type: 'string' } }, required: ['region'] },
      },
    });
    const parsedInput = JSON.parse(inputCallRes.result.content[0].text);
    assert.equal(parsedInput.status, 'RESOLVED');
    assert.equal(parsedInput.answer.content.region, 'cn-hangzhou');
    await bridge.close();

    // 2. Test DispatchHandler automatic humanApprovalRequired gate + reject-revision-approve loop
    const sentFrames = [];
    const dispatchHandler = new DispatchHandler({
      config: {
        wsUrl: `ws://127.0.0.1:${port}/ws/executor`,
        token: 'exec-tok-99',
        executorId: 8,
        provider: 'copilot',
        maxTasks: 2,
        memoryMode: 'platform',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        workspaceRoot: tmp,
        debug: false,
      },
      httpBaseUrl: baseUrl,
      acpCommand: { command: process.execPath, args: [FAKE_SERVER, '--mode', 'copilot'] },
      sendFrame: (frame) => sentFrames.push(frame),
      requestPollIntervalMs: 20,
      log: () => {},
    });

    await dispatchHandler.handleDispatch({
      type: 'TASK_DISPATCH',
      dispatchId: 777,
      attempt: 1,
      sdlcStepId: 901,
      downloadUrl: `${baseUrl}/pkg.zip`,
      dispatchMcpToken: 'dispatch-mcp-tok',
      environmentVariables: { COPILOT_GITHUB_TOKEN: 'dummy-copilot-token' },
    });

    const approvals = createdRequests.filter((r) => r.kind === 'APPROVAL');
    assert.equal(approvals.length, 2, 'expected initial approval + post-revision approval');
    assert.match(approvals[0].body.context.fingerprint, /^[0-9a-f]{64}$/);
    assert.match(approvals[1].body.context.fingerprint, /^[0-9a-f]{64}$/);
    assert.notEqual(approvals[0].key, approvals[1].key);

    const taskResult = sentFrames.find((f) => f.type === 'TASK_RESULT' && f.dispatchId === 777);
    assert.equal(taskResult.success, true);
    assert.match(taskResult.resultSummary, /Please include rollback steps/);
    assert.ok(sentFrames.some((f) => f.type === 'TASK_PROGRESS' && f.eventType === 'human_approval_requested'));
    assert.ok(sentFrames.some((f) => f.type === 'TASK_PROGRESS' && f.eventType === 'human_approval_rejected'));
    assert.ok(sentFrames.some((f) => f.type === 'TASK_PROGRESS' && f.eventType === 'human_approval_resolved'));
    await dispatchHandler.dispose();
  } finally {
    server.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('AcpClient uses longer npx init timeout, surfaces stderr on failure, and maps reasoning effort options', async () => {
  const npxClient = new AcpClient({ command: 'npx', args: ['-y', '@deepseek-ai/dsh@latest', '--profile', 'acp'] });
  assert.ok(npxClient.initTimeoutMs >= 240_000);

  const dshOptions = [
    {
      id: 'reasoning_effort',
      options: [
        { value: 'off', name: 'Off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    },
  ];
  assert.equal(matchAcpReasoningEffortValue(dshOptions, 'none'), 'off');
  assert.equal(matchAcpReasoningEffortValue(dshOptions, 'medium'), 'high');
  assert.equal(matchAcpReasoningEffortValue(dshOptions, 'xhigh'), 'max');
  assert.equal(matchAcpReasoningEffortValue(dshOptions, 'low'), 'low');

  const failingClient = new AcpClient({
    command: process.execPath,
    args: ['-e', 'console.error("simulated startup failure"); setTimeout(() => {}, 5000);'],
    initTimeoutMs: 150,
    log: () => {},
  });
  await assert.rejects(
    () => failingClient.ensureStarted(),
    (err) => /timed out/.test(err.message) && /simulated startup failure/.test(err.message),
  );
  await failingClient.dispose();
});
