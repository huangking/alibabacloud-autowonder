import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';

const MCP_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_TIMEOUT_SECONDS = 1800;

/**
 * HTTP client for AutoWonder's `/api/daemon/dispatches/{dispatchId}/requests` endpoints
 * (`DISPATCH_REQUESTS_V1`), authenticated with the executor token.
 */
export class DispatchRequestClient {
  constructor({ httpBaseUrl, dispatchId, executorToken, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS }) {
    this.httpBaseUrl = httpBaseUrl.replace(/\/+$/, '');
    this.dispatchId = dispatchId;
    this.executorToken = executorToken;
    this.pollIntervalMs = pollIntervalMs;
  }

  async create(payload, signal) {
    const res = await fetch(`${this.httpBaseUrl}/api/daemon/dispatches/${this.dispatchId}/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.executorToken}`,
      },
      body: JSON.stringify(payload),
      signal,
    });
    const body = await safeParseJson(res);
    if (!res.ok) {
      throw new Error(extractErrorMessage(body, `POST dispatch request failed (${res.status})`));
    }
    return unwrapPayload(body);
  }

  async get(requestId, signal) {
    const res = await fetch(`${this.httpBaseUrl}/api/daemon/dispatches/${this.dispatchId}/requests/${requestId}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.executorToken}`,
      },
      signal,
    });
    const body = await safeParseJson(res);
    if (!res.ok) {
      throw new Error(extractErrorMessage(body, `GET dispatch request ${requestId} failed (${res.status})`));
    }
    return unwrapPayload(body);
  }

  async cancel(requestId) {
    try {
      await fetch(`${this.httpBaseUrl}/api/daemon/dispatches/${this.dispatchId}/requests/${requestId}/cancel`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.executorToken}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch { /* best-effort cancel during cleanup */ }
  }

  async createAndWait(payload, { signal, onCreated } = {}) {
    const created = await this.create(payload, signal);
    const requestId = created?.id;
    if (!requestId) {
      throw new Error('Dispatch request API did not return a request id');
    }
    if (onCreated) onCreated(created);

    if (created.status && created.status !== 'PENDING') {
      return created;
    }

    while (true) {
      if (signal?.aborted) {
        await this.cancel(requestId);
        throw new Error('Dispatch request aborted');
      }
      await abortableDelay(this.pollIntervalMs, signal).catch(async (err) => {
        await this.cancel(requestId);
        throw err;
      });
      const current = await this.get(requestId, signal);
      if (current?.status && current.status !== 'PENDING') {
        return current;
      }
    }
  }
}

/**
 * Ephemeral localhost Streamable-HTTP MCP server exposed only to the active ACP child
 * process for a single `TASK_DISPATCH`, allowing the agent to invoke
 * `autowonder_request_human_input` and `autowonder_request_human_approval` without
 * exposing the executor token to the model or shell environment.
 */
export class DispatchRequestsBridge {
  constructor({
    httpBaseUrl,
    dispatchId,
    attempt = 1,
    defaultStepId = '',
    executorToken,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    onProgress,
    log = console.error,
  }) {
    this.client = new DispatchRequestClient({ httpBaseUrl, dispatchId, executorToken, pollIntervalMs });
    this.dispatchId = dispatchId;
    this.attempt = attempt || 1;
    this.defaultStepId = defaultStepId ? String(defaultStepId) : '';
    this.onProgress = onProgress;
    this.log = log;
    this.authToken = randomBytes(24).toString('hex');
    this.server = null;
    this.url = '';
    this.abortController = new AbortController();
    this.approvedStepIds = new Set();
    this.approvalAttemptSeq = 0;
    this.inputAttemptSeq = 0;
  }

