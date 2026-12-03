import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AcpClient, interpretSessionUpdate } from './acp-client.mjs';
import {
  applySessionModelConfig,
  buildAutoWonderMcpServers,
  buildChildEnv,
} from './conversation-handler.mjs';
import {
  downloadAndVerifyZip,
  readTextIfExists,
  unpackPackageZip,
} from './package-unpacker.mjs';

/**
 * Handles `TASK_DISPATCH` frames:
 * 1. Immediately sends `TASK_ACK` (or `TASK_BUSY` if at capacity).
 * 2. Downloads, SHA-256 verifies, and unpacks the AutoWonder task ZIP into an isolated capsule.
 * 3. Mirrors bundled skills into `<capsule>/workspace/.dsh/skills/` and persona into `AGENTS.md`.
 * 4. Runs the task via `dsh --profile acp` (or custom ACP CLI) with AutoWonder `/api/mcp` attached.
 * 5. Reports `TASK_PROGRESS` updates and final `TASK_RESULT`.
 */
export class DispatchHandler {
  constructor({ config, httpBaseUrl, acpCommand, sendFrame, log = console.error, clientFactory }) {
    this.config = config;
    this.httpBaseUrl = httpBaseUrl;
    this.acpCommand = acpCommand;
    this.sendFrame = sendFrame;
    this.log = log;
    this.clientFactory = clientFactory || ((opts) => new AcpClient(opts));
    this.running = new Map(); // dispatchId -> { client, sessionId }
  }

  activeCount() {
    return this.running.size;
  }

  async handleDispatch(frame) {
    const dispatchId = frame.dispatchId;
    if (this.running.size >= this.config.maxTasks) {
      this.sendFrame({ type: 'TASK_BUSY', dispatchId, reason: 'MAX_CONCURRENT_DISPATCHES_REACHED' });
      return;
    }

    this.sendFrame({ type: 'TASK_ACK', dispatchId });
    const attempt = frame.attempt || 1;
    const capsuleDir = path.join(this.config.workspaceRoot, 'dispatches', `dispatch-${dispatchId}-attempt-${attempt}`);
    const packageDir = path.join(capsuleDir, 'package');
    const workspaceDir = path.join(capsuleDir, 'workspace');

    const client = this.clientFactory({
      command: this.acpCommand.command,
      args: this.acpCommand.args,
      cwd: workspaceDir,
      env: buildChildEnv(this.config, frame.environmentVariables),
      debug: this.config.debug,
      log: this.log,
    });
    this.running.set(dispatchId, { client, sessionId: null });

    try {
      await mkdir(workspaceDir, { recursive: true });
      this.#reportProgress(dispatchId, 'dispatch_started', 0, 'Preparing task capsule', `Unpacking package for dispatch ${dispatchId}`);

      if (frame.downloadUrl) {
        const zip = await downloadAndVerifyZip(frame.downloadUrl, frame.checksum);
        await unpackPackageZip(zip, packageDir, workspaceDir);
      }

      const promptText = await assembleDispatchPrompt(packageDir);
      const identityPrompt = await assembleIdentityMarkdown(packageDir);
      if (identityPrompt) {
        await writeFile(path.join(workspaceDir, 'AGENTS.md'), `${identityPrompt}\n`, 'utf8');
      }

      await client.ensureStarted();
      const mcpServers = buildAutoWonderMcpServers(this.httpBaseUrl, frame.dispatchMcpToken);
      const created = await client.newSession({ cwd: workspaceDir, mcpServers });
      const sessionId = created?.sessionId;
      if (!sessionId) throw new Error('ACP agent did not return a sessionId for dispatch');
      this.running.set(dispatchId, { client, sessionId });

      const effectiveModel = frame.modelSelection?.model || this.config.model;
      await applySessionModelConfig(client, sessionId, created?.configOptions || [],
        effectiveModel, this.config.reasoningEffort, this.config.debug, this.log);

      const chunks = [];
      const unsubscribe = client.onSessionUpdate(sessionId, (updateParams) => {
        const parsed = interpretSessionUpdate(updateParams);
        if (!parsed) return;
        if (parsed.kind === 'assistant_text') {
          chunks.push(parsed.text);
        } else if (parsed.kind === 'tool_call') {
          this.#reportProgress(dispatchId, 'tool_call', 1, parsed.title, `Tool invoked: ${parsed.title}`);
        }
      });

      this.#reportProgress(dispatchId, 'step_started', 1, 'Executing via ACP harness', `Model: ${effectiveModel}`);
      try {
        await client.prompt({
          sessionId,
          prompt: [{ type: 'text', text: promptText }],
        });
      } finally {
        unsubscribe();
      }

      const summary = chunks.join('').trim() || 'Task completed.';
      this.#reportProgress(dispatchId, 'step_completed', 1, 'Completed', summary.slice(0, 500));
      this.sendFrame({
        type: 'TASK_RESULT',
        dispatchId,
        success: true,
        resultSummary: summary.slice(0, 16000),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`[dispatch:${dispatchId}] failed: ${message}`);
      this.sendFrame({
        type: 'TASK_RESULT',
        dispatchId,
        success: false,
        error: message,
      });
    } finally {
      this.running.delete(dispatchId);
      await client.dispose();
    }
  }

  async dispose() {
    for (const { client } of this.running.values()) {
      await client.dispose();
    }
    this.running.clear();
  }

  #reportProgress(dispatchId, eventType, stepOrder, stepName, logText) {
    this.sendFrame({
      type: 'TASK_PROGRESS',
      dispatchId,
      eventType,
      stepOrder,
      stepName,
      log: logText,
    });
  }
}

async function assembleIdentityMarkdown(packageDir) {
  const raw = await readTextIfExists(path.join(packageDir, 'identity.json'));
  if (!raw) return '';
  try {
    const id = JSON.parse(raw);
    const parts = [];
    if (id.roleName || id.name) parts.push(`# ${id.name || id.roleName}`);
    if (id.businessBackground) parts.push(`## Background / Soul\n${id.businessBackground}`);
    if (id.responsibilities) parts.push(`## Responsibilities / Agent\n${id.responsibilities}`);
    return parts.join('\n\n');
  } catch {
    return raw;
  }
}

export async function assembleDispatchPrompt(packageDir) {
  const sections = [];
  const identity = await assembleIdentityMarkdown(packageDir);
  if (identity) sections.push(identity);

  const workitem = await readTextIfExists(path.join(packageDir, 'workitem.md'));
  if (workitem) sections.push(`## Workitem\n${workitem}`);

  const clarification = await readTextIfExists(path.join(packageDir, 'clarification.md'));
  if (clarification) sections.push(`## Clarification\n${clarification}`);

  const comments = await readTextIfExists(path.join(packageDir, 'comments.md'));
  if (comments) sections.push(`## Comments\n${comments}`);

  const sdlcRaw = await readTextIfExists(path.join(packageDir, 'sdlc.json'));
  if (sdlcRaw) {
    try {
      const sdlc = JSON.parse(sdlcRaw);
      if (Array.isArray(sdlc.steps) && sdlc.steps.length > 0) {
        const rendered = sdlc.steps
          .map((s) => `${s.order}. **${s.name}** (${s.kind || 'WORK'}): ${s.instruction || ''}`)
          .join('\n');
        sections.push(`## Workflow Steps (SDLC)\n${rendered}`);
      }
    } catch { /* ignore malformed sdlc.json */ }
  }

  return sections.join('\n\n---\n\n') || 'Execute the assigned task and summarize the result.';
}
