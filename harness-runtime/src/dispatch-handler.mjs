import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AcpClient, interpretSessionUpdate } from './acp-client.mjs';
import {
  applySessionModelConfig,
  buildAutoWonderMcpServers,
  buildChildEnv,
} from './conversation-handler.mjs';
import { DispatchRequestsBridge } from './dispatch-requests-bridge.mjs';
import {
  downloadAndVerifyZip,
  readTextIfExists,
  unpackPackageZip,
} from './package-unpacker.mjs';

const MAX_APPROVAL_REVISIONS = 5;

/**
 * Handles `TASK_DISPATCH` frames:
 * 1. Immediately sends `TASK_ACK` (or `TASK_BUSY` if at capacity).
 * 2. Downloads, SHA-256 verifies, and unpacks the AutoWonder task ZIP into an isolated capsule.
 * 3. Mirrors bundled skills into `<capsule>/workspace/{.dsh,.github}/skills/` and persona into `AGENTS.md`.
 * 4. Exposes `DISPATCH_REQUESTS_V1` (`autowonder_request_human_input` / `autowonder_request_human_approval`)
 *    over an ephemeral localhost HTTP MCP bridge and enforces `humanApprovalRequired` gates.
 * 5. Runs the task via `dsh --profile acp`, `copilot --acp`, or a custom ACP CLI with AutoWonder `/api/mcp` attached.
 * 6. Reports `TASK_PROGRESS` updates and final `TASK_RESULT`.
 */
export class DispatchHandler {
  constructor({
    config,
    httpBaseUrl,
    acpCommand,
    sendFrame,
    log = console.error,
    clientFactory,
    requestPollIntervalMs,
  }) {
    this.config = config;
    this.httpBaseUrl = httpBaseUrl;
    this.acpCommand = acpCommand;
    this.sendFrame = sendFrame;
    this.log = log;
    this.clientFactory = clientFactory || ((opts) => new AcpClient(opts));
    this.requestPollIntervalMs = requestPollIntervalMs;
    this.running = new Map(); // dispatchId -> { client, sessionId, bridge, canceled }
  }

  activeCount() {
    return this.running.size;
  }

