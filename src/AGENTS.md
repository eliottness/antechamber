# src - ADAPTER RUNTIME

## OVERVIEW
The only code compiled to `dist/` (`tsconfig.json` rootDir). It is flat by concern, and `commands/` is the only nested directory.
This file exists because `src` scores 14: 73 files and the repo's highest export density and import centrality. It is also a distinct runtime domain.

## REQUEST FLOW
```
cli.ts (parseArgs, lazy import per command; no command framework)
 -> commands/serve.ts (unsafe-bind/auth guard, signals)
 -> server.ts AdapterServer (composition root: Http, EventHub, CatalogCache, BranchWatcher, SessionManager)
    /api/event, /api/global/event -> v2 SSE (event-hub.ts; WebSocket at /api/global/event/ws)
    /api/* -> routes-v2.ts table        else -> routes-v1.ts compatibility table
              router.ts dispatch: first matching {method, pattern} wins; handlers get a RouteContext
              /api/session/:id/* resolves the session (404) before routes-v2-{messages,approvals,sessions,turns}
 -> sessions.ts SessionManager (facade) -> session-*.ts collaborators -> pi-rpc.ts PiRpcClient (JSONL stdio)
```

## WHERE TO LOOK
| Task | Location | Notes |
|------|----------|-------|
| New/changed v2 route | the `routes-v2-*.ts` table for its concern | `routes-v2.ts` only assembles; order in a table is precedence; v2 shapes/event translator live in `v2.ts` |
| New/changed v1 route | `routes-v1.ts` | retained compatibility probes only |
| Reading a request body | `request-body.ts` | typed readers; a wrong type is a 400 at the boundary, never an `as` cast |
| Errors to HTTP | `http.ts` `HttpError`, `withHttpPolicy` | throw `HttpError` or a mapped domain error; do not catch per handler |
| Shared route helpers | `route-services.ts` | model parsing, async prompt admission (204 contract) |
| Catalog/command caching, git branch, event fan-out | `catalog-cache.ts`, `branch-watcher.ts`, `event-hub.ts` | each owns its `dispose()` |
| Session facade, create/remove, interrupt | `sessions.ts` | public API used by routes and tests; keep it stable |
| Conversation-operation ordering | `conversation-queue.ts` | the one per-session barrier (see INVARIANTS) |
| Prompt delivery | `session-prompts.ts` | admission, instructions, context, dispatch |
| Compact, bash, history refresh | `session-rpc-operations.ts` | queued RPCs and the compaction retry |
| Fork/revert orchestration | `session-tree-operations.ts` | queued; navigation itself is `session-tree.ts` |
| Dormant sessions, lists, revival | `session-discovery.ts`, `session-revival.ts` | scan caches, adoption, saved-leaf restore |
| Session instructions sent to the model | `instructions.ts` | pure: what the branch holds, what to send next |
| `isRecord`, `errorMessage` | `guards.ts` | use these; do not redeclare local copies |
| Live pi events -> OpenCode parts | `pi-event-translation.ts`, `tool-map.ts` | `toolMappers` is per-tool |
| History rebuilt from JSONL | `session-history.ts` | restored messages, pending inputs |
| Fork/revert tree navigation | `session-tree.ts` | `SessionTreeError` -> HTTP 400 |
| Registry on disk | `session-store.ts` | directory map, messageID -> entry id, `connectorOwned` |
| Permissions / questions | `approvals.ts`, `question-forms.ts` | extension-UI sub-protocol |
| Subagent cards, child transcripts | `subagents.ts` | |
| Background monitors as child sessions | `monitor-sessions.ts` | fed by `extension_event` frames; hidden from v2 lists/events |
| OmO Work section data | `work-status.ts` | `/antechamber/work-status`, bearer token from the run record |
| Todos | `todo-bridge.ts` | todo tool calls -> OpenCode todo state |
| Slash commands, shell, compact | `session-commands.ts` | |
| Task-host teardown | `session-hosts.ts`, `pidfd.ts`, `proc-table-darwin.ts` | Linux pidfd; macOS `ps` + `lsof` |
| Auth, origin, CORS, error JSON | `http.ts` | |
| Env settings | `config.ts` | `envSetting(name)` |
| CLI setup/doctor | `commands/` | `context.ts` injects fs/env/exec for tests |

