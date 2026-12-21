import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { loadCatalog } from "../src/catalog.js";
import { SessionManager } from "../src/sessions.js";
import { SessionStore } from "../src/session-store.js";
import { AdapterServer } from "../src/server.js";
import { systemClock } from "../src/lifecycle.js";
import type { OCModelRef } from "../src/types.js";
import { compactSession } from "../src/session-commands.js";
import { toV2Message } from "../src/v2.js";
import { bugHarness } from "./bug-harness.js";

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "antechamber-thinking-"));
  const previous = { binary: process.env.ANTECHAMBER_PI_BINARY, state: process.env.ANTECHAMBER_STATE_DIR };
  process.env.ANTECHAMBER_PI_BINARY = resolve("test/fixtures/fake-omo.mjs");
  process.env.ANTECHAMBER_STATE_DIR = join(directory, "state");
  let time = 0;
  const manager = new SessionManager(() => undefined, new SessionStore(join(directory, "manager-state")), directory, {
    clock: { ...systemClock, now: () => time },
    idleTimeoutMs: 100,
  });
  t.after(async () => {
    await manager.disposeAll();
    if (previous.binary === undefined) delete process.env.ANTECHAMBER_PI_BINARY;
    else process.env.ANTECHAMBER_PI_BINARY = previous.binary;
    if (previous.state === undefined) delete process.env.ANTECHAMBER_STATE_DIR;
    else process.env.ANTECHAMBER_STATE_DIR = previous.state;
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    manager,
    expire: () => {
      time += 100;
    },
  };
}

async function state(manager: SessionManager, sessionID: string) {
  const result = await manager.sessionRpc<{ thinkingLevel: string; thinkingCalls: number; resumed: boolean }>(
    sessionID,
    { type: "get_state" },
  );
  assert.ok(result.success && result.data);
  return result.data;
}

test("catalog advertises only supported reasoning variants", async (t) => {
  const { directory } = setup(t);
  const catalog = await loadCatalog(directory);
  const models = catalog.providers[0]?.models;
  assert.ok(models);
  assert.deepEqual(Object.keys(models["fake-model"]?.variants ?? {}), ["off", "low", "medium", "high"]);
  assert.deepEqual(Object.keys(models.mapped?.variants ?? {}), ["low", "high"]);
  assert.equal(models.plain?.variants, undefined);
  assert.equal(models.unknown?.variants, undefined);
});

test("v2 model routes list each model's thinking levels", async (t) => {
  const { directory } = setup(t);
  const server = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  t.after(() => server.stop());
  await server.start();
  type Model = { id: string; variants: Array<{ id: string }> };
  const read = async <T>(path: string): Promise<T> => {
    const response = await fetch(server.url + path);
    assert.equal(response.status, 200);
    return ((await response.json()) as { data: T }).data;
  };
  // OpenChamber 2.x shows the effort picker only for ids in this array.
  const ids = (model: Model | undefined) => model?.variants.map((variant) => variant.id);
  const models = await read<Model[]>("/api/model");
  assert.deepEqual(ids(models.find((m) => m.id === "fake-model")), ["off", "low", "medium", "high"]);
  assert.deepEqual(ids(models.find((m) => m.id === "mapped")), ["low", "high"]);
  assert.deepEqual(ids(models.find((m) => m.id === "plain")), []);
  assert.deepEqual(ids(await read<Model>("/api/model/default")), ["off", "low", "medium", "high"]);
});

test("v2 session record follows the applied thinking level", async (t) => {
  const { directory } = setup(t);
  const server = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  t.after(() => server.stop());
  await server.start();
  const session = await server["sessions"].create(directory);
  // OpenChamber 2.x restores a reopened session's effort from this record and resends it.
  const recordAfter = async (model: { providerID: string; id: string; variant: string }) => {
    const selected = await fetch(`${server.url}/api/session/${session.id}/model`, {
      method: "POST",
      body: JSON.stringify({ model }),
    });
    assert.equal(selected.status, 204);
    const response = await fetch(`${server.url}/api/session/${session.id}`);
    assert.equal(response.status, 200);
    return ((await response.json()) as { data: { model?: unknown } }).data.model;
  };
  assert.deepEqual(await recordAfter({ providerID: "fake", id: "fake-model", variant: "low" }), {
    id: "fake-model",
    providerID: "fake",
    variant: "low",
  });
  assert.deepEqual(await recordAfter({ providerID: "fake", id: "mapped", variant: "high" }), {
    id: "mapped",
    providerID: "fake",
    variant: "high",
  });
});

