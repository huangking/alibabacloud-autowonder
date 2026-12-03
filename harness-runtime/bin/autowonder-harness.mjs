#!/usr/bin/env node
import { parseConnectArgs } from '../src/cli-args.mjs';
import { AutoWonderHarnessClient } from '../src/ws-client.mjs';

const USAGE = `Usage:
  node harness-runtime/bin/autowonder-harness.mjs connect \\
    --ws-url <ws://host:port/ws/executor> \\
    --token <executor-token> \\
    --executor-id <id> \\
    [--provider dsh] \\
    [--model deepseek-v4-flash] \\
    [--reasoning-effort medium] \\
    [--memory-mode platform] \\
    [--max-tasks 5] \\
    [--workspace-root <path>] \\
    [--acp-cmd "<custom ACP command>"] \\
    [--debug]
`;

async function main() {
  let config;
  try {
    config = parseConnectArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[autowonder-harness] ${error.message}\n\n${USAGE}`);
    process.exit(1);
  }
  if (config.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const client = new AutoWonderHarnessClient(config);
  const shutdown = async (signal) => {
    console.error(`[autowonder-harness] Received ${signal}, shutting down...`);
    await client.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  client.start();
}

main();
