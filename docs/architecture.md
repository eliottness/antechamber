# Architecture

## Goal

OpenChamber talks to an OpenCode server over HTTP + SSE via
`@opencode-ai/sdk/v2`. The pi coding agent (and OmO, a pi-compatible
distribution) exposes headless operation via RPC mode (`pi --mode rpc`, JSONL
over stdin/stdout) and an in-process SDK (`AgentSession` from
`@earendil-works/pi-coding-agent`).

`antechamber` bridges the two:

```
OpenChamber ──HTTP/SSE (OpenCode API subset)──▶ antechamber ──JSONL stdio──▶ pi/omo --mode rpc
```

OpenChamber is configured to use an **external OpenCode server** pointing at
this adapter. No OpenChamber fork, no pi fork.

## Two backend strategies

| Strategy | Mechanism | Pros | Cons |
|---|---|---|---|
| SDK embed | `AgentSession` in-process | No subprocess overhead, typed API | Ties adapter lifecycle to pi internals |
| RPC subprocess | spawn `pi --mode rpc` per session | Process isolation, version-tolerant, language-stable protocol | One process per session, JSONL framing rules (LF-only) |

Default: **RPC subprocess** (pi documents strict JSONL framing; Node `readline`
is not compliant because it splits on U+2028/U+2029, so we split on `\n` only).
SDK embed stays an option behind the same internal interface.

RPC transport errors and stdout EOF close the client, reject pending requests,
and dispose the owned child process. A response correlated to the wrong command
is an upstream protocol error. A command timeout also closes the transport, so
the process cannot accept another operation whose native completion is unknown:
OmO handles RPC lines concurrently (`dist/modes/rpc/rpc-mode.js`,
`void handleInputLine(line)`), so the adapter's conversation-operation queue is
the only ordering, and a timed-out prompt, fork, navigation or bash that kept
running could land after the next queued operation. Closing is also what
recovers a hung agent mid-turn, which idle eviction cannot (it requires idle).

Requests outside the conversation whose late answer changes nothing go through
`PiRpcClient.probe()`, whose timeout rejects only that request; the late response
finds no pending entry and is dropped. These are OmO Work's
`eval_cells.list/peek/stop` and the MCP listing reads (whose own 5-second abort
usually fires first). Before this split, OmO Work's 10-second `eval_cells.list` lost the race
with a cold start of a large session and killed it, rejecting the user's prompt.
The reads a live agent can receive mid-turn are probes too: the `get_state` that
verifies a thinking level after `set_thinking_level` or `set_model` (the model
picker), the `get_entries` tree reads after every admitted steer and before a
steer's instruction delivery, and the
catalog's and command list's live refreshes (`get_available_models`,
`get_commands`). OmO classes all four `observe`
(senpi 2026.12.16-10 `dist/modes/rpc/method-classes.d.ts`) and answers
`get_state` synchronously from session state, so on 2026-12-17 a mock-model
probe saw it answered 1-2 ms into a streaming turn, with and without the user's
extensions. Even so, a real Opus turn on 2026-12-17 left one `get_state` unanswered
for a minute, and an earlier turn did the same with `get_available_models`;
each stopped a working turn. What OmO already applied is adopted before the
verifying read (the resolved model), or left uncached (the thinking level), so a
read that goes unanswered never leaves antechamber believing an older selection
and skipping the next switch. Startup reads (create, revival's state, thinking
level and tree reads, fork identity, the MCP inventory agent) keep the stopping
timeout, and so does every other `get_entries` caller (fork's child read, tree
operations, revert commit): a fresh or idle agent that does not answer is hung.

These boundaries are implemented in `src/pi-rpc.ts`.

An agent that stops without antechamber disposing it records a `PiStopReason`
(timeout with command and deadline, frame overflow, spawn failure, broken pipe,
or exit code and signal). A closed stdout followed by an exit status is reported
as the exit, unless that status comes from antechamber's own close signal: OmO
traps SIGTERM and exits 143, so 128 + a sent signal counts as ours. Pending
commands reject with `PiStoppedError`. The session's exit handler shows it: a
notice card in the transcript (`msg_agentstop_<time>`), the same error on the
reply it interrupted, and a `session.error`. A revival unwires its client before
that exit arrives, so a stop that ends a revival is reported from the revival's
failure path instead, once per client. Prompt admission never adds a second
card for that error.
The stop is saved as `lastStop` in the registry and replayed at its original
position after a history re-parse or an adapter restart, until the next prompt.
Idle eviction, delete and shutdown unwire the session before disposing, so they
show nothing.

Default `prompt` timeouts are suspended during active turns, retries, or compaction,
then reset to 60 seconds when work settles, with a 32-minute overall cap.
Explicit deadlines and other RPC commands keep fixed limits, except a user `bash`.
OmO answers it only when the command exits and sets no limit of its own
(senpi 2026.10.25-2 `dist/modes/rpc/connection-handler.js`, `case "bash"`), and an
interactive command such as a login waits on the user. It therefore has no deadline
until Stop sends `abort_bash`; a reply still missing 60 seconds later stops the agent.

While it runs, OmO streams its output as `bash_execution_update {id, delta}` frames,
where `id` is the `executionId` the request carried (`agent-session.js` `executeBash`;
RPC probe 2026-10-28). The adapter sends the card's call id as `executionId` and keeps
the newest 64 KiB on the running card's `metadata.output`, sent at most every 100 ms.
A stopped card keeps that output; a finished card gets OmO's full output.

## Mapping concerns

### Session model

- OpenCode: one server, many sessions, sessions belong to a directory/project.
- pi: one process per session; session persistence as JSONL files
  (`--session-dir`, `switch_session`, `fork`).
- Adapter owns a process pool keyed by session id, and a directory registry
  mapping OpenCode "project/directory" to pi working directory + session dir.

### Session registry

`SessionStore` uses `node:sqlite`'s `DatabaseSync`, available in both the Bun runtime
and the Node test toolchain. `sessions.sqlite` holds one JSON payload per session,
keyed by OpenChamber session ID. Separate indexes serve native session ID,
directory and child-parent lookups. Transcript files remain OmO-owned JSONL.

WAL mode permits readers alongside a writer. Mutations use `BEGIN IMMEDIATE`,
per-row upserts/deletes, and a 5-second SQLite busy timeout. A synchronous batch
stages only rows it reads or changes, then replays its ordered updates against
the current committed rows inside one transaction. This preserves concurrent
writers' unrelated rows and fields without serializing the whole registry.
Read-only batches do not acquire a write lock or create a missing database.
`PRAGMA data_version` invalidates the per-row cache when another connection
commits; rows are parsed on demand. Child task `spawn_spec` stays available in
the writing store's memory but is omitted from persisted payloads.

When an empty database first finds `sessions.json`, it validates and imports the
records in one transaction. A migration marker records the backup name before
commit; the source is then renamed to `sessions.json.migrated-<timestamp>-<pid>`.
A `sessions.json` that appears next to a populated database later was written by an older antechamber (a
rollback). Its entries updated since the last import or merge replace older rows, newest `updated` wins, and the file
becomes `sessions.json.merged-<timestamp>-<pid>`; entries it has not changed since, including sessions deleted in
the meantime, stay as the database has them.
Two processes serialize migration through SQLite, and a restart can complete a
rename interrupted after commit without importing twice. The original bytes
are retained, including invalid records; malformed JSON is left untouched.
The state directory is mode `0700`; the database, WAL, shared-memory files and
migrated backup are mode `0600`.

