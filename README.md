# browser-llm-bridge

> [!WARNING]
> This project is a **proof of concept**. It depends on browser automation against third-party web UIs, so it can break at any time when those UIs change.
>
> Keep it local, experimental, and low-profile. Sharing it widely or giving it unnecessary visibility may increase the chance that the underlying web flows change and break the project. 🤫

[![Browser LLM Bridge demo](https://img.youtube.com/vi/MsD6_RS6b28/maxresdefault.jpg)](https://youtu.be/MsD6_RS6b28)

[Watch the demo on YouTube](https://youtu.be/MsD6_RS6b28)

`browser-llm-bridge` is a local Node.js proxy that exposes an OpenAI-compatible REST interface while using a browser-hosted LLM web UI as the reasoning backend.

It is intended for local coding-agent harnesses such as Codex or Pi.

```text
Codex / Pi
  -> OpenAI-compatible REST request
  -> browser-llm-bridge
  -> local Chrome via DevTools Protocol
  -> ChatGPT Web / Claude Web
  -> JSON envelope response
  -> OpenAI-compatible response back to Codex / Pi
```

The bridge does not execute coding tools. Codex, Pi, or the calling agent remains responsible for reading files, editing files, running commands, and returning tool results.

For detailed architecture, constraints, and coding-agent instructions, see [`AGENTS.md`](./AGENTS.md).

## Supported browser services

Currently implemented:

```env
BROWSER_SERVICE=chatgpt
```

```env
BROWSER_SERVICE=claude
```

Future services can be added by creating a new adapter under `src/services/`.

## Requirements

* Node.js 20+ (Node 22+ recommended)
* Chrome, Chromium, or Edge
* A local browser profile dedicated to this bridge
* A coding-agent client that can call an OpenAI-compatible endpoint

## Install

```bash
npm install
```

## Start

```bash
npm run start
```

This starts:

1. Chrome with a dedicated debug profile.
2. The local OpenAI-compatible bridge server.

By default, the server listens on:

```text
http://127.0.0.1:11434
```

The OpenAI-compatible base URL is:

```text
http://127.0.0.1:11434/v1
```

## Browser login

Login is optional from the bridge perspective.

Some services may work anonymously. Others may require that you log in manually inside the dedicated Chrome window opened by:

```bash
npm run start:chrome
```

The bridge does not read, export, print, or copy browser cookies or session tokens.

## Browser model selection

After the dedicated browser window opens, manually select the model and reasoning effort you want to use in the web UI.

For example, in ChatGPT or Claude Web:

1. Open the dedicated browser window started by the bridge.
2. Select the desired model.
3. Select the desired reasoning effort, thinking mode, or equivalent option if the service exposes one.
4. Keep that browser profile for future bridge runs.

The bridge does not currently change the model or reasoning effort from the REST request. Fields such as `model` or `reasoning.effort` are treated as client metadata only.

The selected web UI settings are reused by subsequent bridge requests because all requests use the same dedicated browser profile.

## Configuration

Defaults are defined in [src/config.js](./src/config.js) and can be overridden in `.env` or `.env.local` (see [`.env.example`](./.env.example)).

Common values:

```env
BROWSER_SERVICE=chatgpt
LOCAL_API_KEY=local-dev-token
BROWSER_CLOSE_TAB_AFTER_RESPONSE=true
BROWSER_MAX_CONCURRENCY=1
```

Use Claude instead:

```env
BROWSER_SERVICE=claude
```

Keep browser tabs open for debugging:

```env
BROWSER_CLOSE_TAB_AFTER_RESPONSE=false
```

This is a debug-only switch. It keeps completed disposable tabs visible, but it does not enable persistent browser-chat/session reuse.

Allow more parallel browser requests only when the selected web service is stable with concurrent tabs:

```env
BROWSER_MAX_CONCURRENCY=2
```

The default is `1`, which queues browser requests and is safer for browser LLM UIs that may throttle, rate-limit, or behave inconsistently under parallel generations.

## Codex configuration

From the bridge checkout, run this to start the dedicated Chrome profile, start the local server, and open Codex in this project:

```bash
npm run codex
```

The launcher uses the model, port, and local token from `.env` and passes the provider settings to that Codex process. It reuses a matching running bridge and stops the server it started when Codex exits. The dedicated Chrome profile remains available for manual sign-in and subsequent runs. Codex must be on `PATH`. On Windows, use a native `codex.exe` on `PATH`.

To open Codex in a different project, pass its working directory to Codex:

```bash
npm run codex -- -C /path/to/project
```

### Manual setup

A sample Codex provider config is available at:

```text
config/codex.config.example.toml
```

Codex user-level configuration is stored at:

```text
~/.codex/config.toml
```

If you do not already have a Codex config file, copy the sample.

PowerShell:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.codex" | Out-Null
Copy-Item .\config\codex.config.example.toml "$env:USERPROFILE\.codex\config.toml"
```

Bash:

```bash
mkdir -p ~/.codex
cp config/codex.config.example.toml ~/.codex/config.toml
```

If you already have `~/.codex/config.toml`, do **not** overwrite it. Merge the provider/model sections from `config/codex.config.example.toml` into your existing file.

The sample uses:

```toml
env_key = "LOCAL_API_KEY"
```

So start Codex with the same token configured in `.env`.

PowerShell:

```powershell
$env:LOCAL_API_KEY = "local-dev-token"
codex
```

Bash:

```bash
export LOCAL_API_KEY="local-dev-token"
codex
```

You can also use a project-scoped Codex config at:

```text
.codex/config.toml
```

## Pi configuration

A sample Pi model config is available at:

```text
config/pi.models.example.json
```

Pi model configuration is stored at:

```text
~/.pi/agent/models.json
```

If you do not already have a Pi models file, copy the sample.

PowerShell:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.pi\agent" | Out-Null
Copy-Item .\config\pi.models.example.json "$env:USERPROFILE\.pi\agent\models.json"
```

Bash:

```bash
mkdir -p ~/.pi/agent
cp config/pi.models.example.json ~/.pi/agent/models.json
```

If you already have `~/.pi/agent/models.json`, do **not** overwrite it. Merge the `browser-llm-bridge` provider from the sample into your existing `providers` object.

Start Pi with the same token configured in `.env`.

PowerShell:

```powershell
$env:LOCAL_API_KEY = "local-dev-token"
pi
```

Bash:

```bash
export LOCAL_API_KEY="local-dev-token"
pi
```

## API endpoints

Implemented endpoints include:

```text
GET  /healthz
GET  /v1/models
POST /v1/chat/completions
POST /v1/responses
POST /v1/responses/compact
GET  /api/tags
GET  /admin/metrics
POST /admin/reset-browser-session
```

Both `/v1/chat/completions` and `/v1/responses` support non-streaming and fake SSE streaming responses.

The bridge emits SSE after the browser response is complete. For `/v1/responses`, the `response.created` and `response.completed` events carry a nested `response` object, and output events include each item’s zero-based index.

Browser prompts use compact JSON. Active system and developer instructions remain intact while exact duplicate instructions across turns are deduplicated, superseded/oversized historical tool outputs are compacted cleanly, and current tool schemas and recent tool results are sent in full. Transient browser UI failures (silent non-responses within `BROWSER_NO_RESPONSE_TIMEOUT_MS`, empty containers within `BROWSER_EMPTY_RESPONSE_TIMEOUT_MS`, stalled streams within `BROWSER_STREAM_STALL_MS`, network drops, and retryable error alerts) recover in-page or via one fresh disposable tab, while CAPTCHA/human-verification (`503`), rate-limit (`429`), and login-required (`502`) blocks fail closed without bypassing or retrying. When the browser reply still does not stabilize before `BROWSER_MAX_RESPONSE_WAIT_MS` across its retry budget, the bridge returns HTTP 504.

On ChatGPT Web, prompts longer than `BROWSER_PROMPT_ATTACHMENT_THRESHOLD` characters (default `12000`) are sent as an in-memory `.txt` attachment. The configured ChatGPT profile must have file uploads available. If the upload cannot be sent, the bridge returns an error so Codex can retry after the profile or service issue is resolved. Claude Web currently uses inline prompts.

For research workflows, use a search tool supplied as a function by your harness if one is configured. The bridge does not implement Codex’s hosted web search or forward image inputs as browser attachments.

## Runtime model

Every REST request uses a fresh disposable browser chat.

This avoids cross-agent contamination and makes parallel requests safer. Actual browser-level parallelism is controlled by `BROWSER_MAX_CONCURRENCY`:

```text
BROWSER_MAX_CONCURRENCY=1
Agent A request -> browser tab A -> response A -> close tab A
Agent B request -> queued -> browser tab B -> response B -> close tab B

BROWSER_MAX_CONCURRENCY=2
Agent A request -> browser tab A -> response A -> close tab A
Agent B request -> browser tab B -> response B -> close tab B
```

For `/v1/responses`, `previous_response_id` is handled through the local response store, not through persistent browser chat state. Stored continuation records intentionally keep only minimal tool metadata such as tool names, not full historical tool schemas. The current request remains the authority for available tools and schemas.

## Development

Run all checks:

```bash
npm run check
```

Run only ESLint:

```bash
npm run lint
```

Start only Chrome:

```bash
npm run start:chrome
```

Start only the server:

```bash
npm run start:server
```

Run the smoke test:

```bash
npm run smoke
```

For detailed architecture, constraints, and coding-agent instructions, see [`AGENTS.md`](./AGENTS.md).

## Security notes

This project is intended for local personal use.

* Keep Chrome debugging bound to `127.0.0.1`.
* Do not expose the bridge or browser debug port to the network.
* Do not log full prompts, cookies, local storage, authorization headers, or session data.
* Do not use this as a shared hosted service.

## License

MIT. See [`LICENSE`](./LICENSE).

## Local PostgreSQL sessions

The default file-backed mode needs no database. To enable durable sessions, set `BRIDGE_POSTGRES_PASSWORD` and `BRIDGE_DATABASE_URL` in the ignored `.env.local` using [.env.example](.env.example). Use a URL-encoded password in the connection URL. Keep the bridge on loopback and set `LOCAL_API_KEY` for local authentication.

```bash
npm install
docker compose --env-file .env.local up -d --wait
npm run db:migrate
npm run codex
```

If an older server is already running, stop it before launching with the new state configuration. File records remain available in file mode. PostgreSQL mode starts a separate history.

The bridge returns `X-Bridge-Session-Id` in PostgreSQL mode. Clients may send it on later requests, use `previous_response_id` for Responses continuation, or supply matching Codex thread metadata. Explicit clients can namespace sessions with `X-Bridge-Project` and `X-Bridge-Agent`. Send the same scope headers on continuations and session administration. See the [architecture and audit](docs/stateful-architecture.md) for the administrative endpoints, retry behavior, context optimization, repository indexing, dynamic skills, and test commands.

### Context optimization, skills, and telemetry

* **Adaptive context engine:** Deduplicates repeated system/developer instructions across turns, supersedes repeated identical tool calls, replaces oversized older tool outputs with digests (persisting original blobs in PostgreSQL `bridge_blobs` when PostgreSQL is enabled), compacts middle turns when exceeding `Math.min(BRIDGE_CONTEXT_SOFT_BUDGET_TOKENS, pctLimit)` (set `BRIDGE_CONTEXT_SOFT_BUDGET_TOKENS=0` to disable the fixed cap), and preserves original objectives and 100% of pending tool calls.
* **Tool & envelope reliability:** Uses cached Ajv validators and runs semantic schema/tool-name/call-ID validation inside the browser repair loop before failing closed.
* **Dynamic skills & stale-aware project memory:** Selects relevant concise skills automatically (`BRIDGE_AUTO_SKILLS=true`) within a bounded character budget, extracts error/solution signals across turns (`BRIDGE_AUTO_MEMORY=true`), indexes project files via `/admin/state/projects/index`, and invalidates stale memories on file modification.
* **Session lifecycle & monitoring:** Supports `/new`, `/clear`, `/compact` standalone commands or `X-Bridge-Command`, session listing/branching/resuming under `/admin/state/sessions`, and gateway latency/savings/RAM telemetry via `GET /admin/metrics` and `GET /admin/state/metrics`.
