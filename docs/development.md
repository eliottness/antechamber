# Development

## Source layout

One line per module in `src/`:

| File | Responsibility |
|---|---|
| `cli.ts` | CLI entry point: argument parsing and lazy dispatch to serve, setup, doctor, upgrade, version and help |
| `version.ts` | Runtime package.json version and the separate OpenCode 2.x compatibility constant |
| `commands/serve.ts` | Default/OpenCode-compatible server startup, bind guard and shutdown signals |
| `commands/setup.ts` | OpenChamber settings, optional auto-update launcher and systemd drop-in plans, backups and configuration |
| `commands/upgrade.ts` | `antechamber upgrade` output around `selfUpdate` |
| `self-update.ts` | Global npm/bun install detection, npm registry lookup, and the single-flight installer run behind `upgrade` and `ANTECHAMBER_AUTO_UPDATE`. `GET /global/upgrade` is a static 409 stub in `routes-v1.ts` and never calls into this module. |
| `commands/doctor.ts` | Read-only installation diagnostics and text/JSON reporting |
| `running-servers.ts` | `serve` records its PID, version and URL under `<state>/run/` so doctor can report what is actually running |
| `commands/context.ts` | Injectable filesystem/environment/exec dependencies, executable and settings resolution |
| `commands/help.ts` | Command and option reference printed by help |
| `pidfd.ts` | Shared bounded Python/Linux pidfd capability probe for doctor and session-host teardown |
| `server.ts` | `AdapterServer` composition root: service wiring, request dispatch, start/stop/url |
| `http.ts` | Shared HTTP body reader, `HttpError`, the one domain-error-to-HTTP mapping, JSON/error responses, authentication, origin checks, and CORS |
| `router.ts` | Ordered route tables: typed `:param` patterns decoded after a full match, `?` opaque segments, trailing `*` subtrees |
| `route-context.ts` | The per-request `RouteContext` / `SessionContext` handlers receive, and their route factories |
| `request-body.ts` | Typed request-body field readers that reject a wrong type with 400 at the boundary |
| `request-directory.ts` | Resolves a request's directory from `?directory=`, `location`, or the `x-opencode-directory` header |
| `catalog-cache.ts` | Model catalog and command snapshots: cold/warm expiry, live refresh, and change events |
| `branch-watcher.ts` | Git branch reads and `HEAD` watchers behind `vcs.branch.updated` |
| `event-hub.ts` | Event fan-out to SSE and the `/api/global/event/ws` WebSocket: upgrade, framing, bounded replay |
| `sse.ts` | SSE subscriber registry, v1/v2 framing, bounded replay, heartbeat, backpressure, and teardown |
| `route-services.ts` | Shared route service contract, model parsing, async prompt admission, and compatibility version |
| `routes-v1.ts` | OpenCode v1 compatibility routes (route table) |
| `routes-v2.ts` | Assembles the OpenCode v2 `/api/*` route table; resolves the session before its sub-routes |
| `routes-v2-catalog.ts` | v2 info, location, config, provider, model, agent, command, skill, plugin, credential, integration, MCP (backed by `mcp.ts`), debug location, web search and usage-limit stubs |
| `routes-v2-workspace.ts` | v2 text generation (`/api/experimental/generate`), shells, file search and watch, VCS, projects |
| `routes-v2-sessions.ts` | v2 session collection (list paging, create, active), per-session read/update/delete/view/todo, fork/revert, agent/model, and diff |
| `routes-v2-turns.ts` | v2 prompt, context, command, shell, compact, share, synthetic and interrupt |
| `routes-v2-messages.ts` | v2 message timeline (compaction records, idle boundaries, subagent reports), single message, inbox |
| `routes-v2-approvals.ts` | v2 permissions, questions and forms, per session and per directory |
| `routes-work-status.ts` | `/antechamber/work-status` handler for the OmO Work section, dispatched separately from the route tables (antechamber's own routes, authenticated with the run-record token) |
| `v2.ts` | OpenCode v2 API translation layer (session/message shapes, v2 event translator) |
| `sessions.ts` | `SessionManager` facade: collaborator wiring, create/remove, interrupt, live event entry point, shutdown |
| `managed-session.ts` | The grouped `ManagedSession` state (re-exported from `sessions.ts`) |
| `conversation-queue.ts` | The per-session conversation-operation barrier and the caller wait an abort can release |
| `session-discovery.ts` | Scan caches, session lists, dormant adoption, deep-link lookup, native file resolution |
| `session-revival.ts` | Serialized agent revival, saved-leaf restoration, failure cleanup |
| `session-message-cache.ts` | History freshness, reparsing, local-card retention, usage reconciliation |
| `session-metadata.ts` | Native titles, metadata updates, instructions, registry writes and ownership markers |
| `session-models.ts` | Live model selection, thinking-level reconciliation, model-change events |
| `session-prompts.ts` | Prompt preparation, publication, instruction and context delivery, dispatch and tree binding |
| `session-tree-operations.ts` | Queued fork, revert, unrevert and commit: client transfer and events (navigation itself is `session-tree.ts`) |
| `session-rpc-operations.ts` | Compaction admission and retry, queued RPC dispatch (compact, bash), native history refresh |
| `session-stop-notices.ts` | Agent-stop reporting, per-client deduplication, transcript replay |
| `instructions.ts` | Session instructions as hidden `antechamber.instructions` messages: what the branch holds and the next delivery |
| `guards.ts` | Shared `isRecord` guard and `errorMessage` for values parsed from RPC, JSONL and request bodies |
| `session-history.ts` | Reconstructs OpenCode messages, stable parts, and pending inputs from pi JSONL history |
| `pi-event-translation.ts` | Shared pi message/part helpers and live event translation with explicit manager services |
| `session-store.ts` | Session registry persistence (directory, ancestry, metadata, model, tree, and part-ID mappings) |
| `session-tree.ts` | Agent session-tree parsing (JSONL entries, fork/revert navigation) |
| `session-hosts.ts` | Teardown of detached OmO task-host processes antechamber owns: Linux pidfd, macOS `ps` + `lsof` |
| `session-commands.ts` | Slash commands, shell execution, compaction, share (unsupported) |
| `session-diff.ts` | `GET /session/:id/diff` unified-patch computation |
| `pi-rpc.ts` | Low-level pi/OmO RPC subprocess management: spawn, JSONL framing, capability passthrough, request correlation |
| `approvals.ts` | Permission/question bridging through the agent's extension-UI protocol |
| `question-forms.ts` | Converts pending native questions into v2 forms and parses form replies |
| `subagents.ts` | Subagent/task card tracking and child-transcript resolution |
| `monitor-sessions.ts` | OmO terminal monitors as read-only child sessions (v1 clients) |
| `work-status.ts` | Background-work snapshot and actions behind `/antechamber/work-status` for the OmO Work section |
| `todo-bridge.ts` | Translates the agent's todo tool calls into OpenCode todo state |
| `thinking-levels.ts` | Maps OmO thinking levels onto OpenChamber's model/variant picker |
| `tool-map.ts` | Maps pi/OmO tool-call events onto OpenCode v2 `ToolState` |
| `catalog.ts` | Model/agent catalog construction from the running agent |
| `agent-name.ts` | Agent name detection (env override, `oh-my-pi.jsonc`, package detection, fallback) |
| `agent-dir.ts` | Resolves the pi/OmO agent directory (`PI_CODING_AGENT_DIR` / `OMO_CODING_AGENT_DIR`) |
| `lifecycle.ts` | Idle session reaping and the live-process cap |
| `misc-routes.ts` | File helper routes (`/file`, directory search) and `debugLog` |
| `config.ts` | Environment variable reading (`ANTECHAMBER_`/`OCPI_` prefix fallback), state directory resolution |
| `types.ts` | Shared OpenCode v1 type definitions |

`extensions/antechamber/` holds the OpenChamber 2.x extension, one package with:

- the runtime: `bin/opencode-antechamber` (the program OpenChamber runs as its OpenCode CLI) and
  `src/runtime/` (`runtime.ts` installs the antechamber release named by the extension's version with Bun into
  `~/.antechamber/runtime/<version>`, behind a lock shared with the service; `launcher.ts` is its Bun entry);
- OmO Graph: a sandboxed panel (`src/graph/panel.ts`, `panel/index.html`) and the `/graph` route
  (`src/graph/routes.ts`, `store.ts`) that builds the sub-agent graph from OmO's task store and the session
  registry (`sessions.sqlite`, read-only);
- OmO Work: a Work Status section (`src/work/status.ts`, `status/index.html`) and the `/status` relay
  (`src/work/routes.ts`, `discovery.ts`) to the running antechamber's `/antechamber/work-status` routes;
- OmO tool headers: `contributes.tools` rules in `package.json` that read `metadata.evalTitle`/`agentTitle`;
- one host service, `src/service.ts`, serving all of the routes above plus `/runtime`.

It has its own `tsconfig.json` (DOM and Node) and shares the root toolchain: `npm run build` bundles it with
esbuild (`npm run build:extension` alone), and `npm run typecheck`, `npm run lint` and `npm test` cover it. The
bundles (`panel/main.js`, `status/main.js`, `service/main.js`, `runtime/launcher.js`) are committed, because
OpenChamber installs the extension by cloning the repository and never builds (see the root AGENTS.md NOTES), and
they are listed in the package's `files`. See [extensions/antechamber/README.md](../extensions/antechamber/README.md).

## Testing

```bash
npm run typecheck
npm test
npm run build
```

`npm test` runs `test/*.test.ts` and `extensions/*/test/**/*.test.ts` under
Node's built-in test runner (`tsx --test`). The published CLI runs on Bun, but
the suite stays on Node: its fake child processes and builtin-module mocks rely
on Node internals that Bun does not expose. CI's `bun-runtime` job builds the
package and serves a turn through `bin/opencode-antechamber` under Bun 1.4.x and
the latest Bun, and installs a locally packed runtime through the extension's launcher. The extension's
`test/graph/connector-parity.test.ts` imports `ocIdFor`, `SessionRegistryEntry` and `SessionStore` from
`src/session-store.ts`. Changing session ids or registry fields therefore
means updating the extension in the same change. OmO Work's `src/work/model.ts`
imports its snapshot types from `src/work-status.ts`, so a snapshot change
fails `npm run typecheck` until the section follows; `manifest.test.ts` runs
the OpenChamber 2.x manifest parser on its `package.json`. These tests are hermetic: they don't require a real `pi` or
`omo` binary on PATH, and use fixtures under `test/fixtures/` (fake RPC
processes, fake OmO endpoints, recorded tool-call payloads) to exercise the
adapter logic in isolation.

Keep new tests hermetic and free of fixed sleeps. If a test needs to wait on
an async state change (an RPC event, a process exit), subscribe to that
signal with a bounded timeout rather than polling or sleeping a fixed
duration.

## Smoke scripts

The scripts under `contrib/` drive a real agent process end to end and make
real model calls, so they cost tokens and are not run in CI:

| Script | Command | What it checks |
|---|---|---|
| `contrib/smoke.ts` | `npm run smoke` | End-to-end smoke against a real `pi` process: bootstrap probes, a full tool round, abort, rename, delete |
| `contrib/omo/omo-smoke.ts` | `npm run omo-smoke` | End-to-end smoke against a real `omo` process, including OmO-specific features (fork/revert/unrevert, subagents, approvals, shell, compaction). Runs in an isolated HOME and private state directory; see `contrib/omo/smoke/README.md`. |
| `contrib/probe.ts` | `npm run probe` | Dumps raw pi/OmO RPC events to a JSONL file for protocol inspection |
| `contrib/model-consistency.ts` | `npm run model-smoke` | Checks that model selection/resolution stays consistent across requests |
| `contrib/v2-smoke.ts` | `npm run v2-smoke` | Checks the OpenCode v2 API surface specifically |
| `contrib/history-benchmark.ts` | `bun contrib/history-benchmark.ts <session.jsonl>...` | Times the history rebuild a dormant session's first message read does (`parsePiSessionText`), p50 over `HISTORY_BENCH_RUNS` runs (default 5). No agent and no tokens; pass copies of real sessions. |
| `contrib/replay/transcripts.ts` | `npm run replay` | Opens copies of real sessions in an isolated OpenChamber with headless Chrome, at phone and desktop sizes, and fails when a transcript renders no turn. No agent and no tokens; the data stays local. See `contrib/AGENTS.md`. |

Replay keeps the selected sessions' descendant registry closure in its sandbox,
including archived task children whose only transcript is under `state/children/`.
Transcript references and persisted task session paths are remapped into the
sandbox; project directories remain the original read-only context. This copied
closure is hydrated through the read-only message API before opening the UI,
so restored child costs are available to its rollup. It does not add UI test jobs:
`--children`, `--archived`, and `--limit` still
control only the selected sessions to open. The copy helper is covered by
`test/replay-sandbox.test.ts` without launching an agent, CLI, or browser.

`contrib/omo/smoke/` holds the shared smoke-test harness (`core.ts`,
`context.ts`, and the `checks/` modules loaded by
`contrib/omo/omo-smoke.ts`); see `contrib/omo/smoke/README.md` for how checks
are structured, the `--only` selector, and how to add a new check module.

OmO-specific maintainer tooling (deployment scripts, version-pin tracking,
and similar operational material that isn't part of the general smoke suite)
is expected to live under `contrib/omo/` going forward rather than at the
repository root or in `docs/`.

## Adding a feature that touches the OpenCode API

1. Check `docs/api-surface.md` for the route/event you're implementing and
   whether OpenChamber actually calls it.
2. Add the v1 route to its table in `routes-v1.ts`, and the v2 route to the
   `routes-v2-*.ts` table for its concern (see the module table above);
   `routes-v2.ts` only assembles those tables. Shared v2
   message/session/event translation lives in `v2.ts`.
3. Add a unit test under `test/` using the existing RPC/HTTP fixtures rather
   than a real agent process.
4. If you're adding or renaming behavior tied to an environment variable,
   update `docs/configuration.md` in the same change.
5. If you changed what a route returns or which routes exist, update
   `docs/api-surface.md`.