`LatencyMonitor` samples monotonic timer drift every 100 ms and warns once for
each sample delayed beyond `ANTECHAMBER_EVENT_LOOP_LAG_MS` (250 ms by default).
Shared HTTP middleware warns for handlers slower than
`ANTECHAMBER_SLOW_REQUEST_MS` (1000 ms), reporting method, route pattern, status
and elapsed time without query strings or path identifiers. Streaming handlers
measure setup only. Both diagnostics go to stderr independently of debug logging.

### Moving a session between worktrees

OpenChamber creates or selects the target worktree. Antechamber checks the Git common directory and worktree
root, then detaches the idle agent under the conversation and lifecycle locks. The adapter does not check out
branches or transfer working files.

In a 2026-12-18 probe with OmO 5.1.111, single-session RPC rejected `move_session`. Starting `--session` in
the other worktree still ran `pwd` in the original directory. Starting `--mode rpc --rebind <session file>`
there preserved the native ID and shell history and ran `pwd` in the destination. OmO's `rebindSessionFile`
(`dist/bundle/chunks/session-worker.js`, `core/session-rebind.js`) takes its move lock and relocates the
transcript, extension sidecars and resident blobs.

Antechamber checks the new `get_state` identity, path and working directory against the relocated header
before updating the registry and emitting `session.moved`. If the launch or save fails after relocation,
it attempts the reverse rebind. Normal revival restores the saved conversation branch on the next turn.

### OmO session tree

Fork/revert/unrevert use `get_entries` (`entries`, `leafId`) and OmO's
session-tree RPCs. Explicit-message `fork {entryId}` copies the history before
the selected user message. OpenChamber restores that prompt into its composer,
matching OmO's default `"before"` position; including an unanswered user tail
would make the UI report a failed reply. An assistant boundary is kept instead
(`position: "at"` on the reply, or on the last result of its own tool calls):
OpenChamber 2.x names an assistant message only from `/btw`, which passes the
last completed reply (`finish: "stop"`, installed 2.5.0 bundle) so the side
thread starts from a settled conversation. OpenCode's strictly exclusive
`before` would drop that reply (dated 2026-10-25, reported fork
`ses_a7f8...`). With no messageID, `position: "at"`
includes the complete active leaf. Fork returns `{cancelled}` (and sometimes `text`), not
the new identity: the connector reads `get_state.sessionId/sessionFile`.
The RPC process switches to that new file. It is transferred to the forked
OpenChamber session; the original becomes dormant and resumes its original
file in its own process when next used.

The connector records OpenChamber messageID -> OmO entry id in its registry,
preserving client-generated live IDs across restarts. Restored messages
without a recorded mapping use the existing `msg_r<JSONL offset>` scheme.
Revert navigates to the selected user's parent with `intent: "resume"`:
without that intent OmO's tree selection would skip user/custom-message
parents. The registry saves the previous leaf, current leaf, and cutoff
messageID. Repeated revert retains the original redo leaf. Unrevert restores
it; a new prompt clears the cutoff and starts a branch at the earlier leaf.
Revival reapplies the saved leaf rather than assuming the newest JSONL
message is the active branch. The reverted transcript is retained for redo.

Native progress is checkpointed at `agent_end`, successful `compaction_end`, and
process exit. Checkpoints advance only to descendants of the saved leaf.

Dormant history reads check the native file size against the parsed cache.
When another client appends, the next read rebuilds native messages and tool
results while retaining adapter-local notices. Branch advancement still requires
a descendant of the saved selection; a staged revert remains pinned.
Live RPC-owned history continues to use its event-driven cache.

