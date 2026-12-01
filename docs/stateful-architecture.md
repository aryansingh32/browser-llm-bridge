# Stateful bridge architecture and audit

Codex owns repository access, commands, test execution, approvals, and its canonical conversation. The bridge adds a local journal while each inference still uses a fresh provider tab. ChatGPT and Claude remain browser adapters. The launcher passes a local Responses provider to Codex and checks that the running server uses the requested storage mode.

## Audit and implementation

| Finding in the existing code | Implemented change |
| --- | --- |
| [JSON continuation store](../src/response-store.js) wrote directly into the final path and silently cut a chain at 50 records. | Atomic private file writes and an explicit replay-limit error. PostgreSQL mode reads the requested lineage with one bounded recursive query and enforces scoped parent references. |
| [Routes](../src/server.js) treated compact as regular inference and duplicated dispatch logic. | Shared dispatch and a standalone `response.compaction` response. A lossless checkpoint retains exact input items and pending call IDs, while larger chains automatically apply structured compaction. |
| [Prompt builder](../src/prompt-builder.js) serialized current context and persisted history without a budget or duplicate inventory. | Content hashes identify and deduplicate repeated instructions, supersede repeated tool calls, archive large historical tool outputs into `bridge_blobs`, and preserve original objectives and pending tool calls. |
| [Tool validator](../src/tools.js) checked allowed names alone, and [envelope parsing](../src/envelope.js) handled only the bridge’s function envelope. | Validate current function schemas, choice, unique call IDs and parallel permission. Check tool-result IDs against pending calls for linked continuations. The browser still returns bridge JSON. |
| [Browser queue](../src/browser-ui-service.js) kept abandoned clients queued and could continue waiting on a closed page. | Disconnect cancellation removes queued work or closes the active disposable tab. Capture browser queue latency and repair counts. |
| [Streaming](../src/streaming.js) issued final-only SSE only after inference and could construct a different Chat Completion ID on replay. | Chat Completion SSE uses the persisted completion ID. SSE remains buffered until validated output is available. |
| [Local authentication](../src/middleware.js) was optional and 500 errors exposed raw exception text. | Local authentication defaults remain configurable. Internal errors return a generic response. No request headers are persisted. |
| The repository had configuration checks and a browser smoke test. | Added native Node tests, PostgreSQL integration tests and a controlled mock multi-turn benchmark. |

The implementation sequence was persistence and migrations, session routing and cancellation, then context handling and verification. [Migrations](../migrations) · [Session manager](../src/session-manager.js) · [Inference lifecycle](../src/inference.js)

## Identity, retention and recovery

PostgreSQL mode binds each record to one session and checks its project and agent scope before loading history. For Codex CLI 0.172.0, the observed HTTP requests contained `client_metadata.thread_id` and the same thread UUID in `x-client-request-id`. The bridge uses that pair and the installation ID to derive a local key. The launcher defaults the project scope to a SHA-256 hash of its target directory and the agent scope to `codex`. Set `BRIDGE_PROJECT_SCOPE` to choose a stable identity across directory changes. It never uses these values to route browser conversations. Clients without thread metadata can reuse the returned bridge session ID or link by an exact response ID. Clients sending complete Chat Completions history remain responsible for including that history.

Only one gateway process per database is supported for inference serialization. Session jobs serialize in process. Transactions are short and never span a browser request. PostgreSQL constraints protect parent ownership and idempotency-key uniqueness. Durable idempotency keys work within a known session. Changed payloads, redacted output, and replay of a response that issued tool calls return HTTP 409. Recover exact issued tool-call IDs by reading the recorded turn. The bridge cannot determine whether a client executed a tool before disconnecting.

Sessions expire after `BRIDGE_SESSION_RETENTION_DAYS` days of inactivity. Expiration blocks further use. Purge physically deletes expired sessions and their dependent rows. Mount the following routes under `/admin/state` and pass the same scope headers and local bearer token.

| Method and path | Purpose |
| --- | --- |
| GET `/sessions` | List sessions in the current scope |
| POST `/sessions` | Create a session |
| GET `/sessions/:id` | Inspect identity, versions, and recent turn metrics |
| POST `/sessions/:id/branch` | Branch a session from a turn into a new independent session |
| POST `/sessions/:id/resume` | Recover last confirmed state and pending tool calls |
| POST `/sessions/:id/clear` | Clear active conversation turns while optionally preserving project memories |
| GET `/sessions/:id/turns/:turnId` | Recover a recorded request and response |
| GET `/sessions/:id/attempts` | Inspect recent completed, replayed, failed, and canceled attempts |
| POST `/sessions/:id/reset` | Clear turns and artifacts while keeping the local session ID |
| DELETE `/sessions/:id` | Delete a session and its records |
| POST `/sessions/purge-expired` | Delete expired sessions |
| GET `/sessions/:id/artifacts` | Inspect checkpoints, memories and snapshots |
| PUT `/sessions/:id/artifacts/:kind/:key` | Set a memory or snapshot with `content` and a SHA-256 `source_hash` |
| DELETE `/sessions/:id/artifacts/:kind/:key` | Remove an artifact |
| GET `/blobs/:prefix` | Recover a content-addressed archived blob by hash prefix |
| POST `/projects/index` | Incrementally index a local workspace directory |
| GET `/projects/files` | List indexed repository files |
| GET `/projects/memories`, PUT `/projects/memories/:kind/:key` | Inspect or store project-scoped memories |
| GET `/skills`, PUT `/skills/:id` | Inspect built-in skills or upsert scope-isolated custom skills |
| GET `/metrics` | Inspect gateway latency, context reduction, DB, and RAM metrics |

