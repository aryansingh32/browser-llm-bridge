# AGENTS.md

## Project purpose

This project, `browser-llm-bridge`, is a local Node.js proxy that exposes an OpenAI-compatible REST interface for coding-agent harnesses such as Codex or Pi, while using a local browser-hosted LLM web session as the reasoning backend. The session may be logged in or anonymous depending on service support and `SERVICE_AUTH_MODE`.

The currently implemented browser service is ChatGPT Web. The project must stay shaped so future browser service adapters, such as DeepSeek Web, can be added without changing the OpenAI-compatible REST surface.

The proxy is a protocol bridge only:

```text
Codex / Pi REST request
  -> local proxy
  -> configured browser service through Chrome DevTools Protocol
  -> JSON envelope response
  -> local proxy
  -> OpenAI-compatible response back to Codex / Pi
```

The proxy must never execute coding tools itself. Tool execution remains the responsibility of Codex, Pi, or whichever local agent harness called the proxy.

## Non-negotiable architecture rules

1. Browser-only backend.
   Do not reintroduce official LLM API upstream modes, API keys, API base URLs, or API fallback logic.

2. Service-adapter architecture.
   Keep the REST server generic. Service-specific behavior belongs in browser service adapters. ChatGPT is currently the only implemented adapter, but code should not prevent adding future adapters such as DeepSeek Web.

3. Dynamic tools only.
   Do not hardcode Codex, Pi, shell, file, edit, patch, or workspace tools in the browser protocol prompt. The available tool definitions must come from the incoming OpenAI-compatible REST request, typically `body.tools`.

4. Minimal fixed browser protocol.
   The fixed prompt in `system/browser-protocol.md` should only describe the JSON-envelope protocol and browser-transport rules. Task behavior, agent instructions, tools, and tool results must be serialized from each request.

5. Dedicated Chrome profile only.
   Use a separate persistent Chrome profile for this proxy. Do not implement profile cloning, direct use of the normal Chrome profile, temporary profile modes, or profile-copy cleanup commands. The dedicated profile may be anonymous when the selected service supports anonymous use.

6. No cookie value handling.
   The proxy may attach to a locally running Chrome instance via a debug port, but code must not read, print, export, decode, copy, or forward cookie values or session tokens.

7. Local personal use only.
   Keep the Chrome debug endpoint bound to `127.0.0.1`. Do not add features that expose the browser session over the network.

8. Preserve harness ownership of state.
   Codex / Pi owns the canonical conversation state, tool definitions, tool-call IDs, and tool-result history. The browser conversation is only a reasoning surface used by the proxy.

9. No global single-chat mode.
   Browser conversation routing may use disposable `per_request` chats or keyed `per_session` chats. If `per_session` cannot derive a reliable session key, it must automatically fall back to `per_request`. Do not add a shared global browser chat mode for all agents.

## Important files

```text
src/server.js                 HTTP routes and OpenAI-compatible endpoints
src/prompt-builder.js         Serializes incoming requests into browser-service prompts
src/tools.js                  Normalizes and validates request-local tool definitions
src/envelope.js               Parses browser JSON envelopes and maps them to API responses
src/streaming.js              Fake SSE streaming for Chat Completions and Responses clients such as Pi
src/session-router.js         Derives reliable browser session keys and falls back to per-request mode
src/services/chatgpt.js       ChatGPT-specific service adapter and browser driver, including optional/required auth handling
src/chrome.js                 Connects to Chrome DevTools Protocol and optionally launches Chrome
src/chrome-profile.js         Resolves the dedicated Chrome profile path
src/chrome-paths.js           Detects Chrome/Chromium/Edge executable paths
src/config.js                 Environment configuration
src/services/index.js         Auto-discovers and selects browser service adapters
system/browser-protocol.md    Fixed browser protocol instructions
openapi.yaml                  Local REST interface description
config/codex.config.example.toml Example Codex provider configuration
config/pi.models.example.json Example Pi provider configuration for ~/.pi/agent/models.json
scripts/start-chrome-debug.js Cross-platform dedicated Chrome debug launcher
scripts/smoke-test.js         Cross-platform REST smoke test
```

## Request/tool flow

Expected loop:

