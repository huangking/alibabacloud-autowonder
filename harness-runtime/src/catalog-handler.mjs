import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  AcpClient,
  extractCatalogModelsFromConfigOptions,
} from './acp-client.mjs';
import { buildChildEnv } from './conversation-handler.mjs';

/**
 * Responds to `QODER_MODEL_CATALOG_REQUEST` frames by probing the live ACP child's
 * `configOptions` (`id === "model"`) and reporting `{ id, name }` back via `QODER_MODEL_CATALOG_RESULT`.
 */
export class CatalogHandler {
  constructor({ config, acpCommand, sendFrame, log = console.error, clientFactory }) {
    this.config = config;
    this.acpCommand = acpCommand;
    this.sendFrame = sendFrame;
    this.log = log;
    this.clientFactory = clientFactory || ((opts) => new AcpClient(opts));
    this.inflight = null;
  }

  async handleCatalogRequest(frame) {
    const requestId = frame.requestId;
    if (!requestId) return;
    if (frame.executorId && Number(frame.executorId) !== this.config.executorId) return;
    if (frame.provider && frame.provider !== this.config.provider) return;

    try {
      if (!this.inflight) {
        this.inflight = this.#discoverModels().finally(() => {
          this.inflight = null;
        });
      }
      const models = await this.inflight;
      this.sendFrame({
        type: 'QODER_MODEL_CATALOG_RESULT',
        requestId,
        provider: this.config.provider,
        success: models.length > 0,
        models,
      });
    } catch (error) {
      if (this.config.debug) {
        this.log(`[catalog] model discovery failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.sendFrame({
        type: 'QODER_MODEL_CATALOG_RESULT',
        requestId,
        provider: this.config.provider,
        success: false,
        models: [],
      });
    }
  }

  async #discoverModels() {
    const probeDir = path.join(this.config.workspaceRoot, '.catalog-probe');
    await mkdir(probeDir, { recursive: true });
    const client = this.clientFactory({
      command: this.acpCommand.command,
      args: this.acpCommand.args,
      cwd: probeDir,
      env: buildChildEnv(this.config),
      debug: this.config.debug,
      log: this.log,
    });
    try {
      await client.ensureStarted();
      const created = await client.newSession({ cwd: probeDir, mcpServers: [] });
      const models = extractCatalogModelsFromConfigOptions(created?.configOptions || []);
      if (created?.sessionId) {
        await client.closeSession(created.sessionId);
      }
      return models;
    } finally {
      await client.dispose();
    }
  }
}
