# browser-llm-bridge

[![Demo video: browser-llm-bridge](https://img.youtube.com/vi/MsD6_RS6b28/hqdefault.jpg)](https://youtu.be/MsD6_RS6b28)

**Demo video:** https://youtu.be/MsD6_RS6b28

OpenAI-compatible local REST bridge for routing coding-agent model requests through a browser-hosted LLM session.

The project currently implements one browser service adapter: **ChatGPT Web**. The code is shaped so additional browser services, such as a future DeepSeek Web adapter, can be added later without changing the OpenAI-compatible REST surface.

There is **no official LLM API upstream mode**. The backend is a locally attached Chrome/Chromium/Edge browser controlled through Chrome DevTools Protocol (CDP).

```text
Codex / Pi / compatible coding harness
        |
        |  OpenAI-compatible /v1/responses or /v1/chat/completions
        |  including instructions, messages, tools, tool_choice, tool results
        v
Local proxy on 127.0.0.1
        |
        |  Serializes the current request into the configured browser service
        v
Browser-service tab in local Chrome
(logged-in or anonymous, depending on selected service behavior)
        |
        |  JSON envelope: final answer or tool_calls
        v
Local proxy converts envelope back to OpenAI-compatible REST response
        |
        v
Codex / Pi executes tools locally and sends tool results in the next request
```

## Browser services

Configured by:

```env
BROWSER_SERVICE=chatgpt
```

The selected service adapter owns its default page URL.

Currently implemented:

| Service id | Status | Default URL |
| --- | --- | --- |
| `chatgpt` | implemented | `https://chatgpt.com` |

Future services are added by creating one adapter file under `src/services/`. `src/services/index.js` auto-discovers service adapter files, so the REST endpoints remain stable and no central catalog needs to be edited.

## Critical design point: tools come from the REST request

The proxy does **not** hardcode Codex, Pi, shell, file, edit, or patch tools.

The fixed browser protocol prompt contains only transport/protocol rules, loaded from:

```text
system/browser-protocol.md
```

Actual tools are extracted dynamically from each incoming REST request:

- `/v1/responses`: `body.tools`
- `/v1/chat/completions`: `body.tools`

The proxy serializes those current-request tool definitions into the browser prompt and validates any returned tool calls against the same request-local tool names. If the browser service asks for a tool that was not supplied in the current REST request, the proxy rejects that output instead of forwarding an invented tool call to the harness.

Codex or Pi remains the **agent harness** and source of truth for instructions, workspace context, available tools, tool schemas, sandbox semantics, and tool-call/tool-result history. The proxy is only a browser transport bridge plus JSON-envelope translator. Harness-provided `system`/`developer` messages and Responses `instructions` are injected after the fixed JSON-envelope protocol, so the bridge keeps control of parseable output while the harness controls task behavior.

## Important limitations

This project drives a web UI, not a real model API:

- Web UIs do not expose API-grade structured tool calls.
- The proxy therefore asks the browser service to return a JSON envelope and translates that envelope to OpenAI-compatible objects. If the browser service wraps the JSON in a Markdown fence or adds small prose around it, the adapter extracts the first balanced JSON object and validates that envelope. If no valid envelope can be extracted, the adapter asks the browser service to repair the answer before failing closed.
- UI selectors can break when the web app changes.
- `/v1/chat/completions` and `/v1/responses` both support fake SSE streaming by waiting for the browser response and then emitting OpenAI-compatible stream chunks. This satisfies clients that require `stream=true`, but it is not real token-by-token browser streaming.
- Browser conversation behavior is always per-request: every REST request opens a fresh disposable browser chat. By default the bridge closes that tab after the JSON envelope is parsed; set `BROWSER_CLOSE_TAB_AFTER_RESPONSE=false` for debugging.
- This avoids hidden browser-chat state, cross-agent contamination, and session-key ambiguity when multiple coding agents run in parallel.
- Browser requests run concurrently across disposable tabs; the bridge does not add an application-level concurrency queue.
- Model selection and reasoning effort use whatever is selected in the browser UI unless service-specific UI automation is added later.

Use it only as a local experiment with your own local browser profile. Logged-in use is optional for services that support anonymous access, but logged-in sessions may have different limits/features.

## What this implements

- `GET /healthz`
- `GET /v1/models`
- `POST /v1/responses`
- `POST /v1/responses/compact`
- `POST /v1/chat/completions`
- `POST /admin/reset-browser-session`
- `GET /api/tags` as a minimal Ollama-style probe endpoint
- Optional bearer-token protection for the local proxy
- Chrome CDP attach or optional Chrome launch
- Dedicated persistent Chrome profile for this proxy
- Browser-protocol prompt from `system/browser-protocol.md`
- Disposable per-request browser chats only
- Persisted `/v1/responses` chain reconstruction for clients that use `previous_response_id`
- Auto-discovered service adapter registry with ChatGPT as the first adapter
- Dynamic request-local tool injection from OpenAI-compatible `tools` fields
- Dynamic harness instruction injection from Responses `instructions` and Chat Completions `system`/`developer` messages
- Tool-call validation against the current REST request
- Strict JSON-envelope validation and repair retry
- JSON-envelope translation to OpenAI-compatible Responses and Chat Completions objects

## Browser prompt composition order

Each request sent to the browser service is composed in this order:

```text
1. Fixed Browser LLM Bridge protocol from system/browser-protocol.md
2. Fixed JSON-envelope format instructions
3. Harness-provided system/developer instructions
   - Responses: body.instructions and any system/developer input items
   - Chat Completions: messages with role=system or role=developer
4. Request-local tool definitions from body.tools
5. Full conversation/input payload, including user messages, assistant history, tool calls, and tool results
```

The JSON protocol stays first because the browser UI has no API-level structured-output channel. The harness instructions are injected immediately after it and remain the task-specific authority unless they conflict with the JSON envelope contract.

## Requirements

- Node.js 20+
- Google Chrome, Chromium, or Microsoft Edge installed locally
- A dedicated browser profile that can access the configured service, currently `https://chatgpt.com`
- Codex CLI, Pi, or another OpenAI-compatible coding-agent harness

## Cross-platform setup

1. Install dependencies:

```bash
npm install
```

2. Review the committed default `.env` file and adjust local settings as needed.

3. Start a separate Chrome window with a dedicated persistent profile and then start the REST server:

```bash
npm run start
```

This runs `npm run start:chrome` first and then `npm run start:server`. To start only the browser window, use:

```bash
npm run start:chrome
```

This launcher always uses a profile dedicated to this proxy. It does **not** copy your normal Chrome profile and it does **not** attach the debug port to your normal already-running browser profile.

Default dedicated profile path:

```text
~/.browser-llm-bridge/chrome-user-data
```

The first time, open the configured browser service in that Chrome window. For the current `chatgpt` adapter, anonymous use is allowed by default when ChatGPT offers an anonymous prompt. You may still log in manually if you want to use your account session. Later runs reuse the same dedicated profile.

4. Verify that the browser-service tab shows a usable prompt input. If anonymous access is not available for the selected service, log in manually in the dedicated Chrome profile.

To start only the REST server after Chrome is already running, use:

```bash
npm run start:server
```

Default debug settings:

```text
Debug URL: http://127.0.0.1:9222
Profile directory: Default
Dedicated user data dir: ~/.browser-llm-bridge/chrome-user-data
```

You can override launcher settings either in `.env` or through command-line flags:

```bash
node scripts/start-chrome-debug.js --profile-directory "Default" --port 9222
node scripts/start-chrome-debug.js --user-data-dir "/path/to/dedicated-profile"
node scripts/start-chrome-debug.js --service chatgpt
```

## Manual Chrome launch examples

The Node launcher above is preferred. These equivalent manual commands are useful for debugging. Always use the dedicated `--user-data-dir` for this proxy; do not point it at your live default Chrome user data directory.

Windows PowerShell:

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --remote-debugging-address=127.0.0.1 `
  --remote-debugging-port=9222 `
  --new-window `
  --user-data-dir="$env:USERPROFILE\.browser-llm-bridge\chrome-user-data" `
  --profile-directory="Default" `
  https://chatgpt.com
```

macOS:

```bash
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9222 \
  --new-window \
  --user-data-dir="$HOME/.browser-llm-bridge/chrome-user-data" \
  --profile-directory="Default" \
  https://chatgpt.com
```

Linux:

```bash
google-chrome \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9222 \
  --new-window \
  --user-data-dir="$HOME/.browser-llm-bridge/chrome-user-data" \
  --profile-directory="Default" \
  https://chatgpt.com
```

## Proxy configuration

Review the committed default `.env` and adjust as needed:

```env
BROWSER_SERVICE=chatgpt
LOCAL_MODEL_ID=browser-llm-bridge
HOST=127.0.0.1
PORT=11434
LOCAL_API_KEY=local-dev-token
BROWSER_CLOSE_TAB_AFTER_RESPONSE=true
RESPONSE_STORE_DIR=
CHROME_DEBUG_HOST=127.0.0.1
CHROME_DEBUG_PORT=9222
CHROME_AUTO_LAUNCH=false
CHROME_PATH=
CHROME_USER_DATA_DIR=
CHROME_PROFILE_DIRECTORY=Default
BROWSER_ACTION_TIMEOUT_MS=120000
BROWSER_RESPONSE_STABLE_MS=2500
BROWSER_MAX_RESPONSE_WAIT_MS=600000
LOG_FORMAT=dev
```

Each browser service adapter owns its default page URL. For `BROWSER_SERVICE=chatgpt`, the adapter opens `https://chatgpt.com`. There is intentionally no generic service URL environment variable; future services should expose their own default URL from their adapter file.

Login is intentionally optional. The bridge waits for a usable prompt input. If the selected service does not expose an anonymous prompt, log in manually in the dedicated Chrome profile. Anonymous browser sessions can have lower limits, fewer model/options, CAPTCHA/interstitial prompts, or different UI behavior depending on the service.

The browser protocol path is hardcoded to `system/browser-protocol.md`. Do not put static Codex/Pi tools there. The active tool list must come from the current REST request.

Browser conversation behavior is intentionally not configurable: the bridge always uses a fresh disposable browser chat per REST request. By default, it closes that tab after the response is parsed. This is less tidy in the ChatGPT sidebar, but it is the most reliable behavior for parallel coding agents and prevents hidden browser-chat memory from becoming a second state store.

`BROWSER_CLOSE_TAB_AFTER_RESPONSE=false` keeps completed request tabs open for debugging. This is useful when checking selector behavior, prompt formatting, JSON extraction, or repair prompts. Use the default `true` during normal agent work to avoid tab buildup.

Browser request concurrency is intentionally not limited by the bridge. Each incoming request owns its own disposable tab; practical limits come from Chrome, the service UI, and the service account/session behavior.

`RESPONSE_STORE_DIR` controls the local folder used by `/v1/responses` to persist response-chain records. When a client sends `previous_response_id`, the bridge loads the previous local records and includes them in the next browser prompt so the browser request is still self-contained. Empty means `~/.browser-llm-bridge/responses`.

`CHROME_AUTO_LAUNCH=true` lets the proxy start Chrome when no debug endpoint is available. It uses the same dedicated profile behavior as `npm run start:chrome`. Manual startup is usually clearer because you can see whether the browser-service tab has a usable prompt or needs login.

Dedicated profile behavior:

- `CHROME_USER_DATA_DIR` set: launch Chrome from that dedicated user data directory.
- `CHROME_USER_DATA_DIR` empty: launch Chrome from `~/.browser-llm-bridge/chrome-user-data`.
- `CHROME_PROFILE_DIRECTORY`: profile inside the dedicated user data directory, usually `Default`.

The dedicated profile can be anonymous when the selected service supports anonymous prompting. Logging in is never forced by config; log in manually only when the service requires it or when you want account-specific features.

## Smoke tests

Run the cross-platform Node smoke test:

```bash
npm run smoke
```

Health check:

```bash
curl http://127.0.0.1:11434/healthz
```

Chat Completions smoke test without tools:

```bash
curl http://127.0.0.1:11434/v1/chat/completions \
  -H "Authorization: Bearer local-dev-token" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "browser-llm-bridge",
    "messages": [{"role":"user","content":"Reply with only: proxy-ok"}],
    "temperature": 0
  }'
```

Chat Completions smoke test with a request-local tool definition:

```bash
curl http://127.0.0.1:11434/v1/chat/completions \
  -H "Authorization: Bearer local-dev-token" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "browser-llm-bridge",
    "messages": [
      {"role":"user","content":"Use the inspect_file tool to inspect package.json."}
    ],
    "tools": [
      {
        "type": "function",
        "function": {
          "name": "inspect_file",
          "description": "Read a file from the local workspace.",
          "parameters": {
            "type": "object",
            "properties": {
              "path": {"type":"string"}
            },
            "required": ["path"]
          }
        }
      }
    ],
    "tool_choice": "auto"
  }'
```

Responses smoke test with a request-local tool definition:

```bash
curl http://127.0.0.1:11434/v1/responses \
  -H "Authorization: Bearer local-dev-token" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "browser-llm-bridge",
    "instructions": "You are a coding agent. Use only tools supplied in this request.",
    "input": "Inspect package.json using the available tool.",
    "tools": [
      {
        "type": "function",
        "name": "inspect_file",
        "description": "Read a file from the local workspace.",
        "parameters": {
          "type": "object",
          "properties": {
            "path": {"type":"string"}
          },
          "required": ["path"]
        }
      }
    ],
    "tool_choice": "auto"
  }'
```

Reset browser adapter state. In per-request mode this is normally a no-op because browser chats are disposable:

```bash
curl -X POST http://127.0.0.1:11434/admin/reset-browser-session \
  -H "Authorization: Bearer local-dev-token"
```

## Development checks

Run configuration validation, syntax checks, module import checks, and ESLint together:

```bash
npm run check
```

Run only the complexity-oriented ESLint rules:

```bash
npm run lint
```

The ESLint configuration treats complexity findings as warnings so the code can still run while highlighting functions that should be refactored next.

## Codex configuration

Copy `config/codex.config.example.toml` into either `~/.codex/config.toml` or `.codex/config.toml` inside a trusted repository.

```toml
model_provider = "browser_llm_bridge"
model = "browser-llm-bridge"
model_reasoning_effort = "medium"
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[model_providers.browser_llm_bridge]
name = "Browser LLM Bridge"
base_url = "http://127.0.0.1:11434/v1"
env_key = "LOCAL_API_KEY"
wire_api = "responses"
request_max_retries = 1
stream_max_retries = 0
stream_idle_timeout_ms = 600000
```

Then set the local proxy key before starting Codex:

Windows PowerShell:

```powershell
$env:LOCAL_API_KEY = "local-dev-token"
codex
```

macOS/Linux:

```bash
export LOCAL_API_KEY="local-dev-token"
codex
```


## Pi configuration

Pi supports custom providers through `~/.pi/agent/models.json`. Use the included sample:

```text
config/pi.models.example.json
```

Copy or merge it into Pi's model configuration file:

Windows PowerShell:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.pi\agent" | Out-Null
Copy-Item .\config\pi.models.example.json "$env:USERPROFILE\.pi\agent\models.json"
$env:LOCAL_API_KEY = "local-dev-token"
pi
```

macOS/Linux:

```bash
mkdir -p ~/.pi/agent
cp config/pi.models.example.json ~/.pi/agent/models.json
export LOCAL_API_KEY="local-dev-token"
pi
```

The sample registers this bridge as an OpenAI Chat Completions-compatible provider:

```json
{
  "providers": {
    "browser-llm-bridge": {
      "baseUrl": "http://127.0.0.1:11434/v1",
      "api": "openai-completions",
      "apiKey": "$LOCAL_API_KEY",
      "authHeader": true,
      "models": [
        { "id": "browser-llm-bridge", "name": "Browser LLM Bridge" }
      ]
    }
  }
}
```

Pi does not automatically read this project's `.env`, so export `LOCAL_API_KEY` in the shell before starting Pi. Its value must match `LOCAL_API_KEY` in this project's `.env`; with the committed defaults, that value is `local-dev-token`.

This project exposes both `/v1/chat/completions` and `/v1/responses`. The Pi sample uses `openai-completions` because it is the most compatible OpenAI-style API mode. Both Chat Completions and Responses streaming are implemented as fake SSE: the bridge waits for the browser result, then emits stream chunks to satisfy clients that expect `stream=true`.

## Adding another browser service later

Add one adapter file under `src/services/`. The filename is not important, but the exported service id is. `src/services/index.js` discovers all `*.js` files in that directory except `index.js` and files starting with `_`.

Example future `src/services/deepseek.js` shape:

```js
export const service = {
  id: 'deepseek',
  displayName: 'DeepSeek Web',
  family: 'deepseek-browser',
  backend: 'deepseek-browser-cdp',
  ownedBy: 'local-deepseek-browser',
  defaultBaseUrl: 'https://chat.deepseek.com',
  defaultModelId: 'deepseek-browser-reasoner'
};

export async function health() {
  // return browser/CDP and service-page readiness information
}

export async function resetSession() {
  // close/reset the current service page
}

export async function sendPrompt(prompt, options) {
  // send prompt to the service UI and return a parsed JSON envelope
}
```

Keep `system/browser-protocol.md`, the REST endpoints, dynamic tools, and envelope mapping generic. Service-specific selectors, auth detection, URL assumptions, and DOM behavior should stay inside the service adapter file.

## Tool-call bridge protocol

Because browser LLM UIs do not provide a structured tool-call channel, the proxy uses this JSON envelope protocol in the browser conversation.

Final answer envelope:

```json
{
  "kind": "final",
  "content": "text to return to Codex/Pi"
}
```

Tool-call envelope:

```json
{
  "kind": "tool_calls",
  "tool_calls": [
    {
      "id": "call_unique_id",
      "name": "tool_name_from_current_request",
      "arguments": {
        "arg": "value"
      }
    }
  ]
}
```

The proxy translates `kind=tool_calls` into OpenAI-compatible `function_call` / `tool_calls` objects. Codex or Pi executes those tools locally according to its sandbox and approval policy, then sends the tool results back on the next REST request.

## Security notes

- Keep `HOST=127.0.0.1` and `CHROME_DEBUG_HOST=127.0.0.1`.
- Do not expose Chrome remote debugging on a public or LAN interface.
- Do not print or export cookie values. This project never reads cookie values directly.
- Keep `LOCAL_API_KEY` enabled.
- Use only the dedicated Chrome profile for this proxy.
- Close the debug-enabled Chrome when finished.

## Troubleshooting

### `Chrome CDP is not reachable`

Start Chrome with:

```bash
npm run start:chrome
```

The launcher uses a separate dedicated profile and should not conflict with your normal Chrome windows. If CDP still does not become reachable, close any existing Chrome window using the same dedicated profile, or choose another `CHROME_DEBUG_PORT`.

### Prompt input not found / login needed

Open the attached Chrome window and verify that the selected browser service shows a usable prompt input. If anonymous access is not available, log in manually in the dedicated profile and retry the request. The login should persist in the dedicated profile.

### `Could not find ChatGPT prompt input`

The ChatGPT DOM may have changed, the anonymous prompt may be unavailable, an interstitial may be blocking input, or the dedicated profile may need manual login. Update the ChatGPT adapter selectors in `src/services/chatgpt.js` only if the UI changed. Future browser services should use their own selector module instead of changing the generic server layer.


### `/v1/responses` returns `unknown_previous_response_id`

The bridge is browser-stateless, so `/v1/responses` continuations with `previous_response_id` are reconstructed from the local response store. This error means the referenced response id was not created by this local server, the response-store folder was deleted, or `RESPONSE_STORE_DIR` points to a different location than the one used for the previous request.

Use `/v1/chat/completions` when the client can send the full `messages[]` history itself. Use `/v1/responses` when the client expects Responses-style continuations; the bridge will persist local response records and rebuild the context from `previous_response_id`.

### A client expects streaming

`/v1/chat/completions` and `/v1/responses` accept `stream=true` and emit fake SSE after the browser response is complete. This avoids client-side failures in stream-oriented harnesses such as Pi, but it does not provide token-by-token latency.


### ESLint still reports `src/session-router.js` warnings

`src/session-router.js` was removed when the bridge was simplified to disposable per-request browser chats. If ESLint still reports warnings from that file, your working tree still contains a stale file from an older version, usually because a zip was extracted over an existing project folder. Delete the stale file or extract this release into a clean directory:

```bash
rm -f src/session-router.js
npm run check
```

On Windows PowerShell:

```powershell
Remove-Item .\src\session-router.js -ErrorAction SilentlyContinue
npm run check
```

### Browser service did not return a valid JSON envelope

The adapter validates the browser response before returning it to the REST client. It first attempts to parse a bare JSON envelope. If ChatGPT returns Markdown such as ```json fences, or prose surrounding the envelope, the adapter extracts the first balanced JSON object and validates the extracted envelope. If no valid envelope can be extracted, the adapter sends a correction prompt to the browser service and asks it to repair the answer. After the configured repair attempts are exhausted, the proxy fails closed with `invalid_browser_json_envelope` instead of forwarding malformed output to Codex/Pi.

### Browser service requested an unknown tool

The proxy validates browser-returned tool calls against the current request's `tools` list. This error means the browser service produced a tool call for a tool name that Codex/Pi did not supply in that specific REST request. Simplify the harness prompt or inspect the current request's `tools` array if this happens repeatedly.

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE).
