import { spawn, spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { splitCommand } from './cli-args.mjs';

const ACP_PROTOCOL_VERSION = 1;

/**
 * Resolves the command + args used to spawn the ACP v1 stdio child process.
 * Defaults to `dsh --profile acp` (or `npx -y @deepseek-ai/dsh --profile acp` when `dsh` is not on PATH).
 */
export function resolveAcpCommand(provider, acpCommandRaw = '') {
  if (acpCommandRaw && acpCommandRaw.trim()) {
    const parts = splitCommand(acpCommandRaw.trim());
    if (parts.length === 0) throw new Error('Invalid --acp-cmd / --dsh-cmd');
    return { command: parts[0], args: parts.slice(1) };
  }
  if (provider === 'dsh') {
    const probe = spawnSync('which', ['dsh'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim()) {
      return { command: probe.stdout.trim(), args: ['--profile', 'acp'] };
    }
    return { command: 'npx', args: ['-y', '@deepseek-ai/dsh@latest', '--profile', 'acp'] };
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

/**
 * Lightweight ACP v1 JSON-RPC 2.0 client over stdio.
 * Multiplexes concurrent sessions over a single child process and dispatches
 * `session/update` notifications and `session/request_permission` requests.
 */
export class AcpClient {
  constructor({ command, args, env = {}, cwd = process.cwd(), debug = false, log = console.error }) {
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.debug = debug;
    this.log = log;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.updateListeners = new Map(); // sessionId -> Set<fn>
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

    child.stderr.on('data', (chunk) => {
      if (this.debug) {
        const text = chunk.toString('utf8').trim();
        if (text) this.log(`[acp:stderr] ${text}`);
      }
    });

    child.on('exit', (code, signal) => {
      this.initialized = false;
      this.closed = true;
      const err = new Error(`ACP process exited (code=${code}, signal=${signal})`);
      for (const { reject } of this.pending.values()) {
        reject(err);
      }
      this.pending.clear();
    });

    child.on('error', (err) => {
      this.initialized = false;
      for (const { reject } of this.pending.values()) {
        reject(err);
      }
      this.pending.clear();
    });

    const initResult = await this.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'autowonder-harness', version: '1.0.0' },
    }, 30_000);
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

  async newSession({ cwd, mcpServers = [] }) {
    await this.ensureStarted();
    return this.request('session/new', { cwd: path.resolve(cwd), mcpServers }, 60_000);
  }

  async resumeSession({ sessionId, cwd, mcpServers = [] }) {
    await this.ensureStarted();
    return this.request('session/resume', { sessionId, cwd: path.resolve(cwd), mcpServers }, 60_000);
  }

  async setConfigOption({ sessionId, configId, value }) {
    await this.ensureStarted();
    return this.request('session/set_config_option', { sessionId, configId, value }, 30_000);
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
    try {
      await this.request('session/close', { sessionId }, 15_000);
    } catch { /* ignore close errors during cleanup */ }
  }

  async dispose() {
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
