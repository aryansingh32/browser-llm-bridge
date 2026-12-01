# Browser LLM Bridge — Engineering Upgrade & Evaluation Report

> Evaluation date: 2026-12-01  
> Scope: `/home/unknown/Desktop/browser-llm-bridge`  
> Baseline compared against: committed snapshot `e12ee31` and Native Codex CLI (`codex exec`)

---

## 1. Executive Summary

`browser-llm-bridge` was upgraded from a stateless single-request browser proxy (`e12ee31`) and partial stateful prototype into a structured, PostgreSQL-capable coding-agent gateway with adaptive context optimization, content-addressed archival (`bridge_blobs`), session branching/resume/compaction lifecycle (`/new`, `/clear`, `/compact`, `/resume`), stale-aware repository indexing and project memory, dynamic task-scoped skills, tool schema/continuation validation, real-time telemetry (`/admin/metrics`, `/admin/state/metrics`), and browser fault detection & recovery.

### Can the upgraded bridge complete a real coding task as fast and accurately as Native Codex?

| Mode | End-to-End Task Result | Wall / Gateway Latency | Accuracy & Reliability Assessment |
| --- | --- | --- | --- |
| **Native Codex CLI** (`c471147f`) | **Completed (`exit 0`)** | **71.05 s total** (`65,435` input tokens, `49,792` cached, `1,135` output tokens) | **4/4 tests pass** (independent `npm test` `exit 0`). Baseline benchmark reference. |
| **Baseline Bridge `e12ee31` + Codex** (`baac4fdd`) | **Failed Turn 1 (`exit 1`)** | Gateway `105.2 ms` (`browser-llm-bridge`) / `68.0 ms` (`gpt-6.2-sol`) | Incompatible with Codex `0.172.0` SSE envelope and `additional_tools` / `custom` `exec` tools (`502` / SSE parse failure). |
| **Upgraded Bridge (PG + Controlled Mock Backend) + Codex** (`77e2c4ef`) | **Completed (`exit 0`, 5 turns)** | **33.38 s total**; gateway **`p50 = 59 ms`** (Turns 2–5: `53–63 ms`) | **4/4 tests pass**, `0` HTTP 502s, `1` auto-compaction, `2` skills + indexed files + memories injected, `170.43 MB` RSS. Gateway/protocol overhead is **not** the bottleneck. |
| **Upgraded Bridge + Live ChatGPT Web CDP + Codex** (`task-637`..`task-858`) | **Partial multi-turn progression; did not finish E2E** | `37.3–98.2 s` Turn 1; `90.1 s` Turn 2 (`task-637`); `82.8–210.7 s` on failed turns | Capable of real Codex `exec_command` inspection and multi-file patch authoring (`task-637`), and automatic fresh-tab recovery (`task-721`), but slower and less reliable than Native Codex due to per-request fresh browser tabs (`AGENTS.md` Rule 9), 55–66 KB file uploads, lack of KV-cache reuse, and non-deterministic ChatGPT Web UI/DIL stalls & Markdown escaping. |

**Bottom line:** At the **gateway, context, database, and protocol layer**, the upgraded bridge exceeds performance targets (`< 200 ms` p95 per-turn overhead, `81.05%` 30-turn chain context reduction, `< 190 MB` RSS, `25/25` unit + PostgreSQL integration tests passing) and fixes the protocol failures that broke `e12ee31` under Codex CLI. At the **live browser UI layer**, ChatGPT Web via Chrome DevTools Protocol still cannot match Native Codex in end-to-end wall time or completion reliability.

---

## 2. Architecture & Implemented Upgrades

All changes preserve the non-negotiable constraints in [`AGENTS.md`](../AGENTS.md): browser-only reasoning backend (Rule 1), adapter discovery under `src/services/` (Rule 2), dynamic request-local tools (Rule 3), minimal [`system/browser-protocol.md`](../system/browser-protocol.md) (Rule 4), dedicated local Chrome profile (Rule 5), zero cookie/token inspection (Rule 6), `127.0.0.1` local binding (Rule 7), harness execution ownership (Rule 8), per-request disposable browser chats (Rule 9), and schema-free local `previous_response_id` continuation (Rule 10).

