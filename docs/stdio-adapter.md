# Stdio Companion Adapter Protocol (`supplier-adapter.json`)

`agy-supplier-models` supports local CLI / companion model runtimes without requiring an HTTP proxy or extracting third-party OAuth credentials. Any companion plugin can expose models directly into the Antigravity chat-box model selector by placing a `supplier-adapter.json` manifest in its plugin folder (`~/.gemini/config/plugins/<plugin-name>/supplier-adapter.json`) or listing its manifest path in `~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json` under `stdioAdapters`.

## 1. Manifest Schema (`supplier-adapter.json`)

```json
{
  "schemaVersion": 1,
  "id": "my-cli-adapter",
  "name": "My Local CLI Pool",
  "shortTitle": "CLI",
  "icon": "openai",
  "entry": "scripts/chat-bridge.mjs",
  "runtime": "node",
  "sessionMode": "resume",
  "excludeFromAutoMix": true,
  "configPath": "~/.gemini/antigravity/plugin_data/my-cli-adapter/config.json",
  "defaultModels": ["model-pro", "model-fast"],
  "variantSelector": {
    "enabled": true,
    "autoId": "auto",
    "autoLabel": "Auto",
    "autoDisplayName": "Auto",
    "autoTooltip": "Automatically select the healthiest variant",
    "quotaGlobalKey": "__myAdapterUiState"
  }
}
```

### Security Invariants
- `entry` MUST resolve strictly within the manifest's directory (parent `..` traversal and absolute escapes are rejected).
- Child processes inherit `ELECTRON_RUN_AS_NODE=1` (when hosted by Electron sidecars) and `NODE_USE_ENV_PROXY=0`, and run with `shell: false` and `windowsHide: true`.
- By default (`excludeFromAutoMix: true`), CLI adapters are excluded from automatic blind-review / Swarm hooks and HTTP fallback pools.

## 2. NDJSON Wire Protocol (stdin -> stdout)

### `probe` (Zero-Quota Health Check)
- **stdin**: `{"action":"probe","model":"auto/model-pro"}\n`
- **stdout**: `{"ok":true,"latencyMs":120,"summary":"Auto -> Account 2 (5h 80% / 7d 90%)"}\n`

### `run` (Streaming Execution + Graceful Abort)
- **stdin (line 1)**:
  ```json
  {
    "action": "run",
    "model": "auto/model-pro",
    "reasoningEffort": "high",
    "prompt": "...",
    "systemPrompt": "...",
    "cwd": "/abs/workspace",
    "toolsMode": "off | web_readonly | full",
    "images": [{ "mimeType": "image/png", "base64": "..." }],
    "sessionId": "optional-previous-session-id"
  }
  ```
- **stdin (optional abort line, Windows-safe)**: `{"type":"abort"}\n`
- **stdout (NDJSON events)**:
  - `{"type":"init","accountId":"acc2","accountLabel":"Account 2","model":"acc2/model-pro"}`
  - `{"type":"phase","phase":"thinking | tool"}`
  - `{"type":"heartbeat","phase":"thinking","elapsedMs":12000,"accountLabel":"Account 2"}`
  - `{"type":"thinking","text":"...","streaming":true}`
  - `{"type":"tool_start","id":"t1","name":"apply_patch","path":"src/app.js"}`
  - `{"type":"tool_end","id":"t1","name":"apply_patch","path":"src/app.js","ok":true,"added":3,"removed":1}`
  - `{"type":"delta","text":"token","streaming":true}` (omit `streaming: true` for whole-message chunks)
  - `{"type":"done","text":"full text","accountId":"acc2","accountLabel":"Account 2","model":"model-pro","requestedAccount":"auto","sessionId":"acc2:thread_1"}`
  - `{"type":"error","code":"ABORT_ERR","hadSideEffects":false,"message":"..."}`

## 3. User Overrides (`config.json`)

Users can disable or customize any discovered adapter in `~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json`:

```json
{
  "excludeStdioAdapters": false,
  "adapters": {
    "my-cli-adapter": {
      "enabled": true,
      "models": ["model-pro"]
    }
  }
}
```
