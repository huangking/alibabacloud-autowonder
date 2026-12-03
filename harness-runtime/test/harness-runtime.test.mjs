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
} from '../src/acp-client.mjs';
import { CatalogHandler } from '../src/catalog-handler.mjs';
import { parseConnectArgs } from '../src/cli-args.mjs';
import { ConversationHandler } from '../src/conversation-handler.mjs';
import { DispatchHandler } from '../src/dispatch-handler.mjs';
import { parseZipEntries, unpackPackageZip } from '../src/package-unpacker.mjs';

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
});

test('unpackPackageZip mirrors bundled skills into .dsh/skills and rejects path traversal', async () => {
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
