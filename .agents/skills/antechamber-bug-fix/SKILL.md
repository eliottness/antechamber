---
name: antechamber-bug-fix
description: Use when fixing, investigating or reviewing a bug report against antechamber (a blank or wrong OpenChamber transcript, a card drawn wrong, a session that stalls, dies, loses costs or duplicates replies, a fork/revert/compaction/subagent/MCP/shell misbehaving, startup or list slowness). Turns the lessons of the 50 most recent bug-fix PRs (#41-#114) into a workflow and a trap list.
---

# Fixing an antechamber bug

AGENTS.md "VERIFYING A FIX" is the gate: reproduce on the reported session,
lock with a test that fails without the fix, show "after" on the same surface,
put the evidence in the PR, and check what is running after the release. This
skill adds what the last 50 bug-fix PRs taught about getting there the first
time. The sample is the 50 highest-numbered merged PRs that fix a reported
product defect, judged by substance rather than title (so #110 counts, test-only
and perf PRs do not), as of PR #116 on 2026-12-03: #41 to #114, the last merged
2026-12-03 09:55 UTC. It is ordered by PR number, which is opening order, not
merge order. Several fixes came in
chains, because the first fix covered one path of several: #71 -> #73,
#79 -> #81, #64 -> #66, #68 -> #69, #104 -> #111 -> #113, #41 -> #42,
#62 -> #63, and #53 -> #54, where the fix itself introduced the next bug.

## 1. Pin the failing surface before reading code

Record, before touching anything:

- the session ID (not its content), and a copy of its JSONL and the registry;
- the exact OpenChamber version, the running adapter (`antechamber doctor`:
  installed, latest, running) and the OmO version the adapter spawns. The
  extension's runtime OmO can differ from the global `omo` on PATH;
- the exact request or event that is wrong: the route (v1 or `/api`), the SSE
  event, or the RPC frame. "The transcript looks wrong" is not yet a bug;
- which entry point shows it: live stream on an open page, reload/reconnect,
  cold restart of the adapter, project or global list, direct GET.

Reproduce at the original scale. Large-session bugs only appear past their
thresholds: a 47 MB transcript crossing the 32 MB path (#68), more than 64 MiB
of history (#46), about 1,000 registry rows (#53, #54), 190+ messages (#15).
A reduced reproduction is fine for the test, but label it as reduced in the
PR (#72).

## 2. Find the first layer where the data goes wrong

Follow the data in order and stop at the first wrong representation:

```
OmO RPC frame / JSONL entry
 -> ManagedSession state            src/sessions.ts + session-*.ts, pi-event-translation.ts, session-history.ts, session-tree.ts
 -> registry                        src/session-store.ts
 -> v1 projection (OC* types)       src/types.ts, tool-map.ts
 -> v2 list + v2 SSE                src/v2.ts, routes-v2-*.ts
 -> OpenChamber's reducer for that version (reference/openchamber clone)
 -> the extension, for launcher, Graph and Work bugs   extensions/antechamber/src/
```

Since v2.1 the session code is split across `sessions.ts` (the facade) and the
`session-*.ts` collaborators, and the v2 routes across `routes-v2-*.ts` tables;
`docs/development.md` maps each file. The counts below are from before that
split.

Where the last 50 fixes landed (PRs touching each file): `src/sessions.ts`
23, `src/v2.ts` 15, `src/subagents.ts` 10, `src/session-store.ts` and
`src/routes-v2.ts` 7 each, `src/session-tree.ts` 6,
`src/pi-event-translation.ts` and `src/mcp.ts` 5 each. Renderer bugs usually
pair `src/v2.ts` with `test/tool-map.test.ts`. Eviction bugs start in
`src/lifecycle.ts` and `test/lifecycle.test.ts`.

## 3. Write the contract down before you patch

Answer these in the PR description. Most first-attempt failures skipped one:

- **Identity**: which ID is canonical (native entry id, toolCallId, adapter
  `msg_*`), and is it stable across live, reload and restart? Batched tool
  calls need their own ids (#90). Task ids need the parent scope (#50).
  A live reply's binding must survive a reparse; synthetic rows must never
  take a native one (#87).
- **Time**: use the real start, end or delivery time, never the time the
  adapter received the event (#91, #98, #111). Same-millisecond ties need a
  deterministic order.
- **Owner of the terminal state**: who says done, failed or interrupted?
  OmO owns task lifecycle. A parent abort, a process exit or an archive mtime
  does not end a child (#43, #104). Do not invent cancellation.
- **Placement**: where the record must appear in the list *and* in the stream.
  The list and SSE must agree. OpenChamber 2.8 appends any message it did not
  see in history to the end, whatever its timestamp (#113).
- **Active branch**: what the model actually holds after fork, revert or
  compaction. The newest JSONL line is not the selected leaf (#46, #56, #89).

## 4. Known traps (each one shipped at least once)

| Trap | What it looked like | PRs |
| --- | --- | --- |
| Acknowledgment taken for completion | abort sent vs session idle; context HTTP 200 vs queued admission; compact admitted vs finished; authorize event vs settled OAuth | #93, #100, #105, #79, #81 |
| Early signal taken for readiness | session file exists before identity; `get_state` before MCP servers connect; reply on disk before its binding | #88, #80, #87 |
| Process lifetime taken for work lifetime | idle eviction killed background shells and detached eval cells; a status-probe timeout killed a slow agent; a composer shell waiting on a login is not hung | #64, #66, #65, #82 |
| A PID taken for an identity | PID reuse across generations; check the generation too | #66 |
| Saved history fixed, live stream still wrong | ordering, grouping and duplicates appeared only live | #71, #91, #92, #98, #114 |
| Warm path fixed, cold path still wrong | costs, effort, children or reports missing on first cold read or after restart | #41, #42, #49, #62, #63, #97, #103, #108 |
| Header right, renderer wrong | OpenChamber 2.x draws `shell`, not `bash`; `multiedit` is gone; a field the dock ignores | #71, #73, #109, #45 |
| Client version drift | `session.prompted` ignored by 2.5; 2.8 waits for a non-empty plugin list; 2.4 made an optional comment mandatory; archive moved to a boolean | #92, #113, #45, #70 |
| Shape change unlocks a client action | a background subagent got a Stop button the adapter cannot honor; refuse it rather than tell the model a stop happened | #104 |
| Per-row work on a large store | batching cut writes but added per-row clones; lists parsed every transcript; repeated snapshot I/O | #53, #54, #57, #58, #97 |
| Concurrent processes | two adapters opening the registry; "flaky" was a real WAL and migration race | #102 |
| Transport limits | inline bytes the RPC cannot carry; oversized history frames; doubled patches over SSE | #44, #46, #109 |
| One install mode taken for all of them | a folder-installed extension could not find OpenChamber's settings and kept asking for a launcher already selected; the OpenChamber upgrade-gate fix had to be checked under both launchers | #110, #70 |

## 5. Make the fixture fail for the production reason

The fake agents (`test/fixtures/turn-omo.mjs`, `fake-omo.mjs`,
`fake-omo-endpoints.mjs`, `mcp-omo.mjs`, `test/fixtures/omo-rpc/`) only do
what was coded. When the bug depends on OmO doing something the fixture never
does, first add that behavior and cite the OmO bundle file, log line or dated
RPC probe it came from (#56, #63, #80, #100, #105). Examples that mattered:
abort ordering, a late extension append after a fork, an MCP server
registering late, a split OAuth reply, a persisted client message ID, a
busy-navigation rejection.

Then:

- subscribe to the exact event before triggering the action, and drive the
  interleaving with an explicit handoff (a go-ahead file, a gated reply). No
  sleeps and no polling. #101 was a fixture that logged its state before it
  watched for the release;
- assert the invariant, not a stand-in for it: identity and order, not counts
  (#87); both neighbours exist when you assert placement (#113); state after a
  204; one compaction row despite retries (#80);
- add negative controls: the hidden branch stays hidden, the dormant session
  does not spawn, the unchanged snapshot writes nothing (#72, #97, #58);
- disable the fix once and watch the new test fail with the expected
  assertion. Record that red run in the PR.

## 6. Test every entry point the fix touches

Tick each row that applies, and say in the PR which ones were not run:

- [ ] live, on a page that is already open
- [ ] reload or reconnect (history load plus SSE re-announce)
- [ ] cold adapter restart (dormant session, revival)
- [ ] v1 history and v2 `/api/session/:id/message` (separate projections)
- [ ] project list and global list, and the first v2 page
- [ ] fork, revert (staged and committed) and compaction ranges, if the fix
      touches conversation content
- [ ] subagent children: running, finished, archived, deleted and orphaned
- [ ] a second writer: another OmO client or another adapter process
- [ ] legacy or missing fields in the stored data
- [ ] each install mode the bug can reach: extension from the git URL, folder
      install, npm global (#110, #70)

A shared helper patched in one place does not count as validating another
entry point through it (#68).

## 7. Verify on the real surface, honestly

- `npm run build && npm run replay -- --session <id>` before and after, then
  a full `npm run replay` with no new FAIL. Check the pass, fail and skip
  counts: a zero-exit replay that skipped every case proves nothing (#72, #74,
  #80). Replay loads static history only; it cannot prove a streaming fix.
  For a live-only bug use the OpenChamber UI or HTTP/SSE through its proxy,
  and label that as partial evidence.
- UI bugs: check the target OpenChamber version at desktop and mobile widths,
  and issue the action itself (send, abort, submit, cold list). A painted
  transcript is not a working send (#46, #54, #56).
- Replay preloading can create the state you are testing. Read metadata
  before opening history, then after (#41, #42).
- For startup and latency, measure the work behind the time: registry writes,
  clones, directory enumerations and events emitted (#53, #54, #57).

## 8. Review and ship

Ask reviewers explicitly about:

- stale processes;
- vacuous assertions;
- alternate branches (staged revert, `/btw` fork);
- stable IDs across restart;
- migration of data already broken on disk;
- events queued during abort or revival;
- oversized payloads;
- client actions that the new shape enables.

In the PR, state which review findings changed the patch and which were
deferred.

Every fix PR carries:

- a `CHANGELOG.md` `[Unreleased]` entry;
- a `docs/api-surface.md` update when a route or its shape changes;
- a `docs/architecture.md` note, with an OmO bundle citation and probe date,
  when the fix relies on OmO protocol behavior.

After the release, `antechamber doctor` must show the fix *running* before you
tell anyone it is live. OpenChamber does not update the extension on its own:
the user clicks Update, then the adapter relaunches.