  handlePause(frame) {
    const dispatchId = frame.dispatchId;
    const entry = this.running.get(dispatchId);
    if (!entry) return;
    entry.canceled = true;
    entry.bridge?.abort();
    if (entry.sessionId) {
      entry.client.cancel({ sessionId: entry.sessionId });
    }
    if (!frame.cancel) {
      this.sendFrame({
        type: 'TASK_PAUSE_FAILED',
        dispatchId,
        error: 'Checkpoint pause is not supported by harness-runtime',
      });
    }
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
    const entry = { client, sessionId: null, bridge: null, canceled: false };
    this.running.set(dispatchId, entry);

    let bridge = null;
    try {
      await mkdir(workspaceDir, { recursive: true });
      this.#reportProgress(dispatchId, 'dispatch_started', 0, 'Preparing task capsule', `Unpacking package for dispatch ${dispatchId}`);

      if (frame.downloadUrl) {
        const zip = await downloadAndVerifyZip(frame.downloadUrl, frame.checksum);
        await unpackPackageZip(zip, packageDir, workspaceDir);
      }

      const sdlcMeta = await loadSdlcMetadata(packageDir);
      const defaultStepId = sdlcMeta.currentStepId || (frame.sdlcStepId ? String(frame.sdlcStepId) : '');

      bridge = new DispatchRequestsBridge({
        httpBaseUrl: this.httpBaseUrl,
        dispatchId,
        attempt,
        defaultStepId,
        executorToken: this.config.token,
        ...(this.requestPollIntervalMs ? { pollIntervalMs: this.requestPollIntervalMs } : {}),
        onProgress: (eventType, stepName, logText) => {
          this.#reportProgress(dispatchId, eventType, 1, stepName, logText);
        },
        log: this.log,
      });
      entry.bridge = bridge;
      const requestsMcpServer = await bridge.start();

      const promptText = await assembleDispatchPrompt(packageDir);
      const identityPrompt = await assembleIdentityMarkdown(packageDir);
      if (identityPrompt) {
        await writeFile(path.join(workspaceDir, 'AGENTS.md'), `${identityPrompt}\n`, 'utf8');
      }

      await client.ensureStarted();
      const mcpServers = [
        ...buildAutoWonderMcpServers(this.httpBaseUrl, frame.dispatchMcpToken),
        ...(requestsMcpServer ? [requestsMcpServer] : []),
      ];
      const created = await client.newSession({ cwd: workspaceDir, mcpServers });
      const sessionId = created?.sessionId;
      if (!sessionId) throw new Error('ACP agent did not return a sessionId for dispatch');
      entry.sessionId = sessionId;

      const effectiveModel = frame.modelSelection?.model || this.config.model;
      await applySessionModelConfig(client, sessionId, created?.configOptions || [],
        effectiveModel, this.config.reasoningEffort, this.config.debug, this.log);

      const runTurn = async (text) => {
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
        try {
          await client.prompt({
            sessionId,
            prompt: [{ type: 'text', text }],
          });
        } finally {
          unsubscribe();
        }
        return chunks.join('').trim();
      };

      this.#reportProgress(dispatchId, 'step_started', 1, 'Executing via ACP harness', `Model: ${effectiveModel}`);
      let summary = (await runTurn(promptText)) || 'Task completed.';

      // Safety net for DISPATCH_REQUESTS_V1: if any active/remaining SDLC step requires human
      // approval and the agent did not already invoke `autowonder_request_human_approval`,
      // create the approval gate request automatically and support revision turns on rejection.
      const approvalSteps = sdlcMeta.approvalSteps;
      for (const step of approvalSteps) {
        if (entry.canceled) throw new Error('Dispatch canceled');
        if (bridge.hasApprovalForStep(step.id)) continue;

        let approved = false;
        for (let revision = 0; revision <= MAX_APPROVAL_REVISIONS; revision++) {
          const approvalResult = await bridge.requestHumanApproval({
            stepId: step.id,
            message: `Step "${step.name || step.id}" completed and requires human approval.`,
            summary,
          });
          if (approvalResult?.status === 'RESOLVED' && approvalResult?.answer?.action === 'approve') {
            approved = true;
            this.#reportProgress(dispatchId, 'human_approval_resolved', 1, step.name || 'Approval', 'Human approval granted');
            break;
          }
          if (approvalResult?.status === 'RESOLVED' && approvalResult?.answer?.action === 'reject') {
            const note = approvalResult?.answer?.content?.note || 'Please revise the deliverable.';
            if (revision >= MAX_APPROVAL_REVISIONS) {
              throw new Error(`Human approval rejected after ${MAX_APPROVAL_REVISIONS} revision rounds: ${note}`);
            }
            this.#reportProgress(dispatchId, 'human_approval_rejected', 1, step.name || 'Revision', `Revision requested: ${note.slice(0, 300)}`);
            summary = (await runTurn(
              `The human reviewer requested revisions for step "${step.name || step.id}":\n\n${note}\n\nPlease address the feedback and provide the updated deliverable summary.`,
            )) || summary;
            continue;
          }
          throw new Error(`Human approval request ended with status=${approvalResult?.status || 'UNKNOWN'}`);
        }
        if (!approved) {
          throw new Error(`Human approval was not granted for step ${step.id}`);
        }
      }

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
      if (bridge) await bridge.close();
      await client.dispose();
    }
  }

