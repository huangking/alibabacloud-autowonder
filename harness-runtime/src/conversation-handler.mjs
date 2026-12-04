import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AcpClient,
  interpretSessionUpdate,
  matchAcpModelOptionValue,
  matchAcpReasoningEffortValue,
} from './acp-client.mjs';
import {
  downloadAndVerifyZip,
  unpackPackageZip,
} from './package-unpacker.mjs';

/**
 * Handles `CONVERSATION_TURN` and `CONVERSATION_TURN_CANCEL` frames over ACP v1.
 * Each conversation gets an isolated working directory under `<workspaceRoot>/conversations/<conversationId>`
 * and persists its ACP session ID in AutoWonder via `CONVERSATION_TURN_ACK.sessionId` (`cliSessionRef`).
 */
export class ConversationHandler {
  constructor({ config, httpBaseUrl, acpCommand, sendFrame, log = console.error, clientFactory }) {
    this.config = config;
    this.httpBaseUrl = httpBaseUrl;
    this.acpCommand = acpCommand;
    this.sendFrame = sendFrame;
    this.log = log;
    this.clientFactory = clientFactory || ((opts) => new AcpClient(opts));
    this.activeClients = new Map(); // conversationId -> { client, envSignature, sessionId }
    this.inFlight = new Map(); // conversationId -> { turnId, sessionId }
  }

  async handleTurn(frame) {
    const conversationId = frame.conversationId;
    const turnId = frame.turnId;
    const dispatchAttempt = frame.dispatchAttempt || 0;
    const convDir = path.join(this.config.workspaceRoot, 'conversations', String(conversationId));
    const capsDir = path.join(convDir, '.autowonder-capabilities');

    try {
      await mkdir(convDir, { recursive: true });

      // 1. Download & unpack capability ZIP (skills, MCP manifests) if present
      if (frame.capabilityDownloadUrl) {
        const zip = await downloadAndVerifyZip(frame.capabilityDownloadUrl, frame.capabilitySha256);
        await unpackPackageZip(zip, capsDir, convDir);
      }

      // 2. Write agent system prompt into workspace AGENTS.md for dsh context discovery
      const systemPrompt = typeof frame.systemPrompt === 'string' ? frame.systemPrompt.trim() : '';
      if (systemPrompt) {
        await writeFile(path.join(convDir, 'AGENTS.md'), `${systemPrompt}\n`, 'utf8');
      }

      // 3. Build MCP server declaration for AutoWonder /api/mcp
      const mcpServers = buildAutoWonderMcpServers(this.httpBaseUrl, frame.mcpToken);

      // 4. Obtain (or restart if env changed) ACP client for this conversation
      const envVars = buildChildEnv(this.config, frame.environmentVariables);
      const client = await this.#ensureClient(conversationId, convDir, envVars);

      // 5. Create or resume ACP session
      let sessionId = frame.cliSessionRef && String(frame.cliSessionRef).trim() ? String(frame.cliSessionRef).trim() : '';
      let configOptions = [];
      let isNewSession = false;

      if (sessionId) {
        try {
          const resumed = await client.restoreSession({ sessionId, cwd: convDir, mcpServers });
          configOptions = resumed?.configOptions || [];
        } catch (resumeErr) {
          if (this.config.debug) {
            this.log(`[conversation:${conversationId}] session restore failed (${resumeErr.message}); starting fresh session`);
          }
          sessionId = '';
        }
      }

      if (!sessionId) {
        const created = await client.newSession({ cwd: convDir, mcpServers });
        sessionId = created?.sessionId;
        configOptions = created?.configOptions || [];
        isNewSession = true;
      }

      if (!sessionId) {
        throw new Error('ACP agent did not return a sessionId');
      }

      // 6. Apply configured model & reasoning effort if advertised
      await applySessionModelConfig(client, sessionId, configOptions, this.config.model, this.config.reasoningEffort, this.config.debug, this.log);

      // 7. Stream ACP session/update notifications -> AutoWonder CONVERSATION_TURN_EVENT
      let eventSeq = 1;
      const chunks = [];
      const unsubscribe = client.onSessionUpdate(sessionId, (updateParams) => {
        const parsed = interpretSessionUpdate(updateParams);
        if (!parsed) return;
        if (parsed.kind === 'assistant_text') {
          chunks.push(parsed.text);
          this.#sendEvent(conversationId, turnId, dispatchAttempt, eventSeq++, 'text', JSON.stringify({ text: parsed.text }));
        } else if (parsed.kind === 'tool_call' || parsed.kind === 'tool_call_update') {
          this.#sendEvent(conversationId, turnId, dispatchAttempt, eventSeq++, 'status', JSON.stringify({
            phase: parsed.kind,
            title: parsed.title,
            status: parsed.status,
          }));
        }
      });

      this.inFlight.set(conversationId, { turnId, sessionId });
      try {
        const userText = isNewSession && systemPrompt
          ? `[System Instructions]\n${systemPrompt}\n\n[User Message]\n${frame.content || ''}`
          : String(frame.content || '');
        await client.prompt({
          sessionId,
          prompt: [{ type: 'text', text: userText }],
        });
      } finally {
        unsubscribe();
        this.inFlight.delete(conversationId);
      }

      const replyMarkdown = chunks.join('').trim() || '(No text output)';
      this.sendFrame({
        type: 'CONVERSATION_TURN_ACK',
        conversationId,
        turnId,
        ...(dispatchAttempt > 0 ? { dispatchAttempt } : {}),
        status: 'SUCCESS',
        replyMarkdown,
        sessionId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`[conversation:${conversationId}] turn ${turnId} failed: ${message}`);
      this.sendFrame({
        type: 'CONVERSATION_TURN_ACK',
        conversationId,
        turnId,
        ...(dispatchAttempt > 0 ? { dispatchAttempt } : {}),
        status: 'FAILED',
        error: message,
      });
    }
  }

  handleCancel(frame) {
    const conversationId = frame.conversationId;
    const active = this.inFlight.get(conversationId);
    const record = this.activeClients.get(conversationId);
    if (active && record?.client) {
      record.client.cancel({ sessionId: active.sessionId });
    }
  }

  async dispose() {
    for (const { client } of this.activeClients.values()) {
      await client.dispose();
    }
    this.activeClients.clear();
  }

  async #ensureClient(conversationId, cwd, envVars) {
    const envSignature = JSON.stringify(Object.entries(envVars).sort(([a], [b]) => a.localeCompare(b)));
    const existing = this.activeClients.get(conversationId);
    if (existing && existing.envSignature === envSignature && !existing.client.closed) {
      return existing.client;
    }
    if (existing) {
      await existing.client.dispose();
    }
    const client = this.clientFactory({
      command: this.acpCommand.command,
      args: this.acpCommand.args,
      cwd,
      env: envVars,
      debug: this.config.debug,
      log: this.log,
    });
    await client.ensureStarted();
    this.activeClients.set(conversationId, { client, envSignature });
    return client;
  }

  #sendEvent(conversationId, turnId, dispatchAttempt, eventSeq, eventType, payloadFragment) {
    this.sendFrame({
      type: 'CONVERSATION_TURN_EVENT',
      conversationId,
      turnId,
      ...(dispatchAttempt > 0 ? { dispatchAttempt } : {}),
      eventSeq,
      chunkIndex: 0,
      chunkCount: 1,
      eventType,
      payloadFragment,
    });
  }
}