## INVARIANTS
- JSONL frames split on `\n` only. Never use `readline`, which also splits on U+2028/U+2029.
  The frame cap is `MAX_JSONL_FRAME_BYTES` (64 MiB) and the per-command timeout is `RPC_COMMAND_TIMEOUT_MS` (60 s).
  A user `bash` has no deadline until `PiRpcClient.abortBash()`; then it gets the ordinary 60 s.
- Prompt, fork, revert, unrevert, compact, bash and history refresh all share one conversation-operation queue.
  Code that already owns the queue must not enqueue recursively. An abort releases the HTTP waiter but not the ordering barrier.
- Revert only changes conversation context. It never restores files, takes snapshots or computes diffs. Unknown messageIDs are rejected with 400 before any navigation.
- A fork reply does not carry the new identity, so read `get_state.sessionId/sessionFile` afterwards.
- To cancel a user shell, send `abort_bash`: plain `abort` does not stop a running `bash` RPC. Stop sends the turn's
  `abort` first and `abort_bash` after it. While the shell still runs it holds the queue, so no later turn starts before
  Stop's cleanup (`cancelAll`); a shell that ends on its own during a delayed abort answer releases it early (follow-up).
- Adapter-authored cards (shell output, notices, error cards) live only in memory.
  They are never matched to JSONL entries, never sent to the model, and do not survive a restart.
  One exception: the agent-stop notice (`msg_agentstop_<time>`) is rebuilt from the registry's `lastStop` until the next prompt.
- Teardown claims task hosts only for `connectorOwned` sessions. Never kill by command line.
  Never signal `openchamber.service` members or the shared OmO LSP daemon.
- Read settings through `envSetting` so the `ANTECHAMBER_` prefix wins and `OCPI_` stays a fallback.
  Exceptions that read `process.env` directly: the OpenCode auth vars in `http.ts` and the RPC capability vars plus child env in `pi-rpc.ts`.

## CONVENTIONS
- `types.ts` holds the OpenCode v1 types (`OC*`). `v2.ts` owns the `V2*` translation shapes; `catalog.ts` has local `OCv2Model` and `OCv2Provider` interfaces. Do not mix these contracts.
- Domain errors (`ApprovalInputError`, `UpstreamProtocolError`, `VcsError`, `FileWatchError`, `WorkStatusError`, `URIError`) are mapped once in `http.ts` to `{name, data: {message}}`; an `HttpError` carries its own status and name. Anything else becomes `UnknownError` 500. The legacy per-operation policies are applied with `withHttpPolicy` around that one call: fork/revert (any failure is 400 `SessionTreeError`), model selection (`unknown session:` is 404) and `/api/shell` (a `WorkStatusError` is `NotFoundError` or `UnsupportedError`, not the work-status name).
- Debug logging uses `debugLog` (`misc-routes.ts`), gated on `ANTECHAMBER_DEBUG`. The log file is mode 0600, and logging latches off after the first write failure.
- MCP is implemented in `mcp.ts` (v1 `/mcp*` in `routes-v1.ts`, v2 `/api/mcp` and integrations in `routes-v2-catalog.ts`).
  Remaining unsupported capabilities return 400 from their route tables: OAuth and integration connects in `routes-v2-catalog.ts`, skills and formatter as empty-array stubs in `routes-v1.ts` (`/skill`, `/formatter`) and `routes-v2-catalog.ts` (`/api/skill`). `misc-routes.ts` now holds only the file helpers and `debugLog`.
  Unsupported called capabilities return 400; never fabricate a successful mutation.
- Env-dependent functions take `env = process.env` and `home = homedir()` parameters so tests can inject them.

## ANTI-PATTERNS
- Adding `index.ts` barrels or a library `exports` field. The package is CLI-only.
- Eager-importing server modules from `cli.ts`. Commands are lazy on purpose.
- Assuming the newest JSONL message is the active branch. Revival reapplies the saved leaf.