```text
1. Codex / Pi sends `/v1/responses` or `/v1/chat/completions`.
2. The request includes instructions/messages/input and, when tools are available, `tools[]`.
3. The proxy serializes the fixed JSON protocol first, then request-local harness instructions, then request-local tools and conversation state into the browser-service prompt.
4. The browser service returns a JSON envelope containing either final text or tool calls.
5. The service adapter validates the envelope shape. If ChatGPT or another browser service returns malformed output, the adapter asks the service to repair it and fails closed if it still is not valid.
6. The proxy validates that each requested tool name exists in the current request's tool set.
7. The proxy returns OpenAI-compatible tool calls to Codex / Pi.
8. Codex / Pi executes the tools locally.
9. Codex / Pi sends a new REST request containing the tool result.
10. The proxy routes the updated state/tool result to a keyed browser-service session only when a reliable session key is present. Otherwise it uses a fresh disposable per-request chat.
11. The browser service produces the final answer or another tool call.
```

## Browser service adapter expectations

Currently implemented:

```text
BROWSER_SERVICE=chatgpt
```

When adding another service:

1. Create one new adapter file under `src/services/`, for example `src/services/deepseek.js`.
2. Export `service`, `health()`, `resetSession()`, and `sendPrompt()`.
3. Do not edit a central catalog; `src/services/index.js` auto-discovers adapter files.
4. Keep REST routes, prompt envelope rules, and tool normalization generic.
5. Keep service-specific UI selectors, optional/required auth detection, URL assumptions, and DOM behavior out of `src/server.js`.

Do not use service-specific variable names for generic features. Prefer `BROWSER_SERVICE`, `SERVICE_BASE_URL`, `SERVICE_AUTH_MODE`, and “browser service” over ChatGPT-specific terms in shared modules.

## Tool handling expectations

Support both common OpenAI-compatible shapes:

```json
{
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "read",
        "description": "Read a file",
        "parameters": { "type": "object" }
      }
    }
  ]
}
```

and Responses-style function tools if present:

```json
{
  "tools": [
    {
      "type": "function",
      "name": "read",
      "description": "Read a file",
      "parameters": { "type": "object" }
    }
  ]
}
```

Do not invent tools when `tools[]` is missing. In that case the prompt must state that no tools are available for the turn.

## Browser-web limitations

Browser LLM web apps are not official model APIs. They do not expose real API-level `system` messages, `tools`, `tool_choice`, model selection, reasoning-effort parameters, or streaming deltas. This project compensates by:

- serializing the request into text;
- requiring the browser service to answer with a strict JSON envelope and asking it to repair malformed output before failing closed;
- parsing that envelope back into OpenAI-compatible response objects;
- for `/v1/chat/completions` and `/v1/responses` with `stream=true`, emitting fake SSE chunks only after the browser response is complete.

Model and reasoning effort currently use whatever is selected in the attached browser tab. Do not pretend that `body.model` or `body.reasoning.effort` changes the browser UI unless explicit service-specific UI automation is implemented and tested.

## Safety and security constraints

- Do not log full prompts by default; they may contain source code, secrets, or tool outputs.
- Session-routing logs may include configured/effective mode, source, fallback reason, and short hashes of session identifiers. Never log the raw session key/header/body value.
- Do not log browser cookies, authorization headers, local storage, or session data.
- Keep the dedicated Chrome profile outside the project tree by default.
- Do not add remote network exposure for the Chrome debug port.
- Do not implement account-sharing, scraping-at-scale, CAPTCHA bypass, rate-limit bypass, or unattended multi-user service behavior.
- Prefer explicit local-only configuration defaults.

## Development commands

```bash
npm install
npm run check
npm run start
```

`npm run check` should at least run JavaScript syntax checks. `npm run start` must run `start:chrome` and then `start:server`. The Chrome launcher must remain a cross-platform Node script; do not add OS-specific shell helpers unless they are strictly optional documentation examples. When changing protocol mapping, also run or add smoke tests for:

- dynamic tool serialization;
- dynamic harness system/developer instruction injection;
- no-tools request serialization;
- malformed JSON-envelope repair;
- unknown tool-call rejection;
- `/v1/responses` mapping;
- `/v1/chat/completions` mapping;
- `/v1/chat/completions` and `/v1/responses` fake SSE mapping for `stream=true`;
- tool-result follow-up request handling;
- `per_session` routing with a reliable key and automatic fallback to `per_request` when no key is present;
- `LOG_SESSION_ROUTING` diagnostics for both fallback and successful per-session reuse paths;
- service registry/config selection.

## Coding style

- Use plain JavaScript modules consistent with the existing source files.
- Keep request translation code deterministic and easy to inspect.
- Fail closed when envelope parsing or tool validation is ambiguous.
- Prefer small focused helpers over large route handlers.
- Update `README.md` and `openapi.yaml` when public behavior changes.