export function buildAutoWonderMcpServers(httpBaseUrl, mcpToken) {
  if (!httpBaseUrl || !mcpToken) return [];
  const url = `${httpBaseUrl.replace(/\/+$/, '')}/api/mcp`;
  return [{
    type: 'http',
    name: 'autowonder',
    url,
    headers: [{ name: 'Authorization', value: `Bearer ${mcpToken}` }],
  }];
}

export function buildChildEnv(config, extraEnv = {}) {
  const merged = {};
  if (config.provider === 'dsh') {
    merged.DSH_HOME = process.env.DSH_HOME || path.join(config.workspaceRoot, '.dsh-home');
  } else if (config.provider === 'copilot') {
    merged.COPILOT_ALLOW_ALL = 'true';
  }
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (typeof value === 'string') {
        merged[key] = value;
      }
    }
  }
  return merged;
}

export async function applySessionModelConfig(client, sessionId, configOptions, model, reasoningEffort, debug, log) {
  let latestOptions = configOptions;
  if (model) {
    const matched = matchAcpModelOptionValue(latestOptions, model);
    if (matched) {
      try {
        const res = await client.setConfigOption({ sessionId, configId: 'model', value: matched });
        if (Array.isArray(res?.configOptions)) latestOptions = res.configOptions;
      } catch (err) {
        if (debug) log(`[acp] set model=${model} skipped: ${err.message}`);
      }
    }
  }
  if (reasoningEffort) {
    const matchedEffort = matchAcpReasoningEffortValue(latestOptions, reasoningEffort);
    if (matchedEffort) {
      try {
        await client.setConfigOption({ sessionId, configId: 'reasoning_effort', value: matchedEffort });
      } catch (err) {
        if (debug) log(`[acp] set reasoning_effort=${matchedEffort} skipped: ${err.message}`);
      }
    }
  }
}