### Summary of Implemented Capabilities

| Area | Implemented Behavior | Key Modules |
| --- | --- | --- |
| **Session Continuity & Lifecycle** | Scoped PostgreSQL sessions (`X-Bridge-Project`, `X-Bridge-Agent`, `X-Bridge-Session-Id`, Codex `thread_id`), crash recovery (`/admin/state/sessions/:id/resume`), session branching (`:id/branch`), Turn-1 `Idempotency-Key` replay & `409` conflict guards, `/new`, `/clear`, `/compact` commands, retention purge, file-mode continuation depth up to `BRIDGE_MAX_CHAIN_DEPTH` (`250`) stopping at compaction anchors. | [`src/session-manager.js`](../src/session-manager.js), [`src/session-lifecycle.js`](../src/session-lifecycle.js), [`src/state-routes.js`](../src/state-routes.js), [`src/response-store.js`](../src/response-store.js), [`migrations/004_context_and_sessions.sql`](../migrations/004_context_and_sessions.sql), [`migrations/005_scope_skills.sql`](../migrations/005_scope_skills.sql) |
| **Adaptive Context Engine & Archival** | Deduplicates repeated `system`/`developer` instructions, strips non-conversation `additional_tools` bloat, supersedes repeated identical tool calls, archives older oversized tool outputs into `bridge_blobs` (`/admin/state/blobs/:prefix` in PG mode; inline digests in file mode), compacts middle turns past `effectiveCompactionThreshold()`, preserves real objectives past `<environment_context>` wrappers and 100% of pending tool calls, and redacts sensitive fields (`Bearer`, `sk-`, `gh*`, `AKIA`, `xox*`, JWT, DB passwords, PEM blocks). | [`src/context-optimizer.js`](../src/context-optimizer.js), [`src/context-archive.js`](../src/context-archive.js), [`src/context-engine.js`](../src/context-engine.js), [`src/checkpoints.js`](../src/checkpoints.js), [`src/prompt-builder.js`](../src/prompt-builder.js) |
| **Dynamic Skills & Stale-Aware Repo Memory** | 14 built-in skills + scope-isolated custom skills (`bridge_skills`) auto-selected within a `750`-char budget (`BRIDGE_AUTO_SKILLS=true`); workspace indexing (`POST /admin/state/projects/index`), automatic error/solution extraction (`BRIDGE_AUTO_MEMORY=true`), and automatic stale invalidation when indexed files change. | [`src/skills-engine.js`](../src/skills-engine.js), [`src/repo-index.js`](../src/repo-index.js), [`src/memory-store.js`](../src/memory-store.js), [`src/project-context.js`](../src/project-context.js), [`src/project-routes.js`](../src/project-routes.js) |
| **Tool Validation, Wire Compatibility & Streaming** | Cached Ajv schema compilation (`MAX_CACHED_VALIDATORS=500`), upfront `400` validation before browser launch, support for OpenAI Chat Completions, Responses `function` tools, and Codex `additional_tools` / `namespace` / `custom` tools (`custom_tool_call` + `.delta`/`.done` SSE), balanced JSON extraction past prose/fenced decoys, Markdown escape normalization (`exec\_command`), stringified argument coercion, and in-tab JSON/semantic repair (`BRIDGE_MAX_REPAIR_ATTEMPTS=2`). | [`src/tools.js`](../src/tools.js), [`src/envelope.js`](../src/envelope.js), [`src/streaming.js`](../src/streaming.js) |
| **Browser UI Fault Detection & Recovery** | Fast detection and recovery for silent non-responses (`BROWSER_NO_RESPONSE_TIMEOUT_MS=90000`), empty response/`[data-dil-response]` containers (`BROWSER_EMPTY_RESPONSE_TIMEOUT_MS=75000`), stalled streams (`BROWSER_STREAM_STALL_MS=120000`, salvaging complete valid envelopes), UI error alerts (`Regenerate`/`Retry` in-page click once, else 1 fresh disposable tab), React SSR attachment hydration retry (`load` wait + 4s re-attach), renamed chip matching (`/browser-llm-bridge-prompt.*\.txt/i`), speaker-label filtering (`"ChatGPT said:"`), fatal CDP/crash listeners, and fail-closed handling for CAPTCHA (`503`), rate limit (`429`), and login (`502`). | [`src/browser-ui-service.js`](../src/browser-ui-service.js), [`src/browser-ui-recovery.js`](../src/browser-ui-recovery.js), [`src/browser-ui-wait.js`](../src/browser-ui-wait.js), [`src/services/chatgpt.js`](../src/services/chatgpt.js), [`src/chrome.js`](../src/chrome.js) |
| **Security & Telemetry** | Timing-safe local bearer comparison (`timingSafeEqual` in `src/middleware.js`), redacted session titles & checkpoint summaries, HTTP 500 internal detail masking, per-turn attempt telemetry + aggregate `/admin/metrics` & `/admin/state/metrics` (latency percentiles, context savings, DB pool, process RSS/CPU). | [`src/middleware.js`](../src/middleware.js), [`src/metrics.js`](../src/metrics.js), [`src/server.js`](../src/server.js) |