  async start() {
    if (this.server) return this.mcpServerConfig();
    this.server = http.createServer((req, res) => {
      void this.#handleHttp(req, res);
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const addr = this.server.address();
    this.url = `http://127.0.0.1:${addr.port}/mcp`;
    return this.mcpServerConfig();
  }

  mcpServerConfig() {
    if (!this.url) return null;
    return {
      type: 'http',
      name: 'autowonder-dispatch-requests',
      url: this.url,
      headers: [{ name: 'Authorization', value: `Bearer ${this.authToken}` }],
    };
  }

  hasApprovalForStep(stepId) {
    return this.approvedStepIds.has(String(stepId));
  }

  async requestHumanInput({ stepId, message, schema, key, timeoutSeconds } = {}) {
    const resolvedStepId = String(stepId || this.defaultStepId || '').trim();
    if (!resolvedStepId) throw new Error('stepId is required for human input request');
    const resolvedMessage = String(message || '').trim();
    if (!resolvedMessage) throw new Error('message is required for human input request');
    const resolvedSchema = normalizeInputSchema(schema);
    const resolvedKey = sanitizeRequestKey(key || `input-${resolvedStepId}-${this.attempt}-${++this.inputAttemptSeq}`);
    const timeout = clampTimeout(timeoutSeconds);

    return this.client.createAndWait({
      kind: 'INPUT',
      key: resolvedKey,
      stepId: resolvedStepId,
      stepAttempt: this.attempt,
      message: resolvedMessage.slice(0, 1024),
      schema: resolvedSchema,
      context: {},
      timeoutSeconds: timeout,
    }, {
      signal: this.abortController.signal,
      onCreated: (created) => {
        this.onProgress?.('human_input_requested', 'Waiting for human input',
          `Request #${created.id}: ${resolvedMessage.slice(0, 200)}`);
      },
    });
  }

  async requestHumanApproval({ stepId, message, summary, artifactContent, fingerprint, key } = {}) {
    const resolvedStepId = String(stepId || this.defaultStepId || '').trim();
    if (!resolvedStepId) throw new Error('stepId is required for human approval request');
    const resolvedMessage = String(message || 'Please review and approve the step deliverable.').trim();
    const resolvedSummary = String(summary || artifactContent || resolvedMessage).trim();
    const resolvedFingerprint = /^[0-9a-f]{64}$/.test(String(fingerprint || ''))
      ? String(fingerprint)
      : sha256Hex(resolvedSummary || `${this.dispatchId}:${resolvedStepId}:${this.attempt}`);
    const resolvedKey = sanitizeRequestKey(key || `approval-${resolvedStepId}-${this.attempt}-${++this.approvalAttemptSeq}`);

    const result = await this.client.createAndWait({
      kind: 'APPROVAL',
      key: resolvedKey,
      stepId: resolvedStepId,
      stepAttempt: this.attempt,
      message: resolvedMessage.slice(0, 1024),
      schema: null,
      context: {
        fingerprint: resolvedFingerprint,
        summary: resolvedSummary.slice(0, 4000),
      },
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    }, {
      signal: this.abortController.signal,
      onCreated: (created) => {
        this.onProgress?.('human_approval_requested', 'Waiting for human approval',
          `Approval #${created.id}: ${resolvedMessage.slice(0, 200)}`);
      },
    });

    if (result?.status === 'RESOLVED' && result?.answer?.action === 'approve') {
      this.approvedStepIds.add(resolvedStepId);
    }
    return result;
  }

  abort() {
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(new Error('Dispatch aborted'));
    }
  }

  async close() {
    this.abort();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise((resolve) => srv.close(() => resolve()));
  }

  async #handleHttp(req, res) {
    if (req.url !== '/mcp') {
      res.writeHead(404).end('Not Found');
      return;
    }
    if (req.headers.authorization !== `Bearer ${this.authToken}`) {
      res.writeHead(401).end('Unauthorized');
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end('Method Not Allowed');
      return;
    }

    let raw = '';
    for await (const chunk of req) raw += chunk.toString('utf8');
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      sendJsonRpc(res, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
      return;
    }

    if (body.id === undefined) {
      // JSON-RPC notification (e.g. notifications/initialized)
      res.writeHead(202).end();
      return;
    }

    try {
      const result = await this.#dispatchRpc(body.method, body.params || {});
      sendJsonRpc(res, { jsonrpc: '2.0', id: body.id, result });
    } catch (error) {
      sendJsonRpc(res, {
        jsonrpc: '2.0',
        id: body.id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  async #dispatchRpc(method, params) {
    if (method === 'initialize') {
      return {
        protocolVersion: params?.protocolVersion || MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'autowonder-dispatch-requests', version: '1.0.0' },
      };
    }
    if (method === 'ping') {
      return {};
    }
    if (method === 'tools/list') {
      return {
        tools: [
          {
            name: 'autowonder_request_human_input',
            description: 'Ask a human workspace participant a structured clarifying question during an AutoWonder SDLC step when askWhenUnclear is enabled, and wait for their reply.',
            inputSchema: {
              type: 'object',
              required: ['message', 'schema'],
              properties: {
                stepId: { type: 'string', description: 'SDLC step ID (defaults to currentStepId from sdlc.json).' },
                message: { type: 'string', description: 'Concise question or prompt shown to the human (max 1024 chars).' },
                schema: {
                  type: 'object',
                  description: 'JSON Schema (type: "object") with non-empty properties defining the expected answer fields.',
                },
                key: { type: 'string', description: 'Optional idempotency key matching [A-Za-z0-9_.:-]{1,191}.' },
                timeoutSeconds: { type: 'integer', description: 'Wait timeout in seconds (1..1800, default 1800).' },
              },
            },
          },
          {
            name: 'autowonder_request_human_approval',
            description: 'Submit a step deliverable for human approval when humanApprovalRequired is enabled on the SDLC step, and wait for approval or revision notes.',
            inputSchema: {
              type: 'object',
              required: ['message'],
              properties: {
                stepId: { type: 'string', description: 'SDLC step ID (defaults to currentStepId from sdlc.json).' },
                message: { type: 'string', description: 'Concise summary of what requires human approval (max 1024 chars).' },
                summary: { type: 'string', description: 'Detailed deliverable summary hashed to produce the required SHA-256 fingerprint.' },
                key: { type: 'string', description: 'Optional idempotency key matching [A-Za-z0-9_.:-]{1,191}.' },
              },
            },
          },
        ],
      };
    }
    if (method === 'tools/call') {
      const toolName = params?.name;
      const args = params?.arguments || {};
      if (toolName === 'autowonder_request_human_input') {
        const result = await this.requestHumanInput(args);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      }
      if (toolName === 'autowonder_request_human_approval') {
        const result = await this.requestHumanApproval(args);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      }
      throw new Error(`Unknown tool: ${toolName}`);
    }
    throw new Error(`Unsupported MCP method: ${method}`);
  }
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function normalizeInputSchema(schema) {
  if (schema && typeof schema === 'object' && schema.type === 'object'
      && schema.properties && typeof schema.properties === 'object'
      && Object.keys(schema.properties).length > 0) {
    return schema;
  }
  return {
    type: 'object',
    required: ['answer'],
    properties: {
      answer: { type: 'string', title: 'Answer' },
    },
  };
}

function sanitizeRequestKey(raw) {
  const cleaned = String(raw || '').replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 191);
  return cleaned || `req-${Date.now()}`;
}

function clampTimeout(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_SECONDS;
  return Math.max(1, Math.min(DEFAULT_TIMEOUT_SECONDS, Math.round(n)));
}

function sendJsonRpc(res, payload, statusCode = 200) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

async function safeParseJson(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

function unwrapPayload(body) {
  if (body && typeof body === 'object' && 'data' in body && 'success' in body) {
    return body.data;
  }
  return body;
}

function extractErrorMessage(body, fallback) {
  if (body && typeof body === 'object') {
    if (typeof body.message === 'string' && body.message.trim()) return body.message;
    if (typeof body.error === 'string' && body.error.trim()) return body.error;
  }
  return fallback;
}

function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Dispatch request aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Dispatch request aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
