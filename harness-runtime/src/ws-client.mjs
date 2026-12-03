import os from 'node:os';
import { resolveAcpCommand } from './acp-client.mjs';
import { CatalogHandler } from './catalog-handler.mjs';
import { deriveHttpBaseUrl } from './cli-args.mjs';
import { ConversationHandler } from './conversation-handler.mjs';
import { DispatchHandler } from './dispatch-handler.mjs';

const RUNTIME_VERSION = '1.0.0';
const PROTOCOL_FEATURES = [
  'AGENT_ENVIRONMENT_VARIABLES_V1',
  'TASK_MODEL_SELECTION_V1',
  'QODER_MODEL_CATALOG_V1',
];

export class AutoWonderHarnessClient {
  constructor(config, { log = console.error, clientFactory } = {}) {
    this.config = config;
    this.log = log;
    this.httpBaseUrl = deriveHttpBaseUrl(config.wsUrl);
    this.acpCommand = resolveAcpCommand(config.provider, config.acpCommandRaw);
    this.ws = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.stopping = false;
    this.reconnectDelayMs = 1500;

    const sendFrame = (frame) => this.sendFrame(frame);
    this.conversationHandler = new ConversationHandler({
      config, httpBaseUrl: this.httpBaseUrl, acpCommand: this.acpCommand, sendFrame, log, clientFactory,
    });
    this.dispatchHandler = new DispatchHandler({
      config, httpBaseUrl: this.httpBaseUrl, acpCommand: this.acpCommand, sendFrame, log, clientFactory,
    });
    this.catalogHandler = new CatalogHandler({
      config, acpCommand: this.acpCommand, sendFrame, log, clientFactory,
    });
  }

  buildConnectUrl() {
    const url = new URL(this.config.wsUrl);
    url.searchParams.set('executorId', String(this.config.executorId));
    url.searchParams.set('token', this.config.token);
    url.searchParams.set('maxConcurrentDispatches', String(this.config.maxTasks));
    const hostname = os.hostname();
    if (hostname) url.searchParams.set('hostname', hostname);
    return url.toString();
  }

  start() {
    this.stopping = false;
    this.log(`[autowonder-harness] Connecting executorId=${this.config.executorId} provider=${this.config.provider} model=${this.config.model}`);
    this.log(`[autowonder-harness] ACP backend: ${this.acpCommand.command} ${this.acpCommand.args.join(' ')}`);
    this.#connect();
  }

  #connect() {
    if (this.stopping) return;
    const ws = new WebSocket(this.buildConnectUrl());
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.reconnectDelayMs = 1500;
      this.log(`[autowonder-harness] Connected to ${this.config.wsUrl} (executorId=${this.config.executorId})`);
      this.#sendHeartbeat();
      this.heartbeatTimer = setInterval(() => this.#sendHeartbeat(), 5000);
    });

    ws.addEventListener('message', (event) => {
      this.#onMessage(String(event.data));
    });

    ws.addEventListener('error', (event) => {
      if (this.config.debug) {
        this.log(`[autowonder-harness] WebSocket error: ${event?.message || 'connection error'}`);
      }
    });

    ws.addEventListener('close', (event) => {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      if (this.stopping) return;
      this.log(`[autowonder-harness] Disconnected (code=${event.code} reason=${event.reason || 'none'}). Reconnecting in ${this.reconnectDelayMs}ms...`);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
        this.#connect();
      }, this.reconnectDelayMs);
    });
  }

  #sendHeartbeat() {
    this.sendFrame({
      type: 'HEARTBEAT',
      version: RUNTIME_VERSION,
      model: this.config.model,
      runningDispatchIds: Array.from(this.dispatchHandler.running.keys()),
      protocolFeatures: PROTOCOL_FEATURES,
    });
  }

  sendFrame(frame) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  #onMessage(raw) {
    let frame;
    try {
      frame = JSON.parse(raw);
    } catch {
      this.log('[autowonder-harness] Received invalid JSON frame');
      return;
    }
    if (this.config.debug) {
      this.log(`[autowonder-harness] <- ${frame.type}`);
    }
    switch (frame.type) {
      case 'CONVERSATION_TURN':
        void this.conversationHandler.handleTurn(frame);
        break;
      case 'CONVERSATION_TURN_CANCEL':
        this.conversationHandler.handleCancel(frame);
        break;
      case 'TASK_DISPATCH':
        void this.dispatchHandler.handleDispatch(frame);
        break;
      case 'QODER_MODEL_CATALOG_REQUEST':
        void this.catalogHandler.handleCatalogRequest(frame);
        break;
      default:
        if (this.config.debug) {
          this.log(`[autowonder-harness] Ignoring unhandled frame type=${frame.type}`);
        }
    }
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.reconnectTimer);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close(1000, 'shutdown');
    }
    await this.conversationHandler.dispose();
    await this.dispatchHandler.dispose();
  }
}