---

## 3. Architectural Boundaries & Remaining Limitations

### Intentional Design Boundaries (`AGENTS.md`)
1. **No persistent remote browser threads (Rule 9):** Every REST request opens a fresh disposable browser tab (`conversation_mode: "per_request"`). Multi-turn continuity lives in PostgreSQL / local response store and is serialized into each disposable prompt rather than reusing ChatGPT/Claude web threads across requests.
2. **No official upstream APIs or token streaming (Rule 1 & Web UI limit):** SSE events for `/v1/responses`, `/v1/responses/compact`, and `/v1/chat/completions` remain post-response fake SSE emitted after envelope validation; model/reasoning effort continue to follow the attached Chrome profile's UI state, and `actual` provider token counts are unavailable (`estimated_tokens = UTF8_bytes / 4`).
3. **Rule 4 / Rule 8 opt-out note:** `BRIDGE_AUTO_SKILLS` and `BRIDGE_AUTO_MEMORY` default to `true`, injecting up to 750 chars of concise skills and learned non-stale project memories into prompts automatically. Set `BRIDGE_AUTO_SKILLS=false` and `BRIDGE_AUTO_MEMORY=false` for strict request-only prompt inputs.
4. **File-mode vs PostgreSQL archival:** `context-optimizer.js` deduplicates and digests oversized older outputs in both file and PostgreSQL modes, but `bridge_blobs` persistence/recovery via `/admin/state/blobs/:prefix` and workspace file indexing require PostgreSQL (`BRIDGE_DATABASE_URL`).

### Observed Live ChatGPT Web Limitations
- **Per-turn latency (37–153+ s vs 71 s total for Native Codex):** Navigating to `chatgpt.com`, hydrating React, uploading 55–66 KB `.txt` prompt attachments, waiting on ChatGPT Thinking mode, and occasional repair/retry turns make live ChatGPT Web inherently slower than direct cached API inference.
- **ChatGPT UI & output variability:** Across live runs after resilience fixes, ChatGPT Web successfully inspected files and drafted patches (`task-637`), and automatically recovered from a stalled first attempt via fresh tab (`task-721`), yet live multi-turn completion still failed on empty DIL/assistant containers (`task-721` Turn 2, `task-858` Turn 1 returning HTTP `502 browser_empty_response` cleanly rather than hanging 600 s) and intermittent un-fenced Markdown mangling (`exec\_command`, HTML-encoded `&amp;&amp;`, non-array `tool_calls` in `task-818`).

