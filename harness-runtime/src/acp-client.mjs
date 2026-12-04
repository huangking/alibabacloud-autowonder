import { spawn, spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { splitCommand } from './cli-args.mjs';

const ACP_PROTOCOL_VERSION = 1;

/**
 * Resolves the command + args used to spawn the ACP v1 stdio child process.
 * Supports built-in defaults for `dsh` (DeepSeek Harness) and `copilot` (GitHub Copilot CLI),
 * or an explicit `--acp-cmd` override for any ACP v1 stdio CLI.
 */
export function resolveAcpCommand(provider, acpCommandRaw = '') {
  if (acpCommandRaw && acpCommandRaw.trim()) {
    const parts = splitCommand(acpCommandRaw.trim());
    if (parts.length === 0) throw new Error('Invalid --acp-cmd / --dsh-cmd / --copilot-cmd');
    return { command: parts[0], args: parts.slice(1) };
  }
  if (provider === 'dsh') {
    const probe = spawnSync('which', ['dsh'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim()) {
      return { command: probe.stdout.trim(), args: ['--profile', 'acp'] };
    }
    return { command: 'npx', args: ['-y', '@deepseek-ai/dsh@latest', '--profile', 'acp'] };
  }
  if (provider === 'copilot') {
    const probe = spawnSync('which', ['copilot'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim()) {
      return { command: probe.stdout.trim(), args: ['--acp', '--allow-all', '--no-ask-user'] };
    }
    return { command: 'npx', args: ['-y', '@github/copilot@latest', '--acp', '--allow-all', '--no-ask-user'] };
  }
  throw new Error(`No default ACP command for provider "${provider}". Pass --acp-cmd "<binary> <args>".`);
}

/**
 * Resolves a human/AutoWonder model ID (e.g. `deepseek-v4-flash` or `deepseek-official/deepseek-v4-flash`)
 * against ACP `configOptions` returned by `dsh-acp` (`AcpModelControl`), where option values are
 * opaque JSON strings like `["deepseek-official","deepseek-v4-flash"]` or plain model IDs.
 */
export function matchAcpModelOptionValue(configOptions, requestedModel) {
  if (!requestedModel || !Array.isArray(configOptions)) return null;
  const modelOpt = configOptions.find((opt) => opt?.id === 'model');
  if (!modelOpt || !Array.isArray(modelOpt.options)) return null;

  const flatOptions = [];
  for (const entry of modelOpt.options) {
    if (Array.isArray(entry?.options)) {
      for (const item of entry.options) {
        flatOptions.push({ group: entry.group, ...item });
      }
    } else if (entry?.value !== undefined) {
      flatOptions.push(entry);
    }
  }

  for (const item of flatOptions) {
    if (item.value === requestedModel) return item.value;
    const parsed = parseOpaqueModelValue(item.value);
    if (parsed) {
      const [provider, model] = parsed;
      if (model === requestedModel || `${provider}/${model}` === requestedModel) {
        return item.value;
      }
    }
    if (item.name === requestedModel) return item.value;
  }
  return null;
}

const EFFORT_FALLBACKS = {
  none: ['off', 'minimal', 'low'],
  minimal: ['low', 'off'],
  low: ['low', 'minimal'],
  medium: ['medium', 'high', 'low'],
  high: ['high', 'max'],
  xhigh: ['xhigh', 'max', 'high'],
  max: ['max', 'xhigh', 'high'],
};

/**
 * Matches an AutoWonder reasoning effort value (`none`, `low`, `medium`, `high`, `xhigh`, `max`)
 * against the ACP agent's advertised `reasoning_effort` config options (e.g. `dsh` advertises
 * `off | low | high | max`, while `copilot` advertises `low | medium | high | xhigh | max`).
 */
export function matchAcpReasoningEffortValue(configOptions, requestedEffort) {
  if (!requestedEffort || !Array.isArray(configOptions)) return null;
  const effortOpt = configOptions.find((opt) => opt?.id === 'reasoning_effort');
  if (!effortOpt) return null;
  const options = Array.isArray(effortOpt.options) ? effortOpt.options : [];
  if (options.length === 0) return requestedEffort;

  const available = new Set(options.map((o) => o?.value).filter((v) => typeof v === 'string'));
  if (available.has(requestedEffort)) return requestedEffort;
  for (const candidate of EFFORT_FALLBACKS[requestedEffort] || []) {
    if (available.has(candidate)) return candidate;
  }
  return null;
}

/**
 * Extracts normalized `{ id, name }` catalog entries from ACP `configOptions`.
 */
export function extractCatalogModelsFromConfigOptions(configOptions) {
  if (!Array.isArray(configOptions)) return [];
  const modelOpt = configOptions.find((opt) => opt?.id === 'model');
  if (!modelOpt || !Array.isArray(modelOpt.options)) return [];

  const result = [];
  const seen = new Set();
  const pushOption = (item) => {
    if (!item || typeof item.value !== 'string') return;
    const parsed = parseOpaqueModelValue(item.value);
    const id = parsed ? parsed[1] : item.value;
    if (!id || seen.has(id)) return;
    seen.add(id);
    result.push({ id, name: item.name || id });
  };

  for (const entry of modelOpt.options) {
    if (Array.isArray(entry?.options)) {
      for (const item of entry.options) pushOption(item);
    } else {
      pushOption(entry);
    }
  }
  return result;
}

/**
 * Extracts normalized `{ id, name }` catalog entries from an ACP `session/new` response,
 * preferring `configOptions` (`id === "model"`) and falling back to `models.availableModels`.
 */
export function extractCatalogModelsFromSession(sessionResult) {
  const fromConfig = extractCatalogModelsFromConfigOptions(sessionResult?.configOptions || []);
  if (fromConfig.length > 0) return fromConfig;
  const available = sessionResult?.models?.availableModels;
  if (!Array.isArray(available)) return [];
  const result = [];
  const seen = new Set();
  for (const item of available) {
    const id = typeof item?.modelId === 'string' ? item.modelId.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push({ id, name: item.name || id });
  }
  return result;
}

function parseOpaqueModelValue(value) {
  if (typeof value !== 'string' || !value.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length === 2
        && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

const DEFAULT_INIT_TIMEOUT_MS = 90_000;
const NPX_INIT_TIMEOUT_MS = 240_000;
const MAX_STDERR_LINES = 20;

/**
 * Lightweight ACP v1 JSON-RPC 2.0 client over stdio.
 * Multiplexes concurrent sessions over a single child process and dispatches
 * `session/update` notifications and `session/request_permission` requests.
 */
export class AcpClient {
  constructor({ command, args, env = {}, cwd = process.cwd(), debug = false, log = console.error, initTimeoutMs } = {}) {
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.debug = debug;
    this.log = log;
    this.initTimeoutMs = initTimeoutMs
      ?? (path.basename(String(command || '')) === 'npx' ? NPX_INIT_TIMEOUT_MS : DEFAULT_INIT_TIMEOUT_MS);
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.updateListeners = new Map(); // sessionId -> Set<fn>
    this.activeSessions = new Map(); // sessionId -> configOptions[]
    this.agentCapabilities = {};
    this.recentStderr = [];
    this.permissionHandler = null;
    this.initialized = false;
    this.initPromise = null;
    this.closed = false;
  }

  async ensureStarted() {
    if (this.initialized && this.child && !this.child.killed) {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = this.#start().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  async #start() {
    await mkdir(this.cwd, { recursive: true });
    if (this.debug) {
      this.log(`[acp] spawning: ${this.command} ${this.args.join(' ')}`);
    }
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.closed = false;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.#handleLine(trimmed);
    });

    this.recentStderr = [];
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (!text) return;
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.recentStderr.push(trimmed);
        if (this.recentStderr.length > MAX_STDERR_LINES) {
          this.recentStderr.shift();
        }
      }
      if (this.debug) {
        this.log(`[acp:stderr] ${text}`);
      }
    });

    child.on('exit', (code, signal) => {
      this.initialized = false;
      this.closed = true;
      this.activeSessions.clear();
      const stderrTail = this.recentStderr.length > 0 ? ` | stderr: ${this.recentStderr.slice(-5).join(' ; ')}` : '';
      const err = new Error(`ACP process exited (code=${code}, signal=${signal})${stderrTail}`);
      for (const { reject } of this.pending.values()) {
        reject(err);
      }
      this.pending.clear();
    });

    child.on('error', (err) => {
      this.initialized = false;
      this.activeSessions.clear();
      for (const { reject } of this.pending.values()) {
        reject(err);
      }
      this.pending.clear();
    });

    let initResult;
    try {
      initResult = await this.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'autowonder-harness', version: '1.1.0' },
      }, this.initTimeoutMs);
    } catch (err) {
      const stderrTail = this.recentStderr.length > 0 ? ` | stderr: ${this.recentStderr.slice(-5).join(' ; ')}` : '';
      throw new Error(`${err instanceof Error ? err.message : String(err)}${stderrTail}`);
    }
    this.agentCapabilities = initResult?.agentCapabilities || {};
    if (this.debug) {
      this.log(`[acp] initialized protocolVersion=${initResult?.protocolVersion}`);
    }
    this.initialized = true;
    return initResult;
  }

  #handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      if (this.debug) this.log(`[acp] ignoring non-JSON stdout line: ${line.slice(0, 200)}`);
      return;
    }

    // Response to our request
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `ACP error ${msg.error.code}`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        waiter.reject(err);
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    // Incoming notification from ACP agent (e.g. session/update)
    if (msg.method && msg.id === undefined) {
      if (msg.method === 'session/update') {
        const sessionId = msg.params?.sessionId;
        const listeners = this.updateListeners.get(sessionId);
        if (listeners) {
          for (const fn of listeners) {
            try { fn(msg.params); } catch { /* listener error isolated */ }
          }
        }
      }
      return;
    }

    // Incoming request from ACP agent (e.g. session/request_permission)
    if (msg.method && msg.id !== undefined) {
      this.#handleIncomingRequest(msg).catch((err) => {
        this.#sendRaw({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        });
      });
    }
  }

  async #handleIncomingRequest(msg) {
    if (msg.method === 'session/request_permission') {
      const options = msg.params?.options || [];
      let outcome;
      if (this.permissionHandler) {
        outcome = await this.permissionHandler(msg.params);
      } else {
        const allow = options.find((o) => o.kind === 'allow_once' || o.optionId === 'allow-once') || options[0];
        outcome = allow
          ? { outcome: 'selected', optionId: allow.optionId }
          : { outcome: 'cancelled' };
      }
      this.#sendRaw({ jsonrpc: '2.0', id: msg.id, result: { outcome } });
      return;
    }
    this.#sendRaw({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
    });
  }

  #sendRaw(payload) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('ACP stdin is closed');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method, params = {}, timeoutMs = 600_000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.#sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params = {}) {
    this.#sendRaw({ jsonrpc: '2.0', method, params });
  }

  onSessionUpdate(sessionId, listener) {
    if (!this.updateListeners.has(sessionId)) {
      this.updateListeners.set(sessionId, new Set());
    }
    this.updateListeners.get(sessionId).add(listener);
    return () => {
      const set = this.updateListeners.get(sessionId);
      if (!set) return;
      set.delete(listener);
      if (set.size === 0) this.updateListeners.delete(sessionId);
    };
  }

  hasActiveSession(sessionId) {
    return Boolean(sessionId && this.initialized && !this.closed && this.activeSessions.has(sessionId));
  }

  getSessionConfigOptions(sessionId) {
    return this.activeSessions.get(sessionId) || [];
  }

  async newSession({ cwd, mcpServers = [] }) {
    await this.ensureStarted();
    const res = await this.request('session/new', { cwd: path.resolve(cwd), mcpServers }, 60_000);
    if (res?.sessionId) {
      this.activeSessions.set(res.sessionId, res.configOptions || []);
    }
    return res;
  }

  async loadSession({ sessionId, cwd, mcpServers = [] }) {
    await this.ensureStarted();
    const res = await this.request('session/load', { sessionId, cwd: path.resolve(cwd), mcpServers }, 60_000);
    const options = Array.isArray(res?.configOptions) ? res.configOptions : [];
    this.activeSessions.set(sessionId, options);
    return { sessionId, ...res, configOptions: options };
  }

  async resumeSession({ sessionId, cwd, mcpServers = [] }) {
    await this.ensureStarted();
    const res = await this.request('session/resume', { sessionId, cwd: path.resolve(cwd), mcpServers }, 60_000);
    const options = Array.isArray(res?.configOptions) ? res.configOptions : [];
    this.activeSessions.set(sessionId, options);
    return { sessionId, ...res, configOptions: options };
  }

  /**
   * Restores an existing session on this ACP client:
   * - If the session is already loaded in this live child process, reuses it directly
   *   (avoids "Session is already loaded" errors on ACP servers such as GitHub Copilot CLI).
   * - Otherwise invokes `session/load` when advertised via `agentCapabilities.loadSession`,
   *   or `session/resume` (falling back across the two if one returns method-not-found).
   */
  async restoreSession({ sessionId, cwd, mcpServers = [] }) {
    await this.ensureStarted();
    if (this.hasActiveSession(sessionId)) {
      return { sessionId, configOptions: this.getSessionConfigOptions(sessionId) };
    }
    if (this.agentCapabilities?.loadSession) {
      try {
        return await this.loadSession({ sessionId, cwd, mcpServers });
      } catch (err) {
        if (err?.code === -32601) {
          return this.resumeSession({ sessionId, cwd, mcpServers });
        }
        throw err;
      }
    }
    try {
      return await this.resumeSession({ sessionId, cwd, mcpServers });
    } catch (err) {
      if (err?.code === -32601) {
        return this.loadSession({ sessionId, cwd, mcpServers });
      }
      throw err;
    }
  }

  async setConfigOption({ sessionId, configId, value }) {
    await this.ensureStarted();
    const res = await this.request('session/set_config_option', { sessionId, configId, value }, 30_000);
    if (sessionId && Array.isArray(res?.configOptions)) {
      this.activeSessions.set(sessionId, res.configOptions);
    }
    return res;
  }

  async prompt({ sessionId, prompt }) {
    await this.ensureStarted();
    return this.request('session/prompt', { sessionId, prompt }, 1_800_000);
  }

  cancel({ sessionId }) {
    if (!this.initialized) return;
    try {
      this.notify('session/cancel', { sessionId });
    } catch { /* ignore if process already exited */ }
  }

  async closeSession(sessionId) {
    if (!this.initialized) return;
    this.activeSessions.delete(sessionId);
    try {
      await this.request('session/close', { sessionId }, 15_000);
    } catch { /* ignore close errors during cleanup */ }
  }

  async dispose() {
    this.activeSessions.clear();
    if (this.child && !this.child.killed) {
      this.child.stdin?.end();
      this.child.kill('SIGTERM');
    }
    this.initialized = false;
  }
}

/**
 * Extracts text or status update metadata from an ACP `session/update` notification.
 */
export function interpretSessionUpdate(params) {
  const update = params?.update;
  if (!update || typeof update !== 'object') return null;

  const kind = update.sessionUpdate || update.type || '';
  if (kind === 'agent_message_chunk') {
    const text = extractContentText(update.content);
    return text ? { kind: 'assistant_text', text } : null;
  }
  if (kind === 'agent_thought_chunk') {
    const text = extractContentText(update.content);
    return text ? { kind: 'thought', text } : null;
  }
  if (kind === 'tool_call') {
    return {
      kind: 'tool_call',
      toolCallId: update.toolCallId,
      title: update.title || update.name || 'tool',
      status: update.status || 'in_progress',
    };
  }
  if (kind === 'tool_call_update') {
    return {
      kind: 'tool_call_update',
      toolCallId: update.toolCallId,
      title: update.title || '',
      status: update.status || 'completed',
    };
  }
  return { kind: 'other', rawType: kind };
}

function extractContentText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  if (Array.isArray(content)) {
    return content.map(extractContentText).filter(Boolean).join('');
  }
  return '';
}
