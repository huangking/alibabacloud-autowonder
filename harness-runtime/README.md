# AutoWonder Universal ACP Harness Runtime

Zero-dependency Node.js 22+ runtime that connects **DeepSeek Harness (`dsh --profile acp`)** — or any other **Agent Client Protocol (ACP v1)** stdio agent CLI — to an AutoWonder server's `/ws/executor` WebSocket endpoint.

## Quick Start (DeepSeek Harness `dsh`)

1. Ensure `Node.js 22+` is installed and `DEEPSEEK_API_KEY` is set (either in your shell environment, in `$DSH_HOME/.credentials.yaml`, or mounted via AutoWonder's encrypted **Environment Variables** `DEEPSEEK_API_KEY` preset).
2. In AutoWonder (`http://localhost:7001`), create an executor with client type **DeepSeek Harness (dsh)** and copy its generated launch command:

```bash
DEEPSEEK_API_KEY="sk-..." \
node harness-runtime/bin/autowonder-harness.mjs connect \
  --ws-url ws://localhost:7001/ws/executor \
  --token <executor-token> \
  --executor-id <executor-id> \
  --provider dsh \
  --memory-mode platform \
  --max-tasks 5 \
  --model deepseek-v4-flash \
  --reasoning-effort medium
```

## Customizing the Underlying ACP CLI

- **Default for `--provider dsh`:** uses `dsh --profile acp` if `dsh` is on `PATH`, otherwise falls back to `npx -y @deepseek-ai/dsh --profile acp`.
- **Override with a local `deepseek-harness` checkout or any ACP v1 CLI:**
  - Flag: `--acp-cmd "pnpm --dir /path/to/deepseek-harness dsh --profile acp"` (or `--dsh-cmd ...`)
  - Environment variable: `AUTOWONDER_ACP_CMD="..."` or `AUTOWONDER_DSH_CMD="..."`
- **Dedicated `DSH_HOME`:** defaults to `<workspaceRoot>/.dsh-home` unless `DSH_HOME` is already set in your environment.

## Tests

```bash
node --test harness-runtime/test/*.test.mjs
```
