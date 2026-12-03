import os from 'node:os';
import path from 'node:path';

const VALUE_FLAGS = new Set([
  'ws-url',
  'token',
  'executor-id',
  'provider',
  'name',
  'max-tasks',
  'model',
  'reasoning-effort',
  'context-window',
  'memory-mode',
  'workspace-root',
  'dsh-cmd',
  'acp-cmd',
]);

const BOOLEAN_FLAGS = new Set(['debug', 'help', 'h']);

/** Split a simple command string into argv tokens (respecting single/double quotes). */
export function splitCommand(command) {
  const tokens = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        current += command[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

export function parseConnectArgs(argv) {
  const args = [...argv];
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    return { help: true };
  }
  const subcommand = args.shift();
  if (subcommand !== 'connect') {
    throw new Error(`Unsupported subcommand: ${subcommand}. Expected "connect".`);
  }
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    const eqIndex = arg.indexOf('=');
    const key = eqIndex >= 0 ? arg.slice(2, eqIndex) : arg.slice(2);
    if (BOOLEAN_FLAGS.has(key) && eqIndex < 0) {
      flags[key] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(key)) {
      throw new Error(`Unknown flag: --${key}`);
    }
    const value = eqIndex >= 0 ? arg.slice(eqIndex + 1) : args[++i];
    if (value === undefined || value === '') {
      throw new Error(`Flag --${key} requires a value`);
    }
    flags[key] = value;
  }

  const wsUrl = flags['ws-url'];
  const token = flags.token;
  const executorId = Number(flags['executor-id']);
  if (!wsUrl) throw new Error('Missing required flag --ws-url');
  if (!token) throw new Error('Missing required flag --token');
  if (!Number.isSafeInteger(executorId) || executorId <= 0) {
    throw new Error('Flag --executor-id must be a positive integer');
  }

  const provider = (flags.provider || 'dsh').trim().toLowerCase();
  const maxTasks = flags['max-tasks'] ? Number(flags['max-tasks']) : 5;
  if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > 10) {
    throw new Error('Flag --max-tasks must be an integer between 1 and 10');
  }

  const memoryMode = flags['memory-mode'] || 'platform';
  if (!['platform', 'provider-local', 'none'].includes(memoryMode)) {
    throw new Error('Flag --memory-mode must be platform, provider-local, or none');
  }

  const workspaceRoot = path.resolve(
    flags['workspace-root']
      || process.env.AUTOWONDER_WORKSPACE_ROOT
      || path.join(os.homedir(), `autowonder_workspaces_${provider}_${executorId}`),
  );

  const acpCommandRaw = flags['acp-cmd']
    || flags['dsh-cmd']
    || process.env.AUTOWONDER_ACP_CMD
    || process.env.AUTOWONDER_DSH_CMD
    || '';

  return {
    help: false,
    wsUrl,
    token,
    executorId,
    provider,
    name: flags.name || `harness_${provider}_${executorId}`,
    maxTasks,
    memoryMode,
    model: flags.model || 'deepseek-v4-flash',
    reasoningEffort: flags['reasoning-effort'] || 'medium',
    workspaceRoot,
    acpCommandRaw,
    debug: Boolean(flags.debug),
  };
}

export function deriveHttpBaseUrl(wsUrl) {
  const parsed = new URL(wsUrl);
  const scheme = parsed.protocol === 'wss:' ? 'https:' : 'http:';
  return `${scheme}//${parsed.host}`;
}