test("a cold-restored v2 session record reports the model and level its file last ran with", async (t) => {
  const { directory } = setup(t);
  const first = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  let firstStopped = false;
  t.after(() => (firstStopped ? undefined : first.stop()));
  await first.start();
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const session = await first["sessions"].create(directory);
    const selected = await fetch(`${first.url}/api/session/${session.id}/model`, {
      method: "POST",
      body: JSON.stringify({ model: { providerID: "fake", id: "mapped", variant: "high" } }),
    });
    assert.equal(selected.status, 204);
    ids.push(session.id);
  }
  await first.stop();
  firstStopped = true;
  // A session that never ran through this adapter has no registry model; only its file records one.
  const registry = new SessionStore(join(directory, "state"));
  const secondEntry = registry.get(ids[1]!);
  assert.ok(secondEntry);
  const { model: _model, ...withoutModel } = secondEntry;
  registry.set(ids[1]!, withoutModel);

  const second = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  t.after(() => second.stop());
  await second.start();
  // OpenChamber 2.x restores a reopened session's effort from this record and resends it.
  const record = async (id: string) => {
    const response = await fetch(`${second.url}/api/session/${id}`);
    assert.equal(response.status, 200);
    return ((await response.json()) as { data: { model?: unknown } }).data.model;
  };
  for (const id of ids) assert.deepEqual(await record(id), { id: "mapped", providerID: "fake", variant: "high" });

  // Another OmO client continues the dormant session and changes the level; resending the old one would undo it.
  const firstEntry = registry.get(ids[0]!);
  assert.ok(firstEntry);
  const piPath = firstEntry.piPath;
  const lines = readFileSync(piPath, "utf8").trim().split("\n");
  const parentId = (JSON.parse(lines.at(-1)!) as { id: string }).id;
  const external = {
    type: "thinking_level_change",
    id: "external",
    parentId,
    timestamp: Date.now(),
    thinkingLevel: "low",
  };
  writeFileSync(piPath, `${[...lines, JSON.stringify(external)].join("\n")}\n`);
  assert.deepEqual(await record(ids[0]!), { id: "mapped", providerID: "fake", variant: "low" });
});

test("a revived session's v2 record reports the level OmO resumed with", async (t) => {
  const { directory } = setup(t);
  const first = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  let firstStopped = false;
  t.after(() => (firstStopped ? undefined : first.stop()));
  await first.start();
  const session = await first["sessions"].create(directory);
  await first.stop();
  firstStopped = true;

  const second = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  t.after(() => second.stop());
  await second.start();
  const record = async () => {
    const response = await fetch(`${second.url}/api/session/${session.id}`);
    assert.equal(response.status, 200);
    return ((await response.json()) as { data: { model?: unknown } }).data.model;
  };
  // The fake's file records no level, so the dormant record has none until OmO resumes the session.
  assert.deepEqual(await record(), { id: "fake-model", providerID: "fake", variant: "default" });
  await second["sessions"].prompt(session.id, "REVIVE");
  assert.deepEqual(await record(), { id: "fake-model", providerID: "fake", variant: "medium" });
});

test("a selected level sends one thinking command", async (t) => {
  const { directory, manager } = setup(t);
  const session = await manager.create(directory);
  const selection = { providerID: "fake", modelID: "fake-model", variant: "low" };
  await manager.setModel(session.id, selection);
  assert.equal((await state(manager, session.id)).thinkingLevel, "low");
  assert.equal((await state(manager, session.id)).thinkingCalls, 1);
});

