# AGENTS.md

## Project purpose

This project, `browser-llm-bridge`, is a local Node.js proxy that exposes an OpenAI-compatible REST interface for coding-agent harnesses such as Codex or Pi, while using a local browser-hosted LLM web session as the reasoning backend. Login is optional and handled manually in the dedicated browser profile when a service requires it.

The currently implemented browser services are ChatGPT Web and Claude Web. The project must stay shaped so future browser service adapters, such as DeepSeek Web, can be added without changing the OpenAI-compatible REST surface.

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
   Keep the REST server generic. Service-specific behavior belongs in browser service adapters. ChatGPT and Claude are currently implemented adapters, and code should not prevent adding future adapters such as DeepSeek Web.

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

9. Per-request browser chats only.
   Every REST request must use a fresh disposable browser chat. By default, the tab is closed after the response is parsed; `BROWSER_CLOSE_TAB_AFTER_RESPONSE=false` may keep completed disposable tabs open only for debugging and must not enable persistent browser-chat/session reuse. Do not add global single-chat mode, keyed per-session browser routing, browser-session headers, or hash-based browser-context caching. The harness and, for Responses continuations, the local response store are the only state sources. Browser request parallelism must remain bounded by `BROWSER_MAX_CONCURRENCY`.

10. Keep Responses robust without browser state.
   `/v1/responses` must support `previous_response_id` by loading prior local response records from the response store and serializing that chain into the next per-request browser prompt. The stored chain must not persist or replay full historical tool schemas; the current request is the only authority for available tools and schemas. `/v1/chat/completions` may remain stateless because clients normally send the full `messages[]` history.

## Important files

```text
src/server.js                 HTTP routes and OpenAI-compatible endpoints
src/prompt-builder.js         Serializes incoming requests into browser-service prompts
src/tools.js                  Normalizes and validates request-local tool definitions
src/envelope.js               Parses browser JSON envelopes and maps them to API responses
src/streaming.js              Fake SSE streaming for Chat Completions and Responses clients such as Pi
src/response-store.js         Persists `/v1/responses` records so `previous_response_id` can be reconstructed
src/services/chatgpt.js       ChatGPT-specific service adapter selectors and metadata
src/services/claude.js        Claude-specific service adapter selectors and metadata
src/browser-ui-service.js        Shared browser UI driver for service adapters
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
10. For `/v1/chat/completions`, the client-provided `messages[]` must contain the full relevant state. For `/v1/responses`, the proxy resolves `previous_response_id` from the local response store and serializes the reconstructed chain into a fresh disposable browser chat.
11. The browser service produces the final answer or another tool call.
```

## Browser service adapter expectations

Currently implemented:

```text
BROWSER_SERVICE=chatgpt
BROWSER_SERVICE=claude
```

When adding another service:

1. Create one new adapter file under `src/services/`, for example `src/services/deepseek.js`.
2. Export `service`, `health()`, `resetSession()`, and `sendPrompt()`.
3. Do not edit a central catalog; `src/services/index.js` auto-discovers adapter files. Keep shared adapter utilities outside `src/services/`.
4. Keep REST routes, prompt envelope rules, and tool normalization generic.
5. Keep service-specific UI selectors, prompt/login detection, URL assumptions, and DOM behavior out of `src/server.js`.

Do not use service-specific variable names for generic features. Prefer `BROWSER_SERVICE` and “browser service” over ChatGPT-specific terms in shared modules. Do not add generic service URL/auth env variables; each service adapter owns its default page URL and login remains optional.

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
- Keep request logging minimal by default. Do not add detailed browser-routing diagnostics because browser chats are disposable and request logging should remain simple.
- Do not log browser cookies, authorization headers, local storage, or session data.
- Keep the dedicated Chrome profile outside the project tree by default.
- Do not add remote network exposure for the Chrome debug port.
- Do not implement account-sharing, scraping-at-scale, CAPTCHA bypass, rate-limit bypass, or unattended multi-user service behavior.
- Prefer explicit local-only configuration defaults.


Obsolete files from older designs must not be kept. In particular, `src/session-router.js` is no longer part of the architecture because browser chats are disposable per request. If it appears in a working tree, delete it rather than refactoring it.

## Development commands

```bash
npm install
npm run check
npm run lint
npm run start
```

`npm run check` runs configuration validation, syntax checks, module import checks, and ESLint; `npm run lint` runs the complexity-oriented ESLint rules directly. `npm run start` must run `start:chrome` and then `start:server`. The Chrome launcher must remain a cross-platform Node script; do not add OS-specific shell helpers unless they are strictly optional documentation examples. When changing protocol mapping, also run or add smoke tests for:

- dynamic tool serialization;
- dynamic harness system/developer instruction injection;
- no-tools request serialization;
- malformed JSON-envelope repair;
- unknown tool-call rejection;
- `/v1/responses` mapping;
- `/v1/chat/completions` mapping;
- `/v1/chat/completions` and `/v1/responses` fake SSE mapping for `stream=true`;
- tool-result follow-up request handling;
- `/v1/responses` continuation via `previous_response_id` using the local response store;
- disposable per-request browser chat behavior;
- service registry/config selection.

## Coding style

- Use plain JavaScript modules consistent with the existing source files.
- Keep request translation code deterministic and easy to inspect.
- Fail closed when envelope parsing or tool validation is ambiguous.
- Prefer small focused helpers over large route handlers.
- Update `README.md` and `openapi.yaml` when public behavior changes.
