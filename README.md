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

* Node.js 22+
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

Default configuration is in `.env`.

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
POST /admin/reset-browser-session
```

Both `/v1/chat/completions` and `/v1/responses` support non-streaming and fake SSE streaming responses.

Streaming is simulated after the browser response is complete. Browser web UIs do not provide real API token streaming.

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