test("unchanged level sends no thinking command", async (t) => {
  const { directory, manager } = setup(t);
  const session = await manager.create(directory);
  const selection = { providerID: "fake", modelID: "fake-model", variant: "medium" };
  await manager.setModel(session.id, selection);
  assert.equal((await state(manager, session.id)).thinkingCalls, 0);
});

test("repeated prompt selection skips a second thinking command", async (t) => {
  const { directory, manager } = setup(t);
  const session = await manager.create(directory);
  const selection = { providerID: "fake", modelID: "fake-model", variant: "high" };
  await manager.setModel(session.id, selection);
  await manager.prompt(session.id, "REPEAT_SELECTION", selection);
  assert.equal((await state(manager, session.id)).thinkingLevel, "high");
  assert.equal((await state(manager, session.id)).thinkingCalls, 1);
});

test("F2 B6 a later thinking selection cannot overtake a prompt's own selection", { timeout: 10_000 }, async (t) => {
  const { directory, manager } = setup(t);
  const session = await manager.create(directory);
  const managed = manager.get(session.id);
  assert.ok(managed?.pi && managed.piPath);
  const pi = managed.pi;
  const later = Promise.withResolvers<OCModelRef>();
  const selection = { providerID: "fake", modelID: "fake-model" };
  const overlap = (event: Record<string, unknown>): void => {
    if (event.type !== "thinking_level_changed" || event.level !== "low") return;
    pi.off("event", overlap);
    void manager.setModel(session.id, { ...selection, variant: "high" }).then(later.resolve, later.reject);
  };
  pi.onEvent(overlap);
  t.after(() => pi.off("event", overlap));
  // Subscribe before prompting. The real fixture event places the later
  // request between the low setter and its correlated state verification.
  const results = await Promise.allSettled([
    manager.prompt(session.id, "RACE_LOW", { ...selection, variant: "low" }),
    later.promise,
  ]);
  for (const result of results) {
    if (result.status === "rejected") assert.fail(String(result.reason));
  }
  await manager.prompt(session.id, "AFTER_HIGH");
  const entries: Array<{ message?: { role: string; thinkingLevel: string; content: Array<{ text: string }> } }> =
    readFileSync(managed.piPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const prompts = entries.flatMap((entry) => (entry.message?.role === "user" ? [entry.message] : []));
  assert.deepEqual(
    prompts.map((message) => [message.content[0]?.text, message.thinkingLevel]),
    [
      ["RACE_LOW", "low"],
      ["AFTER_HIGH", "high"],
    ],
  );
  assert.equal((await state(manager, session.id)).thinkingLevel, "high");
  assert.equal(managed.thinkingLevel, "high");
});

test("no selection sends no thinking command", async (t) => {
  const { directory, manager } = setup(t);
  const session = await manager.create(directory);
  await manager.prompt(session.id, "NO_SELECTION");
  assert.equal((await state(manager, session.id)).thinkingCalls, 0);
});

test("thinking refusal propagates and does not change the cached level", async (t) => {
  const { directory, manager } = setup(t);
  const session = await manager.create(directory);
  const selection = { providerID: "fake", modelID: "fake-model", variant: "max" };
  await assert.rejects(manager.setModel(session.id, selection), /unsupported thinking level/);
  assert.equal((await state(manager, session.id)).thinkingLevel, "medium");
});

test("clamped thinking selection is not reported as applied", async (t) => {
  const { directory, manager } = setup(t);
  const session = await manager.create(directory);
  const selection = { providerID: "fake", modelID: "fake-model", variant: "minimal" };
  await assert.rejects(manager.setModel(session.id, selection), /minimal.*low/);
});

test("selected level survives reap and revival even when RPC resets it", async (t) => {
  const { directory, manager, expire } = setup(t);
  const session = await manager.create(directory);
  const selection = { providerID: "fake", modelID: "fake-model", variant: "low" };
  await manager.setModel(session.id, selection);
  const managed = manager.get(session.id);
  assert.ok(managed);
  expire();
  await manager.lifecycle.reap();
  assert.equal(managed.pi, undefined);
  await manager.prompt(session.id, "AFTER_REAP");
  const resumed = await state(manager, session.id);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.thinkingLevel, "low");
  assert.equal(resumed.thinkingCalls, 1);
});