  async dispose() {
    for (const entry of this.running.values()) {
      entry.canceled = true;
      entry.bridge?.abort();
      await entry.bridge?.close();
      await entry.client.dispose();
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

async function loadSdlcMetadata(packageDir) {
  const sdlcRaw = await readTextIfExists(path.join(packageDir, 'sdlc.json'));
  if (!sdlcRaw) return { currentStepId: '', steps: [], approvalSteps: [] };
  try {
    const sdlc = JSON.parse(sdlcRaw);
    const currentStepId = sdlc.currentStepId ? String(sdlc.currentStepId) : '';
    const steps = Array.isArray(sdlc.steps) ? sdlc.steps : [];
    const startIdx = currentStepId
      ? Math.max(0, steps.findIndex((s) => String(s?.id ?? '') === currentStepId))
      : 0;
    const remaining = steps.slice(startIdx);
    const approvalSteps = remaining.filter((s) => s?.id && s?.gatePolicy?.humanApprovalRequired === true);
    return { currentStepId, steps, approvalSteps };
  } catch {
    return { currentStepId: '', steps: [], approvalSteps: [] };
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

async function assembleTeammatesMarkdown(packageDir) {
  const teammatesDir = path.join(packageDir, 'teammates');
  let dirs;
  try {
    dirs = await readdir(teammatesDir, { withFileTypes: true });
  } catch {
    return '';
  }
  const sections = [];
  for (const dirent of dirs) {
    if (!dirent.isDirectory()) continue;
    const conclusion = await readTextIfExists(path.join(teammatesDir, dirent.name, 'conclusion.md'));
    if (conclusion.trim()) {
      sections.push(`### ${dirent.name}\n${conclusion.trim()}`);
    }
  }
  return sections.length > 0 ? `## Upstream Teammate Outputs\n${sections.join('\n\n')}` : '';
}

export async function assembleDispatchPrompt(packageDir) {
  const sections = [];
  const identity = await assembleIdentityMarkdown(packageDir);
  if (identity) sections.push(identity);

  const workitem = await readTextIfExists(path.join(packageDir, 'workitem.md'));
  if (workitem) sections.push(`## Workitem\n${workitem}`);

  const clarification = await readTextIfExists(path.join(packageDir, 'clarification.md'));
  if (clarification) sections.push(`## Clarification\n${clarification}`);

  const interaction = await readTextIfExists(path.join(packageDir, 'interaction-context.md'));
  if (interaction) sections.push(`## Interaction Context\n${interaction}`);

  const comments = await readTextIfExists(path.join(packageDir, 'comments.md'));
  if (comments) sections.push(`## Comments\n${comments}`);

  const teammates = await assembleTeammatesMarkdown(packageDir);
  if (teammates) sections.push(teammates);

  const sdlcRaw = await readTextIfExists(path.join(packageDir, 'sdlc.json'));
  if (sdlcRaw) {
    try {
      const sdlc = JSON.parse(sdlcRaw);
      if (Array.isArray(sdlc.steps) && sdlc.steps.length > 0) {
        let hasHumanGate = false;
        const rendered = sdlc.steps
          .map((s, idx) => {
            const stepNum = s.order ?? (idx + 1);
            const idTag = s.id ? ` [stepId=${s.id}]` : '';
            const currentTag = sdlc.currentStepId && String(s.id) === String(sdlc.currentStepId) ? ' (CURRENT)' : '';
            const gates = [];
            if (s.gatePolicy?.askWhenUnclear) {
              gates.push('askWhenUnclear=true (use MCP tool autowonder_request_human_input when blocked by missing facts)');
              hasHumanGate = true;
            }
            if (s.gatePolicy?.humanApprovalRequired) {
              gates.push('humanApprovalRequired=true (use MCP tool autowonder_request_human_approval before completing this step)');
              hasHumanGate = true;
            }
            const gateLine = gates.length > 0 ? `\n   - Gate policy: ${gates.join('; ')}` : '';
            return `${stepNum}. **${s.name || 'Step'}** (${s.kind || 'WORK'})${idTag}${currentTag}: ${s.instruction || ''}${gateLine}`;
          })
          .join('\n');
        const gateGuidance = hasHumanGate
          ? '\n\n> Human gate tools are available via the `autowonder-dispatch-requests` MCP server (`autowonder_request_human_input` and `autowonder_request_human_approval`). Pass the matching `stepId` when calling them.'
          : '';
        sections.push(`## Workflow Steps (SDLC)\n${rendered}${gateGuidance}`);
      }
    } catch { /* ignore malformed sdlc.json */ }
  }

  sections.push(`## Task Package Directory\nUnpacked task package files (including \`manifest.json\`, \`repos.json\`, \`teammates/\`, \`sdlc.json\`) are available at: \`${packageDir}\``);

  return sections.join('\n\n---\n\n') || 'Execute the assigned task and summarize the result.';
}