The v2 session list (`GET /api/session`, including `?parentID=` for a parent's
children) returns registry rows through `sessions.peek` and does not load
history or hydrate children (#97). Those rows and a child's
`GET /api/session/:id` report the cost saved in the registry. The v1
`GET /session/:id/children` loads the parent's history to list them. A task
child's retained transcript and archived cost load only when its own messages
are read (`GET /api/session/:id/message`); its next GET then reports that cost
(review of PR #116, the same on v2.0.24). Child costs remain separate from the
parent's own spend: OpenChamber sums sessions by `parentID`.

Synthetic compaction markers and summaries never bind to ordinary native
messages. History reconstruction removes legacy bindings for these reserved IDs
before assigning native message and part identities. Otherwise a summary and a
cost-bearing reply can share one ID and a later refresh drops the reply.
Evidence: copied-session revival through the HTTP message endpoint on
2026-10-19 lost nine tool-bearing replies before this repair and retained them
after it.

Compaction is displayed as a user-role compaction marker and its assistant
summary. Subsequent replies use that marker as their display parent until a new
user prompt, both live and in restored history. The native `clientMessageId` and
active input identity still refer to the real prompt. Otherwise OpenChamber
groups the continuation under the earlier prompt and moves older compaction
markers below newer output. Historical evidence: the installed OpenChamber 1.24.2
`useAppFontEffects-DcdrFv2Z.js` parent-based turn projector and copied-session
desktop/phone replay on 2026-10-18.

The v2 message list and `/api/event` show a compaction only as its `compaction`
record; the marker and summary are never announced as a prompt or a step
(`GET /api/session/{id}/message/{messageID}` still serves either one by its ID).
OpenChamber 2.8.1 merges a list fetch into its store (`Id` -> `nk` in
`useProjectsStore-DVKybElK.js`) by inserting the fetched block and keeping each
stored message the list lacks beside it, so a summary reply learned from events
was drawn as an extra assistant reply and could stay below newer messages. A
subagent's compaction, read from its JSONL, is announced the same way when it
appears in an already-loaded transcript. Evidence, 2026-12-02: OpenChamber 2.8.1
driven by the fake agent drew the summary twice before the change and once after;
the pinned position itself was not reproduced before the change.

OmO cancels a running compaction whenever its active tool set changes
(`setActiveTools` -> `abortCompaction`, senpi `chunks/chunk-NNQ7DPUD.js`), and a
freshly started agent registers its MCP servers' tools about a second after
`get_state` answers. A `/compact` that revives a dormant session therefore waits
(at most 10 s) until `get_loaded_surfaces` reports no server `connecting`,
re-reading it on each `loaded_surfaces_changed` event. Cancellations nobody asked
for are still retried up to four times, and a retried cancellation is not
published, so OpenChamber 2.5 (which draws `session.compaction.failed` as a
transcript row) shows one compaction. Evidence: OmO `logs/session.log` on
2026-10-27 (two `aborted` decisions within a second of startup, then
`committed`), and a real-OmO probe on 2026-10-28: three servers `connecting`
after `get_state`, all `connected` 871 ms later.

The registry also stores the published part IDs in message order under each
stable message ID. On history reconstruction, those IDs are restored onto the
parsed parts so clients keep their live identities after a restart. History
with no saved mapping keeps the deterministic IDs derived from native entries.
Adapter-authored local cards are excluded from this mapping.

Fork admission holds the lifecycle slot across native tree navigation, client
transfer, and publication of the child owner. A concurrent create or revival
therefore cannot observe the in-flight transfer as an available process slot.

Revert only changes conversation context. It never invokes a filesystem
restore, snapshot, or diff operation. The adapter publishes the cutoff as
`session.revert` and adds no transcript card: OpenChamber renders its own
reverted-message dock from that field. Unknown messageIDs are rejected with
HTTP 400 before navigation.

History refreshes and compact/bash RPCs share the conversation-operation queue
with prompt, fork, revert and unrevert. A refresh cannot read an intermediate
navigation state or overwrite the cursor before its operation completes.
Cancellation releases only the caller's HTTP waiter; it does not release the
native operation's queue lease. If a queued shell is cancelled, it rejects
after its predecessor completes and before dispatching a bash RPC. A dispatched
operation retains the ordering barrier until its native reply or timeout. A
dispatched shell continues to use `abort_bash`.

The refresh after a compact or bash RPC announces only the messages it adds;
the ones clients were already sent stay silent. OpenChamber 2.x applies a
`message.updated` for an id its loaded window lacks by appending it, and moves
a known message whose creation time changes to the end
(`sync/event-reducer.ts` `message.updated`, `sync/message-ordering.ts`
`insertMessageInEventOrder`, 2.8.2 and 2.9.0). Announcing the whole history
after a Run from a reply in OpenChamber 2.9.0 (2026-12-07) moved every earlier
reply under the shell. For the same reason `session.step.started` carries the
reply's creation time twice: as the envelope's `created`, which OpenChamber
2.8.2 dates the message from, and as `data.started`, the OpenCode 2.4 field
(`schema/src/session-event.ts` `Step.Started`) that 2.9.0 reads instead
(`lib/opencode/events.ts`).

Adapter-authored shell cards and notices are retained in canonical in-memory
history, not appended to the revert-notice projection. While reverted, new
cards are inserted before the hidden redo branch and belong to the last visible
user turn, so completed shell output remains rendered. Refresh, unrevert and a
replacement prompt retain these cards; they are never matched to OmO JSONL
entries or sent to the model. This retention lasts for the connector process,
not across connector restarts: adapter-only cards are not persisted transcripts.

On v2 the `bash` card is a user shell's only card. OpenCode 2.x reports a `!`
command with `session.shell.started` / `session.shell.ended`, and OpenChamber
2.5.3 draws those as a `role: "shell"` row of its own (`lib/opencode/events.ts`,
`TimelineNotice.tsx` `ShellNotice`). Sending both showed the command twice
(reported 2026-11-18), so the adapter sends neither. The `bash` card stays
because it carries live `metadata.output`; the shell row only gets output from
`session.shell.ended`.

A Run from a reply's command block in OpenChamber 2.9 is the exception.
OpenChamber first admits a note (`metadata.openchamberReplyCommand`) naming the
shell message id it minted, then sends `POST /shell` with that `id`
(`sync/reply-commands.ts` `runReplyCommand`). The block finds its run only
through OpenCode 2.4's records: a `shell` message under that id and, once the
command ended, the user notification with `metadata: {source: "shell",
shellID, state}` (`lib/opencode/reply-command.ts` `findReplyCommandRun`;
OpenCode 2.4.4 `core/session/session.ts` `shell`, `core/shell/result.ts`
`userNotification`). It reads the running output and stops the command
through `/api/shell` (`components/chat/markdown/useReplyCommand.ts`), and
after the notification it continues the agent with a synthetic message that
carries `resume: true`. Without those records the block offered Run again and
the agent never continued (ses_dafff41e5ffe32CcXpLc0elBcf, 2026-12-07).

So a shell whose id a note reserved keeps its bash card internally, named
`<id>u` / `<id>z` so a restart rebinds it under the client's id, but v2
lists and announces it as those records instead of the user turn and the card.
The note's route answers only once OmO admitted the note, and OpenChamber
waits for that answer before it sends the command, so the shell route decides
at once, from history: the command is a Run when an admitted note (bound to
its native entry, which also holds after an adapter restart) reserved its id
for this command, and nobody else holds the id. That test and the Run's claim
on `/api/shell` happen before the request first yields, so two sessions
cannot take one id. A refused note fails its request, and a shell sent anyway
is an ordinary one. `/api/shell` lists the command from the request on, and
`DELETE` stops it: before OmO runs it, the command then never runs; while it
runs, with `abort_bash`. Once OmO answered, Stop is refused, and OmO's
answer stays the outcome even if the history refresh after it fails. A fork
inherits a finished Run with its note, card and reply identities, since OmO
keeps entry ids when it forks (`core/session-manager.js`
`createBranchedSession`); a Run still owed its continuation stays the
parent's.

A resume synthetic is admitted with `send_custom_message` `triggerTurn:
true`. OmO answers such a send only when its turn ends (senpi 2026.11.23
`core/agent-session.js` `sendCustomMessage` awaits `_promptAgent`) and reads
RPC lines concurrently (`modes/rpc/rpc-mode.js`). The turn that takes the
message announces it with its `details` at `message_end`, when OmO also
stores it (pi-agent-core `agent-loop.js` `runAgentLoop`), so the adapter
delivers the continuation on that event, never on another turn's
`agent_start`. Busy OmO steers the message into the running turn and answers
at once: the adapter then reports it enqueued and delivers it when a turn takes
it. OmO keeps it queued past that turn's end, draining it in a run of its own
(pi-agent-core `agent.js`), past a Stop, which clears queued input only when
asked (`modes/rpc/effect-commands.js` `clearQueue`), and past an agent
restart: it stores queued input and delivers it with the next turn
(`core/lifecycle-session-binding.js`). It does so across a restart of antechamber as well, so the
continuation is kept in the session's saved tree state (`queuedInputs`), not
in the agent process: history lists it as a pending synthetic until the
transcript holds it, a retry answers with it instead of queueing it again, and
its delivery is reported when a turn of any later agent process takes it.
OmO hands that input to whatever branch is live when a turn takes it, so fork,
revert, unrevert and revert commit are refused while one is queued, as they are
while the session is busy. The send keeps the prompt admission cap until its turn takes the
message, and a deadline only while the agent is idle.
`continue_from_leaf` does not fit: it refuses any leaf but an assistant reply,
and after a Run the leaf is the command's `bashExecution` entry. A repeated
continuation id answers with the existing admission (OpenCode
`core/session/inbox.ts` `reconcile`), so two clients cannot run it twice.
Typed `!` commands keep the bash card.

### Event translation

| OpenCode (SSE `event`) | pi (stdout JSONL) |
|---|---|
| `message.updated` / `message.part.updated` | `message_update` (`assistantMessageEvent`: `text_delta` etc.) |
| `message.part.updated` (tool part) | `message_update` (`toolcall_start`/`toolcall_delta`/`toolcall_end`) + `turn_end` (`toolResults[]` by `toolCallId`) |
| `session.status` / `session.idle` | turn lifecycle events (`agent_start`/`agent_end`-family) |
| `permission.asked` | pi extension-UI sub-protocol (`extension_ui_request`/`extension_ui_response`); semantics differ, map conservatively |
| `session.error` | `extension_error`, RPC error responses |

V1 prompt bodies retain supported text, file, and agent parts. Inline image
data becomes native image input, inline text files become prompt text, and
agent mentions become `@name` text. Other inline attachments (PDF, archives...)
are saved under `<state dir>/attachments/<sha256>/<filename>` (mode `0600`)
and reach the agent as a `{filename, mime, url}` file reference, like a
workspace file, so its own tools can read them. The path is content-addressed,
so re-deriving the prompt when history binds it yields the same text. Slash-command file parts use the same adaptation. V1 `delivery`
defaults to `steer` and can select `queue`, which maps to native
`streamingBehavior: followUp`.

For text and reasoning, the adapter emits the v1 `message.part.delta` before
the authoritative `message.part.updated` snapshot; the snapshot does not
repeat the append delta. This preserves a single append in clients that also
replace their cached part from snapshots.

V2 failed steps publish usage and error data on `session.step.failed` with
`rawFinish: "error"`, followed by `session.execution.failed`. User
interruptions publish `session.execution.interrupted` with `reason: "user"`.
Successful executions use `session.execution.succeeded`; failed or interrupted
executions do not later publish a success terminal. These transitions are
translated in `src/v2.ts`.

A failed step OmO retries is not shown as failed: OmO ends the run with
`agent_end` `willRetry: true` (senpi 2026.11.23 `core/agent-session.js`
`_willRetryAfterAgentEnd`), and a retry on the same model reports its own
outcome. The translator holds the failed step until OmO says how it retries:
`auto_retry_start` or the retry's next step completes it without its error,
and if the session settles first (`agent_idle`; a fallback that found no model
emits `retry_fallback_exhausted` and nothing else) it ends failed. A v2 step
ends once (`finalizeStep`), so it cannot end clean first and fail later. OmO
can compact before it decides whether to retry (`_runPrePromptCompaction`), so
a compaction leaves the failed step held, and a same-model retry after it stays
hidden like one without; v2 announces no summary row as a step, so the held
step stays open across the compaction.

OmO's model fallback is the other kind of retry: it answers a refusal or a
provider failure by switching to the next model of its chain and retrying
(`core/retry-fallback/controller.js` `applyCandidate`, which emits
`retry_fallback_applied {from, to, reason}` after the switch and before the
retry). The shipped chain for Claude Opus 5.5 leads to Claude Fable 5.2
(`core/retry-fallback/settings.js`), so a refused prompt ended as a Fable error
with no trace of the refusal or the switch (2026-12-08). OpenChamber 2.9 shows
no error on a reply another reply follows (`components/chat/ChatMessage.tsx`
`isFollowedByAssistant`), so the failed step ends failed and a row follows it
(`msg_fallback_<failed id>`, one text part): the failure and "OmO switched from
<from> to <to> and retried." A failure here is a reply that ends OmO's turn
(`shouldTerminateAssistantTurn`): an error, an abort, or a refusal that stopped
on a tool call (`stopDetails.type`). OmO retries nothing after a user's Stop
(`_willRetryAfterAgentEnd`), so a fallback after an abort proves the provider
stopped it; a transport timeout can arrive untagged (pi-ai `utils/retry.js`). A
refused reply's tools never run, so its cards end as soon as it ends. A rung
that only changes the thinking level keeps the model and is a same-model
retry. History rebuilds the row from the `model_change` entry OmO
stores with `reason: "fallback"` and `originalProvider`/`originalModelId`,
after that turn's failed reply, past rows such as a compaction OmO made for the
switch. OmO stores `duringTurn` only when true (`core/session-manager.js`
`appendModelChange`), so a switch without it, such as one before a prompt,
names no reply. The row
keeps its id across a restart and is never bound to a native entry
(`bindOrdinaryEntry`). Its failure text is what OmO reported: live, OmO can
reword an account limit it stores in the provider's words.

Each reply carries the thinking level it ran at as OpenCode's
`AssistantMessage.variant`, which v2 sends as the reply's `model.variant` in the
message list and in `session.step.started`. OpenChamber 2.10.1 takes the turn
footer's effort from it (`components/chat/engine/native/assistant/assistantMessage.tsx`:
the reply's own level, then the first reply of the turn that has one, then
"Default"), and a subagent row's effort from the child's last reply when the
child record has no model (`components/chat/work-status/useSubagentRows.ts`
`readLastAssistantIdentity`). OmO stamps every finished reply with the level its
request was sent with, `"off"` for none (senpi 2026.12.13, the engine of omo-ai
5.1.111: `dist/bundle/chunks/session-worker.js`,
`Object.assign(await response.result(), {thinkingLevel: reasoning ?? "off"})`),
on `message_end` and the stored entry but not on `message_start`
(`test/fixtures/omo-rpc/run1.jsonl`). That level can differ from the selection:
OmO sends its reasoning baseline when it has one, and clamps to the model. So
history reads the stamp, and a live reply takes it when it ends. The
`session.step.started` frame goes out before that, with the level the adapter
last applied or read with `get_state` (a prompt's selection, a model switch, a
fork), and v2 has no frame that changes a step's model afterwards. A file
without stamps falls back to the last `thinking_level_change` entry before the
reply. OmO writes one next to the opening `model_change` of a new session file,
and when it opens a file that has none (`dist/bundle/chunks/chunk-B5WEUWZO.js`,
`appendThinkingLevelChange` after `appendModelChange`; seen in a main and a child
file, both checked 2026-12-17). A child with no transcript takes the level OmO
resolved for the task, `resolved_model.variant` in its task result
(`test/fixtures/omo-tools/task.json`), on its one reply. A background result
takes the session's level, and an agent-stop notice that of the reply it
interrupted, as a turn can end on either. A row whose level is unknown says
"default", as OpenCode does (`test/fixtures/mitm-v232/resource-schemas.json`).
The adapter does not follow OmO's `thinking_level_changed` event, so a level OmO
changes on its own shows on a live step only after a reload.

When the RPC process exits during a turn, the adapter finalizes streaming text,
reasoning, and tool parts before publishing the session error and idle status.
This prevents cards from remaining in a running state after process exit
(`src/sessions.ts`, `src/pi-event-translation.ts`).

The v1 asynchronous prompt route keeps its HTTP 204 contract. If prompt submission
rejects, including a registry write before RPC dispatch, it emits `session.error`
and appends an assistant error message to canonical session history. The error
name and message are available through both SSE and the message GET route; a
failed disk write does not depend on another successful disk write to report
the failure. These adapter-authored error cards have the in-memory retention
described above, not restart durability.

### Shutdown ownership

The connector owns its per-session RPC process groups. It also owns detached
task-host shards for parent sessions it **created**, including forks. It does
not claim task hosts for sessions discovered/restored from another OmO client.
The registry saves `connectorOwned: true` for new sessions and forks so this
ownership survives connector restart. Unmarked legacy/discovered sessions are
not retroactively claimed.
Created session IDs remain tracked after removal or idle reaping, so their
private hosts are still covered by final connector shutdown.

This is a split ownership decision based on the installed OmO implementation
inspected on October 13, 2026:

- `omo-ai/plugin/extensions/omo-task.js`, bundled functions `P2`, `A2`, `nI`
  and `bq`: a root task shard is `p-<key>.sock`, where `key` is the first
  16 hex characters of SHA-256 of `"p:" + parentSessionId`. Nested children
  inherit `shard_key` and attach to that same parent tree. Independent parent
  sessions get different shards, even within one project. The sidecar records
  `owner_session_id`, `owner_session_file` and participating task stores.
- `@code-yeongyu/senpi/dist/modes/rpc/host-ensure-start.js:51-64` detaches
  the supervisor. `host-lifecycle.js:362-393` spawns its engine without
  detaching it again; both therefore belong to the supervisor's process group.
  `host-lifecycle-policy.js:1-7` defines the default 15-minute idle window.
  The general host mechanism can serve multiple clients; that alone does not
  make a connector-created parent shard shared with unrelated parent sessions.
- `omo-ai/plugin/runtime/lsp-daemon/dist/paths.js:43-66` keys the LSP
  endpoint by HOME (or its explicit daemon-directory override) and package
  version, not by a session or project. `request-routing.js:12-29,70-81`
  supplies per-request context to the same daemon.
  `ensure-daemon.js:22-36,100-122` probes/reuses it and detaches only on
  startup. Killing it would interrupt other OmO sessions/projects.
  `daemon-server.js:11-15,74-89` actually specifies **30 idle minutes**,
  with connections and LSP clients preventing expiry. It is not the task
  supervisor's 15-minute policy. `index.js:565-582` also detaches the daemon's
  language servers; their observed parent ancestry, not just one process group,
  establishes that they belong to the same shared LSP infrastructure.

After its RPC groups stop, the connector finds private supervisors by the
exact shard basename derived from a newly created session ID plus that
session's working directory. It requires a detached group leader and records
Linux PID start times before signalling that group. Shutdown subscribes to
member death, sends SIGTERM, and escalates after five seconds with a ten-second
deadline. It refuses to signal any observed member of `openchamber.service`.
No broad command-line kill is used. The real-process regression proves that a
different session's supervisor and engine in the same directory stay alive.
Linux `/proc` and GNU `tail --pid` are required for this deployment's teardown.

The smoke assertion runs **before any harness termination**. Surviving RPC
groups, private task hosts and unknown processes fail immediately. Only the
shared LSP daemon and its observed descendants, outside recorded RPC groups, are reported as
`NON-CONNECTOR OmO-owned, outside connector scope`, with PID and command line.
That report is not evidence of connector teardown. The harness later cleans
its private HOME's helpers in its separate `finally` cleanup; cleanup can
never turn a failed shutdown assertion into a PASS.

The adapter is the one process whose death stops every session: OmO
exits when its RPC pipes close, and a DAG lives in the parent session's
agent. On Linux each spawned agent's `oom_score_adj` is therefore raised to
the adapter's own plus 300 (capped at 1000). Agents, their tools and the task
hosts they start inherit it, so the kernel OOM killer and earlyoom take a
workload first. On 2026-10-27, eight parallel exec/verify lanes running vitest
and tsc pushed a 16 GB WSL host under earlyoom's limits; every process in
`openchamber.service` shared `oom_score_adj=200`, earlyoom avoids `bun` (the
agents) but not `node`, and it SIGTERMed then SIGKILLed the adapter at 589 MiB,
taking the DAG's driving agent and its unfinished children with it.

### Interrupt waits for the turn to stop

A plain `abort` is answered on dispatch, before the turn stops: senpi
`dist/modes/rpc/effect-commands.js` `runAbort` waits only when the command
carries `awaitIdle` (or `clearQueue`), up to `graceMs` (default 10 s, max
60 s, `abort-grace.js`). A 2026-11-22 probe (`omo --mode rpc --no-session`,
one prompt, abort after `turn_start`) saw the plain answer at 1445 ms and
`agent_idle` at 1554 ms; with `awaitIdle: true`, `agent_idle` and then the
answer both arrived at 4122 ms.

OpenChamber 2.x reverts a running session by interrupting it and staging the
revert as soon as the interrupt answers (`session-actions.ts`
`revertToMessage`). With a plain abort the stage met a session still marked
busy and was refused with 400, so the revert never happened. The connector
therefore sends `abort` with `awaitIdle: true`, which asks OmO to answer only
once the run has stopped. That narrows the window but does not close it: native
`agent_idle` was seen after the answer, 7 ms after the interrupt was sent, and a
revert sent right after an answer, even one whose receipt says `idle: true`,
can still meet a session marked busy and get 400 (review of PR #116, on v2.0.24
and v2.1 alike).

### User shell cancellation and extension commands

The installed OmO RPC exposes two different abort commands. `abort` acknowledges
an agent-turn interruption but does not stop a user `bash` RPC. `abort_bash`
aborts the active user-shell execution. Probes on 2026-10-13 with
`omo --mode rpc --no-session --model anthropic/claude-haiku-4-5` observed:

- `abort` returned `{success: true}` while the same OS `sleep 600` process
  remained alive and the bash request remained unanswered.
- In a separate probe, `abort_bash` returned `{success: true}` and the pending
  bash returned `{output: "", cancelled: true, truncated: false}` within
  10 milliseconds. Both observed sleep PIDs were gone after `abort_bash`.
  A cancelled result can omit `exitCode`; the adapter normalizes it to `null`.

2026-12-03: Stop on a running user `!` shell sends the turn's `abort`
(`awaitIdle`), then `abort_bash`, then cancels the pending approvals and task
calls (`src/sessions.ts` `abort`, unchanged since v2.0.24). While the shell is
still running it holds the conversation queue, so no later turn starts before
that cleanup. If the shell ends on its own while the abort answer is delayed,
a newer command can start first, and the old Stop's cleanup then cancels that
command's form (seen on v2.0.24 and v2.1 alike; a follow-up).
Known issue: when only a user shell ran, OmO answers the abort without
`agent_idle` (native pi probe with extensions off), so the interrupt flag stays
set and the next turn is reported interrupted. Review of PR #116 tried four ways
to clear it (judging before the abort, by an active run, by an open run, and
only after a shell) and dropped each: every one mislabelled some stopped turn,
continuation or extension command as succeeded. Sending `abort_bash` first was
also tried and dropped: it let the next turn start before Stop's cleanup, which
cancelled that turn's permission requests.

The connector dispatches `abort_bash` for an active shell once the turn's
`abort` has answered (above), releases its correlated bash waiter immediately, and emits an error
tool state with `metadata.cancelled: true` and `Command cancelled`. The composer
returns to idle without waiting for the 60-second transport deadline. Removing
the correlation and its timeout prevents a late response from completing or
duplicating the cancelled card, reloading history, or changing a resumed turn.
The same abort signal covers the follow-up history and navigation RPCs, so
Stop also releases a shell whose bash result arrived but whose history refresh
is still pending. Aborted refresh replies are discarded before history mutation.
The adapter dispatch is not itself proof that an arbitrary remote shell has
stopped; the real local OmO probe and manual QA check the OS process as well.

Print-only extension commands do not necessarily emit `agent_start` or
`agent_end`. The real `get_commands` catalog includes `/ttsr`, which reports
its status through `extension_ui_request {method: "notify"}` and returns
`prompt {success: true, data: {disposition: "handled"}}`. The connector renders
notifications received during a slash invocation as assistant text and treats
that handled response as completion, returning the session to idle. Prompts
that start an agent turn still use the agent lifecycle events for completion.

OmO sends the notification before it answers the prompt RPC, and OpenChamber
2.x orders a transcript by creation time (`sync/message-ordering.ts`), taking
the command's from `session.inbox.enqueued` / `delivered` and breaking a
same-millisecond tie on the random id. Those two frames carry the command's
admission time, and its notices are created at least 1 ms after it, so
`/loop stop` renders above its output (reported 2026-11-18).

This is a connector-only mapping of the installed OmO protocol, not a change
to OmO or its settings.

### Background monitors (historical child-session projection)

The original OpenChamber 1.24 integration had no surface for an agent's background watches, but it
already lists child sessions under Subagents and gives each sidebar row a live
dot. For v1 clients the connector therefore shows each OmO terminal monitor as
a read-only child session of the session that started it: `busy` while the watch is live, `idle`
once it ends. Its transcript is one `bash` tool card holding the watched
command, the filter, the event count and how the watch ended. The parent
session's own status is untouched, so the composer, queued messages, fork and
revert keep working while a watch waits. A live watch does keep the parent's
agent process out of idle eviction (`ANTECHAMBER_IDLE_TIMEOUT_MS`), because
evicting it would stop the watch.

Detached eval cells get the same protection: evicting the agent process kills
every cell still running in its kernels. senpi-codemode publishes them as a
`wake_source_state` extension event with `source: "senpi-codemode"` and
`activeCount`, and the connector keeps the session out of idle eviction while
any wake source it has seen over RPC reports a non-zero count. The snapshot
that drops the count to zero is itself an agent event, so the idle window
restarts when the last cell settles. The agent process exiting clears every
wake source, so a dead agent cannot pin a revived session.

Background terminal sessions (`bash` with `run_in_background`, or a command
that auto-detached) are protected too. They are owned by the agent process (its
PTY closes when it exits), so eviction kills them, and their exit
notification, which would have woken the session, never arrives. Their wake
source is bus-only, so the connector reads the terminal manifest (see the OmO
Work section below) instead, and it keeps the session out of idle eviction
while an entry's recorded `runtime.pid` is alive and its `startedAtMs` is not
before the current agent process was spawned. An entry without `runtime` does
not count, matching OmO's own restore check. Entries from an earlier process
do not count either: a crashed or evicted agent never records their exit, and
the pid may since belong to an unrelated process (OmO's own check also
compares process start time and argv). After a fork, the shell moves to the
child's manifest only on OmO's next background change, so until then the
child is not protected. Observed on October 24, 2026: a CI poller started as
`bash_1` was reaped 15 minutes after the turn ended, and the next prompt found
`No terminal session found with id: bash_1`.

Evidence, from the installed `@code-yeongyu/senpi` runtime bundle
(`dist/bundle/chunks/chunk-NNQ7DPUD.js`) inspected on October 24, 2026:
`recordBackgroundStart(id, command, startedAtMs, runtime)` and
`recordBackgroundExit(id)` rewrite the manifest, and `defaultBackgroundAlive`
treats `runtime === undefined` as not alive.

Evidence, from the installed `@code-yeongyu/senpi-codemode` 2026.10.19-2
package inspected on October 23, 2026:

- `src/index.ts` (`emitWakeSourceState`) sends
  `pi.rpc.emit("wake_source_state", state)` alongside the in-process bus.
- `src/extension/wake-source-state.ts` documents the contract: a full
  per-source snapshot on every liveness transition and once on
  `session_start`, so a revived session reports its cells again.
- Other wake sources (background tasks, omo-dag runs, team members, and the
  terminal extension's own `terminal-monitors` source) publish on the
  in-process bus only and never reach the connector; terminal monitors are
  covered by `terminal_monitor_state` above.

Evidence, from the installed `@code-yeongyu/senpi` bundle inspected on
October 15, 2026:

- `core/extensions/builtin/terminal/extension-state.js` (`bundleSinks`) sends
  `pi.rpc.emit("terminal_monitor_state", {activeCount, monitors})` on every
  monitor change and fire, and `pi.rpc.emit("terminal_monitor_ended", event)`
  when one ends. `session-bundle.js` (`bind`) re-publishes the snapshot when
  the terminal bundle binds, so a revived session reports its restored
  persistent watches again.
- `modes/rpc/connection-handler.js` forwards those as
  `{type: "extension_event", name, data}` only to clients that advertise the
  `extension_events` capability, which the connector now does.
- `core/extensions/builtin/monitor-state-event.js` defines the ended reasons
  `exit`, `timeout`, `killed` and `disposed`.
- Background bash sessions (`terminal-background-sessions`) are published
  only on OmO's in-process event bus, not over RPC, so they are not shown yet.

Monitor child sessions live only in memory, like adapter-authored cards. A
watch the user deletes is not recreated by a later snapshot. When the agent
process exits, its watches are marked ended.

OpenChamber 2.x clients do not see these children: `/api/session`,
`/api/session/active` and the `/api/event` stream leave them out, and the
watches are reported as OpenCode shells instead (next section). The
`/api/global/event/ws` socket retains its existing frame contract conservatively.
The unprefixed v1 HTTP and SSE routes are retired; supported frontends start
at OpenChamber 2.3.2. Monitor data still feeds the OmO Work section and the
OpenCode shell projection.

### OmO background work as OpenCode shells

OmO's main agent ends its turn while monitors, detached eval cells and
background terminal sessions keep running, and each of them wakes it again.
OpenChamber 2.x already models that pause for OpenCode's own background
commands: an idle session with a running shell keeps its turn open, reads as
"Background command" in the sidebar, tabs and switcher, holds its turn timer,
and lists the commands above the composer with their output and a Stop button.
Running shells do not hold queued messages (only running subagents do), so a
user message still reaches OmO at once. `omo-shells.ts` reports OmO's work
through that contract, from the same sources idle eviction and OmO Work use.

Evidence, from OpenChamber 2.5.2 (`packages/ui`) read on October 27, 2026, and
replayed against its own sync code with antechamber-shaped envelopes:

- `sync/global-session-status.ts` (`useSessionTurnActivity`) resolves a
  session's activity to `running`, `workflow`, `subagent` or `shell`; `shell`
  comes from `sync/background-shells.ts`.
- That index is filled by `GET /api/shell` (directory bootstrap and stream
  reconnects) and the `shell.created` / `shell.exited` / `shell.deleted`
  events; `lib/opencode/background-shell.ts` (`runningShellFromWire`) ignores a
  shell without `metadata.sessionID`.
- A shell first seen on the event stream counts as background (and appears in
  the list above the composer) only once a tool call settles with
  `metadata: {status: "running", shellID}`; one first seen in a list read always
  counts, but a list read keeps what the stream said about a shell it already
  holds (`replaceDirectoryShells`). A `shell` card with that metadata is drawn from the shell: live
  output from `GET /api/shell/{id}/output`, a Stop button, then its result.
- Stop posts a synthetic note carrying `openchamberShellCancellation` and only
  then calls `DELETE /api/shell/{id}`; nothing is removed when the note fails.
- `@opencode/client` 2.1.4 returns each response body as is, and
  `readShellOutput` reads `.data`: single-shell and output answers are
  `{location, data}` like the list.
- `@opencode/schema` 2.1.4 `shell.js`: ids start with `sh_`; `Info` is
  `{id, status, command, cwd, shell, file, pid?, exit?, signal?, metadata,
  time: {started, completed?}}`; `Output` is `{output, cursor, size,
  truncated}` over an append-only byte stream.

Identity and sources:

- Monitors (`terminal_monitor_state`) and background terminal sessions (the
  terminal manifest) share OmO's `bash_N` numbering, which restarts with each
  agent process, so both are `sh_t<agent start, base 36>_<bash_N>`. Manifest
  entries follow the idle-eviction rule: a live `runtime.pid` and a start no
  earlier than the current agent process.
- Detached eval cells (the codemode wake source) are `sh_e_<cellId>`; a cell id
  is the id of the eval call that started it.
- The bridge reconciles a session after monitor and wake-source snapshots, tool
  results, turn and run ends, and custom messages (OmO's background-finished
  notifications), and before answering `GET /api/shell`. The manifest has no
  RPC event, so a background session started by a detached cell after its own
  result appears at the next of those. When the agent process exits, when
  antechamber disposes it (`lifecycle.dormant`: idle eviction, a failed tree
  refresh, which unwires the exit handler first), or when the session is
  removed, every shell it ran ends as `killed`.
- End status: a watch's ended reason and exit code; a stopped eval cell is
  `killed`; OmO's finished notification gives a background session's status
  and exit code ("bash_3 finished: killed (exit code 137)") and a cell's
  outcome (a failed cell reads as exit 1) when it arrives before the work
  disappears, else the shell ends `exited`.

Cards: a card that leaves work running (`background-results.ts`) records the
shell it stands for, `backgroundShellID`: the detached cell itself, else the
first background session it launched. A `monitor` call records its watch from
`details.bash_id` (`terminal/tools/monitor.js`, `textResult("Monitor started
with ID: ...", {details: {monitor_id, bash_id, monitor: true}})`), and a
monitor started inside eval records it on its nested card. On v2 such a card
settles at once, as OpenCode settles a call it moved to the background, with
`{status: "running", shellID}` in its metadata; v1 keeps the card running
until the work reports finishing. When it does, v2 re-announces the card as a
plain completed one. Work with no card (a watch a revived agent restored, or a
second background session from the same cell) still keeps the turn open, but
reaches the list above the composer only once OpenChamber is reloaded and reads
it from `GET /api/shell` first. A history rebuilt from the session file
(revert, fork, compaction, revival) settles every waiting card, so its cards
lose the link the same way.

Output: each shell keeps an append-only log. A watch's log is its command and
filter, then each matched line once: lines are counted as OmO sends them, so
the 200 the watch keeps never repeat. An eval cell's log follows
`eval_cells.peek`, which returns at most a 64 KiB tail, continuing where the
new tail's start matches the known end. Pages end on a character boundary. Background
terminal sessions have no output OmO exposes over RPC; their output is a
one-line notice.

Stop: only eval cells (`eval_cells.stop`). The terminal extension registers no
RPC request to stop a monitor or a background session, so `DELETE` answers 400
and the stop note naming one is refused before it reaches the agent.

### OmO Work status section

The OmO Work part of `extensions/antechamber` is an OpenChamber 2.x Work Status section
(`contributes.statusSection`) for the session's work OpenChamber has no surface
for: the todo list, the goal continuation timer and other wake sources.
Monitors, eval cells and background terminal sessions are OpenChamber's own
background commands (previous section), so the section no longer lists them;
the snapshot still carries them for extension versions installed before. Its local
service reads `<state dir>/run/<pid>.json`, which `serve` writes with a random
`token` (file 0600, directory 0700), and calls
`/antechamber/work-status/<session>` with that bearer token. The token opens
only `/antechamber/work-status` routes, so the service never needs the OpenCode server
password, which OpenChamber does not pass to extension services.

`work-status.ts` builds the snapshot from these sources, read in the installed
`omo-ai` 5.1.33 / `@code-yeongyu/senpi` 2026.10.13 bundles on October 20,
2026:

- Todo phases: the `senpi.todo-state` entries the todo bridge already follows,
  kept with their phase grouping.
- Monitors: the `terminal_monitor_state` / `terminal_monitor_ended` events
  above, with the latest matched lines.
- Detached eval cells: senpi-codemode publishes
  `wake_source_state {source: "senpi-codemode", activeCount, items}` over RPC
  (`senpi-codemode/src/index.ts`, `emitWakeSourceState`) and answers
  `eval_cells.list`, `eval_cells.peek` and `eval_cells.stop`
  (`src/extension/eval-cells-rpc.ts`). The list is cached for one second per
  session; without it (no codemode, or a dormant agent) the wake-source items
  are shown as running cells.
- Background terminal sessions: their wake source is bus-only
  (`terminal/extension-state.js`, `onBackgroundState`), but the terminal
  manifest `<session dir>/extensions/terminal/<encoded session id>.json` is
  rewritten on every start and exit (`terminal/terminal-manifest.js`). Entries
  whose recorded `runtime.pid` is gone are dropped, since a crashed agent
  leaves them behind.
- Goal continuation: `goal_continuation_timer_state {armed, kind, dueAtMs}`
  and `goal_continuation_scheduled {wakeSources}` events
  (`goal/monitor-continuation.js`), and the `goal_continuation_fire_now`
  extension request (`goal/rpc-wait-surface.js`).

Not available over RPC, so not shown or not actionable: continuation holds
(loop guard publishes `continuation_hold_state` on the in-process bus only),
and stopping a monitor or a background session (the terminal extension
registers no RPC request for it).

### Subagent lifecycle

OmO owns every task's lifecycle; the connector only shows it. A child session
is `busy` while OmO reports its task running and `idle` once OmO reports an
end. The connector never decides a task ended on its own: aborting the parent's
turn or losing the parent's agent process ends the parent's task cards that
have no running child, and leaves the children to OmO.

Evidence, from the installed `omo-ai` 5.1.33 plugin
(`plugin/extensions/omo-task.js`, minified, cited by bundled function name)
inspected on October 19, 2026:

- `W6` sends `pi.rpc.emit("omo.task.updated", {parent_session_id, tasks,
  truncated_tasks?})`: a replacement snapshot of the parent's tasks (status,
  residency, `updated_at`, final response or error), on attach after
  `session_start` reconciles detached workers and on every task store change.
  It reaches clients that advertise `extension_events`. The snapshot is capped
  at 256 tasks, so a task missing from it is unknown, not ended.
- A `run_in_background` spawn returns before the foreground wait whose abort
  handler calls `cancelTask(..., "parent turn aborted")` (`UZ` and the batch
  waits), so a parent abort cancels only tasks the turn was still waiting on.
- On parent shutdown, shared-host workers detach (`rpc_detached`) and keep
  running (`DK`, `jK`); a revived parent reattaches them before publishing.
- On parent shutdown, in-process workers are stopped and their record stays
  `running` with residency `persisted_only` until the revived parent
  reconciles it; the connector shows such a child idle.
- Task records bump `updated_at` only on record mutations (spawn, steer,
  residency changes, end), so it is no heartbeat: a long task keeps its spawn
  time. Snapshots repeat every row about 150 ms after any task's progress
  event, so the connector applies a row only when its lifecycle fields change,
  ignores `live_progress`, and keeps a full `final_response`/`error_message`
  over a copy OmO cut to 32,000 characters (`*_truncated`).

The connector merges task state from records, snapshots, wake messages and
tool results. It drops an update older than the one it holds, and a running
state no newer than a terminal one OmO already reported. Versions up to 0.2.33
synthesized `cancelled` on abort and compared records against the archive's
modification time, which hid long tasks for good; such a persisted state has
no terminal time and is replaced by the next running record or snapshot.

Because stopping the parent's turn no longer ends its background subagents,
fork and revert stay refused while one runs, with an error that says so;
wait for the subagent, or cancel it from the parent session.

On the v2 API a background task (`run_in_background: true`) is OpenCode's
background `subagent` call. pi ends the step that spawned it before the child
finishes, and OpenChamber 2.5.3 marks a running tool under a completed message
`error: "Interrupted"` (`packages/ui/src/sync/materialization.ts`
`finalizeActiveToolsInCompletedMessage`). It follows a call past its step only
when the call settled with `{status: "running", sessionID}` in its metadata
(`lib/opencode/subagent-run.ts` `readBackgroundSubagentChildID`). The row then
shows as running while that child session is busy, and is finished by a
`session.synthetic` report carrying `metadata.source: "subagent"`
(`readSubagentRun`). The live `session.synthetic` report is mirrored into the
message history: since #113, `GET /api/session/:id/message` inserts each
finished background subagent's report at its position via
`subagentReportMessage` (`src/v2.ts`, built in `src/routes-v2-messages.ts`), so
a reload rebuilds the finished card instead of rendering it only from output.
If a report lands just before
the user's next prompt, OpenChamber can name it as the cut of a revert or fork of
that prompt, and the connector refuses that unknown boundary. The row's Stop
button first sends a cancellation note to `/synthetic`, which the connector
refuses with 400, because OmO has no RPC to stop a task. OpenChamber then
reports that the stop failed and interrupts nothing.

### MCP status and authorization

OpenChamber scopes MCP calls by directory, while OmO owns MCP per session
process. The connector answers them from the most recently used session in the
directory that has a running agent, else from a live session elsewhere, else
from a short-lived `--no-session` agent started for the read and stopped again
(its answer is shared for 30 seconds). A new chat, a project whose sessions are
all dormant and a just-started adapter therefore still list the servers. It
never revives a dormant session for MCP, and a status read does not itself
refresh the idle timer (only agent events do).

Answers change as agents come and go, because a running agent is preferred over
the inventory read. Whenever an agent starts, stops or announces
`loaded_surfaces_changed`, the connector drops the cached inventory and sends
`mcp.status.changed` (with no server name) to every directory whose MCP status a
client has read; OpenChamber holds its status per directory and re-reads only
those it already holds. One announcement covers a startup burst.
A sign-in in a directory without a running agent runs in an agent started with
`--no-session` for that flow alone. That agent holds OmO's pending state, so it
lives until the flow completes, fails, is cancelled or expires (10 minutes), and
stops with the server. Evidence below is from the
installed `@code-yeongyu/senpi` 2026.10.13 bundle (omo-ai 5.1.33); it is covered
by the hermetic fixture `test/fixtures/mcp-omo.mjs`, not by a dated live probe.

- `get_loaded_surfaces` returns `mcpServers: [{name, toolCount, status,
  authStatus}]` (`dist/modes/rpc/rpc-types.d.ts`, `connection-handler.js`). The
  status is the connection state or the config state (`idle`, `connected`,
  `needs_auth`, `disabled`, `untrusted`, ...). Lazy `idle` servers are usable and
  map to OpenCode `connected`. An OAuth server with `authStatus: "notLoggedIn"`
  that is not connected maps to `needs_auth`.
- No MCP RPC exists for authorization. The `/mcp` extension command
  (`core/extensions/builtin/mcp/commands.js`, `auth/commands-auth.js`) runs the
  interactive flow when the runner has a UI context, which RPC mode does. It
  binds a `127.0.0.1` loopback listener, launches the browser with `xdg-open`
  (or `open`), and records the URL as `appendEntry("mcp-auth", "Open this URL to
  authorize <name>:\n<url>")`. That append is published as an `entry_appended`
  event. OmO then exchanges the code itself, reconnects the server and
  reattaches MCP tools to the session. The listener gives up after 5 minutes.
- An extension command dispatched by `prompt` runs before the turn gate
  (`core/agent-session.js` `_prompt`). It does not create a user message or
  an LLM turn, and without a `clientMessageId` it writes no admission entry
  (`modes/rpc/client-admissions.js`). The `prompt` response arrives only after
  the handler returns, so the connector gives it a 10-minute transport budget.
  It sends the command outside the conversation queue and holds the session
  active so the reaper cannot stop the listener. Before sending, it looks the
  command up in `get_commands`, so a missing command can never reach the model as
  prompt text. An extension that registers its own `mcp` (such as
  `pi-mcp-adapter`) makes OmO list the builtin under a suffixed name (`mcp:1`)
  and reject a bare `/mcp`, so the connector picks the extension command whose
  `sourceInfo.path` is `<builtin:mcp>`, falling back to `mcp` for builds without
  `sourceInfo`. Handler failures arrive as `notify` errors.
- The `mcp-auth` entries persist in the session JSONL as custom entries. They
  are not LLM context, and history rebuilding does not render them.
- The headless pair documented in `docs/mcp.md` ("Auth") is `/mcp auth-start
  <name>` followed by `/mcp auth-complete <name> <redirect-url>`. `auth-start`
  opens no listener and no browser. Its authorization request carries
  `redirect_uri` (the `mcp.oauthCallbackUrl` setting, else
  `http://127.0.0.1:0/callback`) and a single-use `state` that only the same
  process can consume (`auth/oauth.js` `completeAuthorization`, `consumeState`).
  `/mcp auth` parks the same pending state, instead of listening, when
  `mcp.oauthCallbackUrl` is set (`auth/callback.js` `openCallbackChannel`).
  OpenChamber sends only the bare `code`, so the connector rebuilds
  `redirect_uri?code=…&state=…` from the authorization URL it saw. It runs
  `auth-complete` in the session that started the flow, and drops the attempt
  if that session's agent changed or 10 minutes have passed.
- A code that arrives while `/mcp auth` is still waiting on its loopback
  listener is delivered to that listener as the browser's redirect would be.
  The connector always runs on the same host as its agent. This covers a
  browser that cannot reach the loopback port: the user pastes the failed
  redirect URL or its code instead. OmO validates the state, and a rejected
  redirect is reported without waiting for the listener to time out.
- OpenChamber 2.x has no MCP auth routes. It signs in through `mcp_*`
  integrations (`IntegrationInfo` with `metadata.source: "mcp"`) and the attempt
  protocol `connect/oauth`, `connect/oauth/{attemptID}`, `.../complete`. The
  connector serves these with `auth-start` (`mode: "code"`, so the UI shows its
  paste box) and `auth-complete`. Providers settings already hide `mcp_*`
  integrations. A completed sign-in emits `mcp.status.changed`, which makes
  OpenChamber re-read `/api/mcp`.

Limitations: one-click `/mcp auth` needs a browser that can reach OmO's
loopback port; otherwise the user pastes the code. Point `mcp.oauthCallbackUrl`
at OpenChamber's `/mcp/oauth/callback` to complete remote sign-ins without
pasting. When OpenChamber opens the URL itself and OmO's `xdg-open` also
works, two tabs may open. OpenChamber 2.3.2 shows the sign-in only on the MCP
settings page, and that page lists servers from OpenCode config files, so
servers defined only in OmO get status there but no sign-in button. Tokens are
stored globally, so after a sign-in the connector sends `/mcp reconnect {name}`
to every other live session; their status updates once that reconnect finishes.

### Capability gaps to decide explicitly

- **Permissions/questions**: OpenCode has permission prompts and elicitation;
  pi handles interactive prompts through its extension-UI protocol. The
  adapter must map or auto-resolve these deterministically.
- **Todos / file diffs**: OpenCode exposes todo and file-diff state that
  OpenChamber renders. pi emits tool-call events; the adapter reconstructs
  file-change state from edit/write tool calls.
- **Models/providers**: OpenCode `/provider` and `/config` endpoints vs pi's
  `get_available_models` / `set_model`. Adapter translates at the boundary.
- **Compaction**: pi `compact` / `set_auto_compaction` ↔ OpenCode
  `session.summarize`.

## Reference sources

Upstream repos are shallow-cloned into `reference/` (gitignored) for local
inspection:

- `reference/openchamber`: https://github.com/openchamber/openchamber
- `reference/pi-mono`: https://github.com/badlogic/pi-mono