---

## 4. Before-and-After Performance & Benchmark Comparison

### 4.1 Post-Final-Edit Suite & Benchmarks (Verified After Last `.js` Edit)

All verification commands below executed cleanly after the final code changes (`77e2c4ef` and `task-858`):

| Check / Benchmark | Scope | Result | Key Measured Metrics |
| --- | --- | --- | --- |
| `npm run check` | Config, 43 JS syntax files, 34 modules, `eslint .` | **PASS (`0` errors, `0` warnings)** | `chromeCdpAvailable: true` |
| `npm test` (with `bridge-test-pg`) | `browser-resilience.test.js`, `continuation.test.js`, `core.test.js`, `long-session.test.js`, `state.test.js` | **25/25 PASS, `0` fail, `0` skipped** | Total `node --test` duration `8,494.0 ms` (`8,863 ms` wall, clean exit) |
| Real Chrome CDP DOM fault suite (`test_real_cdp_faults.mjs`) | 6 real Chromium CDP fault scenarios on `127.0.0.1:9222` (`no_response`, `empty_dil`, `alert_regenerate`, `stalled_stream`, `slow_upload`, `repair_prose_then_tool`) | **6/6 PASS (`ok: true`)** | `visitCount: 18`, `leakedTabs: 0`, repair latency `328 ms`, in-page Regenerate `ui_error_recoveries: 1` |
| `npm run benchmark` (File mode, 20 x 3-turn tasks) | Baseline mock gateway overhead (`TEST_BRIDGE_DATABASE_URL=''`) | **PASS (20/20)** | **3-turn task:** `p50 = 13.9 ms`, `p95 = 20.2 ms`, mean prompt `3,962 chars` |
| `npm run benchmark` (PG mode, 20 x 3-turn tasks) | PostgreSQL stateful 3-turn task (`bridge-test-pg`) | **PASS (20/20)** | **3-turn task:** `p50 = 54.8 ms`, `p95 = 86.7 ms`, mean prompt `3,962 chars` |
| `npm run benchmark:long` (File, 30 turns) | `chain` (`previous_response_id`) vs `full_history` | **PASS (30/30 each)** | `chain`: `p50 = 10.8 ms`, `p95 = 21.1 ms`, `2,243,514 -> 424,933 chars` (**`81.06%` saved**), `0` lost objectives, `181.1 MB` RSS.<br>`full_history`: `p50 = 6.3 ms`, `p95 = 12.1 ms`, `986,595 -> 401,976 chars` (**`59.26%` saved**), `0` lost objectives, `186.1 MB` RSS. |
| `npm run benchmark:long` (PG, 30 turns) | `chain` (`previous_response_id`) vs `full_history` | **PASS (30/30 each)** | `chain`: `p50 = 23 ms`, `p95 = 45.2 ms`, `2,243,514 -> 425,056 chars` (**`81.05%` saved**), `0` lost objectives, `164.3 MB` RSS.<br>`full_history`: `p50 = 22.9 ms`, `p95 = 30.9 ms`, `986,595 -> 402,084 chars` (**`59.25%` saved**), `0` lost objectives, `169.9 MB` RSS. |

### 4.2 Baseline `e12ee31` vs Upgraded Bridge Comparison