test("model switch applies its thinking selection after set_model", async (t) => {
  const { directory, manager } = setup(t);
  const session = await manager.create(directory);
  const selection = { providerID: "fake", modelID: "mapped", variant: "high" };
  await manager.setModel(session.id, selection);
  assert.equal(manager.get(session.id)?.model?.modelID, "mapped");
  assert.equal((await state(manager, session.id)).thinkingLevel, "high");
  assert.equal((await state(manager, session.id)).thinkingCalls, 1);
});

test("thinking level is isolated between sessions", async (t) => {
  const { directory, manager } = setup(t);
  const first = await manager.create(directory);
  const second = await manager.create(directory);
  await manager.setModel(first.id, { providerID: "fake", modelID: "fake-model", variant: "low" });
  assert.equal((await state(manager, first.id)).thinkingLevel, "low");
  assert.equal((await state(manager, second.id)).thinkingLevel, "medium");
  assert.equal((await state(manager, second.id)).thinkingCalls, 0);
});

test("user messages carry the applied thinking level live and after a cold restart", async (t) => {
  const { directory } = setup(t);
  // OpenChamber restores its effort picker from the latest user message's `model.variant`;
  // without it every reopened session falls back to the agent default and resends it.
  const userVariants = (manager: SessionManager, id: string): Array<string | undefined> =>
    (manager.messages(id) ?? []).flatMap((message) =>
      message.info.role === "user" ? [message.info.model.variant] : [],
    );
  const first = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  let firstStopped = false;
  t.after(() => (firstStopped ? undefined : first.stop()));
  await first.start();
  const session = await first["sessions"].create(directory);
  for (const [text, variant] of [
    ["FIRST", "low"],
    ["SECOND", "high"],
  ] as const) {
    await first["sessions"].prompt(session.id, text, { providerID: "fake", modelID: "fake-model", variant });
  }
  assert.deepEqual(await userVariants(first["sessions"], session.id), ["low", "high"]);
  await first.stop();
  firstStopped = true;

  const second = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  t.after(() => second.stop());
  await second.start();
  assert.deepEqual(await userVariants(second["sessions"], session.id), ["low", "high"]);
});

test("injected and compaction user messages carry the applied thinking level", { timeout: 15_000 }, async (t) => {
  const h = bugHarness(t);
  const session = await h.manager.create(h.root);
  await h.manager.prompt(session.id, "normal", { providerID: "fake", modelID: "served", variant: "high" });
  const pi = h.manager.get(session.id)?.pi;
  assert.ok(pi);
  // A natively injected (steered/queued) input reaches the adapter only through agent events.
  await pi.command({ type: "inject", message: "native-input" });
  const injected = (h.manager.messages(session.id) ?? []).find(
    (m) => m.info.role === "user" && m.parts.some((p) => p.type === "text" && p.text === "native-input"),
  );
  assert.equal(injected?.info.role === "user" ? injected.info.model.variant : "missing", "high");

  assert.deepEqual(await compactSession(h.manager, session.id), { kind: "compacted" });
  const compactionVariant = (): string | undefined => {
    const user = (h.manager.messages(session.id) ?? []).find(
      (m) => m.info.role === "user" && m.parts[0]?.type === "compaction",
    );
    return user?.info.role === "user" ? user.info.model.variant : "missing";
  };
  assert.equal(compactionVariant(), "high");
  await h.restart();
  assert.equal(compactionVariant(), "high");
});