In the Codex CLI probe, `/compact` sent a normal Responses request and `/new` produced a new thread on the next request. The standalone compact route was exercised separately. A bridge reset does not clear history Codex already holds. Start a new Codex thread when a fresh client context is required. This is a single-user local gateway. Scope headers are namespaces inside the local trust boundary. They are not tenant credentials.

## Context and checkpoints

Immutable turn payloads preserve history for continuation. The store records tool names and hashes of current tool schemas, not historical executable schemas. Project artifacts and optional repository indexes are separate. Explicit clients can send `bridge_context.skills` with selected names and `bridge_context.sources` with memory keys and current source hashes (a mismatched source hash excludes the memory). When `BRIDGE_AUTO_SKILLS=true` and `BRIDGE_AUTO_MEMORY=true`, the gateway also selects concise task skills and retrieves non-stale project memories/files scoped by `(X-Bridge-Project, X-Bridge-Agent)`, invalidating stale entries on file edits or explicit `/admin/state/projects/index` runs.

Attempt metrics include session and browser queue time, provider time, envelope validation and repair, database read and write time, and elapsed time through the result before writing the attempt record. Failures that occur before a session resolves or while PostgreSQL is unavailable may have no durable metrics.

The budget uses UTF-8 bytes divided by four and is an estimate. It does not claim provider token usage. Context optimization deduplicates exact duplicate instructions, supersedes earlier identical tool outputs, archives oversized older tool outputs into digests (`bridge_blobs` when PostgreSQL is enabled), and compacts middle turns when exceeding the effective budget threshold (`Math.min(soft, pctLimit)` whenever both `BRIDGE_CONTEXT_SOFT_BUDGET_TOKENS` and `BRIDGE_CONTEXT_MAX_EST_TOKENS` with `BRIDGE_CONTEXT_COMPACT_THRESHOLD_PCT` are non-zero; set `BRIDGE_CONTEXT_SOFT_BUDGET_TOKENS=0` to disable the soft cap). Lossless original turns remain persisted in PostgreSQL. `BRIDGE_DERIVE_CHECKPOINTS=true` additionally requests a structured, unverified summary and stores it as a separate artifact. Browser context stays disposable. There is no cross-request provider cache or persistent browser identity.

A stored field-name filter redacts known credential fields. Free-form prompts, code, and tool output can still contain secrets. Use a dedicated local database, keep secrets out of task inputs, and apply retention. Legacy JSON stores and database backups are outside the purge mechanism. Automatic file-store migration, background purge scheduling, and multi-user operation are outside the implemented scope.

## Verification commands

```bash
npm run check
npm test
TEST_BRIDGE_DATABASE_URL='postgresql://bridge:PASSWORD@127.0.0.1:55434/bridge' npm test
npm run benchmark
TEST_BRIDGE_DATABASE_URL='postgresql://bridge:PASSWORD@127.0.0.1:55434/bridge' npm run benchmark
```

Use a dedicated test database. The benchmark runs one identical three-turn mock coding task 20 times in each storage mode. It measures bridge overhead and prompt characters. Provider latency, coding quality and actual model token counts require live controlled evaluation.

Measured local run with two warmups per mode.

| Storage | Completed tasks | p50 | p95 | Mean prompt characters per request |
| --- | ---: | ---: | ---: | ---: |
| Committed baseline `e12ee31` | 20/20 | 10.6 ms | 28.2 ms | 4,478 |
| Upgraded file fallback | 20/20 | 43.8 ms | 66.8 ms | 3,831 |
| PostgreSQL | 20/20 | 105.5 ms | 140.1 ms | 3,831 |

The baseline was a separate snapshot of the last committed bridge. It predates local uncommitted changes that existed before this upgrade. Use `BENCH_BRIDGE_ROOT` to run the same harness against a baseline checkout. A single live PostgreSQL-backed Codex text smoke completed against ChatGPT Web in about 41 seconds. Live multi-turn coding quality and provider latency distributions were not measured.

[Codex request metadata source](https://github.com/openai/codex/blob/main/codex-rs/core/src/responses_metadata.rs) · [Responses compaction contract](https://developers.openai.com/api/reference/resources/responses/methods/compact)