| Metric | Committed Baseline `e12ee31` | Upgraded Bridge (File) | Upgraded Bridge (PostgreSQL) | Delta (PG vs `e12ee31`) |
| --- | --- | --- | --- | --- |
| **3-turn mean prompt size** (`benchmark`) | `4,478 chars` | `3,962 chars` | `3,962 chars` | **`-11.5%` prompt size** |
| **3-turn aggregate gateway latency** (`benchmark`, 3 turns/task) | `p50 11.4 ms` / `p95 23 ms` | `p50 13.9 ms` / `p95 20.2 ms` | `p50 54.8 ms` / `p95 86.7 ms` | Added durable PG persistence within `< 90 ms` |
| **30-turn `chain` transmitted chars** | `2,118,347 chars` (Turn 30: `137,783`) | `424,933 chars` | `425,056 chars` | **`-79.9%` transmitted vs `e12ee31`** (`81.05%` vs uncompacted) |
| **30-turn `chain` per-turn p50 / p95** | `9.0 ms` / `24.3 ms` | `10.8 ms` / `21.1 ms` | `23.0 ms` / `45.2 ms` | Still **4.4x under `200 ms` p95 target** |
| **30-turn `full_history` transmitted chars** | `1,123,365 chars` (Turn 30: `67,793`) | `401,976 chars` | `402,084 chars` | **`-64.2%` transmitted vs `e12ee31`** (`59.25%` vs uncompacted) |
| **Process RSS on 30-turn load** | `169.0–169.9 MB` | `181.1–186.1 MB` | `164.3–169.9 MB` | **Under half of `350 MB` limit** |
| **Controlled 5-turn `codex exec` (`browser-llm-bridge`)** | **FAIL Turn 1 (`exit 1`, SSE mismatch)** | — | **PASS (`exit 0`, 5 turns, `33.38 s`, 4/4 fixture tests pass)** | **Unblocked E2E Codex execution** (`p50 gateway 59 ms`) |
| **Controlled `codex exec` (`gpt-6.2-sol`, `--enable apps`)** | **FAIL Turn 1 (`exit 1`, `502` unsupported custom `exec`)** | — | **PASS (`exit 0`, `custom_tool_call` SSE, `0` 502s)** | **Full Codex custom/namespace tool parity** |

*(Note: Controlled 5-turn `codex exec`, `--enable apps` wire checks, and the 11/11 adversarial suite in `77e2c4ef` ran immediately prior to the final 1-line `# fail 0` regex refinement in `src/context-archive.js` and `\_` Markdown-escape fallback in `src/envelope.js`.)*

### 4.3 Engineering Targets vs Verified Results

| Engineering Target | Status | Measured Evidence |
| --- | --- | --- |
| Local gateway latency `< 200 ms` p95 | **Achieved** (in per-turn & PG 3-turn runs) | File 3-turn `p95=20.2ms`; PG 3-turn `p95=86.7ms`; PG 30-turn per-turn `p95=45.2ms` (`chain`) / `30.9ms` (`full_history`); Controlled 5-turn `codex exec` Turns 2–5 = `53–63 ms` (Turn 1 cold warmup `955 ms`). |
| Repeated context reduction `60–90%` & overall `30–70%` | **Achieved** | `81.05%`–`81.06%` (`chain`) and `59.25%`–`59.26%` (`full_history`) across 30-turn benchmarks; `-79.9%` / `-64.2%` vs baseline `e12ee31`. |
| Gateway RAM `< 350 MB` | **Achieved** | `120.04–186.1 MB` RSS across PG benchmarks, 5-turn `codex exec` (`170.43 MB`), and live evaluations (`120.04–168.59 MB`). |
| Session isolation & critical context preservation `100%` | **Achieved (in tests)** | `25/25` unit + PG tests (`0` skipped), `11/11` adversarial tests, `0` lost objectives across `60` benchmark turns (`chain` + `full_history`). |
| End-to-end coding latency vs Native Codex | **Gateway fast; live ChatGPT Web slower & flaky** | Native Codex `71.05 s` (`4/4` pass). Controlled PG Bridge `33.38 s` (`4/4` pass). Live ChatGPT Web `37.3–210.7 s`/turn (`task-637` Turn 1+2 ok, Turn 3 failed; `task-858` Turn 1 `502 browser_empty_response`). |
| Real response streaming / Persistent remote browser conversations | **Out of scope under `AGENTS.md`** | Restricted by `AGENTS.md` Rules 1 & 9 (browser web UIs only, disposable per-request chats, post-completion fake SSE). |