test("replies carry the thinking level they ran at, live, in v2 and after a cold restart", {
  timeout: 15_000,
}, async (t) => {
  const h = bugHarness(t);
  const session = await h.manager.create(h.root);
  for (const [text, variant] of [
    ["FIRST", "low"],
    ["SECOND", "high"],
  ] as const)
    await h.manager.prompt(session.id, text, { providerID: "fake", modelID: "served", variant });
  // OpenChamber 2.x shows a reply's `model.variant` as the turn's effort, and a subagent's from its last reply.
  const listed = () =>
    (h.manager.messages(session.id) ?? []).flatMap((message) =>
      message.info.role === "assistant" ? [toV2Message(message).model?.variant] : [],
    );
  assert.deepEqual(listed(), ["low", "high"]);
  const started = h.frames.filter(
    (frame) => frame.type === "session.step.started" && frame.data.sessionID === session.id,
  );
  assert.deepEqual(
    started.map((frame) => (frame.data.model as { variant?: string }).variant),
    ["low", "high"],
  );
  await h.restart();
  assert.deepEqual(listed(), ["low", "high"]);
});

test("a reply takes the level OmO sent it with, once it ends and after a restart", { timeout: 15_000 }, async (t) => {
  // OmO can send a request at another level than the selection, such as its reasoning baseline (senpi
  // session-worker.js `reasoningBaseline ?? thinkingLevel`), and stamps the reply with the level it sent.
  const previous = process.env.ANTECHAMBER_TEST_REPLY_LEVEL;
  process.env.ANTECHAMBER_TEST_REPLY_LEVEL = "low";
  t.after(() => {
    if (previous === undefined) delete process.env.ANTECHAMBER_TEST_REPLY_LEVEL;
    else process.env.ANTECHAMBER_TEST_REPLY_LEVEL = previous;
  });
  const h = bugHarness(t);
  const session = await h.manager.create(h.root);
  await h.manager.prompt(session.id, "BASELINE", { providerID: "fake", modelID: "served", variant: "high" });
  const variants = () =>
    (h.manager.messages(session.id) ?? []).flatMap((message) =>
      message.info.role === "assistant" ? [message.info.variant] : [],
    );
  assert.deepEqual(variants(), ["low"]);
  await h.restart();
  assert.deepEqual(variants(), ["low"]);
});

test("a model switch without a level keeps the level OmO applied, for the record and the next replies", async (t) => {
  const { directory, manager } = setup(t);
  const session = await manager.create(directory);
  await manager.setModel(session.id, { providerID: "fake", modelID: "mapped" });
  const applied = (await state(manager, session.id)).thinkingLevel;
  assert.equal(manager.get(session.id)?.thinkingLevel, applied);
  assert.equal(manager.get(session.id)?.info.model?.variant, applied);
});

test("a fork announces its replies at the level OmO runs it at", async (t) => {
  const { directory, manager } = setup(t);
  const session = await manager.create(directory);
  await manager.prompt(session.id, "BEFORE_FORK", { providerID: "fake", modelID: "fake-model", variant: "high" });
  const child = await manager.fork(session.id);
  assert.equal(manager.get(child.id)?.thinkingLevel, "high");
});

for (const [route, body] of [
  ["api-model", { model: { providerID: "fake", id: "fake-model", variant: "low" } }],
] as const) {
  test(`${route} forwards the selected thinking level`, async (t) => {
    const { directory } = setup(t);
    const server = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
    t.after(() => server.stop());
    await server.start();
    const session = await server["sessions"].create(directory);
    const path = `/api/session/${session.id}/model`;
    const response = await fetch(server.url + path, { method: "POST", body: JSON.stringify(body) });
    assert.equal(response.status, 204);
    const messages = await fetch(`${server.url}/api/session/${session.id}/message`);
    assert.equal(messages.status, 200);
    // Use the same fake's session JSONL to observe the RPC command, not UI state.
    const files = readdirSync(directory).filter((file) => file.endsWith(".jsonl"));
    assert.ok(
      files.some((file) =>
        readFileSync(join(directory, file), "utf8")
          .trim()
          .split("\n")
          .some((line) => {
            const entry: { type: string; thinkingLevel?: string } = JSON.parse(line);
            return entry.type === "thinking_level_change" && entry.thinkingLevel === "low";
          }),
      ),
    );
  });
}
