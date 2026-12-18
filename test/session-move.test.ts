import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { AdapterServer } from "../src/server.js";
import { piSessionDir } from "../src/session-store.js";
import { events, record } from "./catalog-harness.js";

// A client-assigned ID cannot be recovered by hashing the pi ID if the move loses the registry entry.
const sessionID = "ses_move";
const path = `/api/session/${sessionID}`;

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

function sessionHeader(file: string) {
  return record(JSON.parse(readFileSync(file, "utf8").split("\n")[0] ?? ""));
}

async function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "antechamber-move-")));
  const source = join(root, "source");
  const destination = join(root, "linked");
  const keys = ["ANTECHAMBER_PI_BINARY", "PI_CODING_AGENT_DIR", "ANTECHAMBER_STATE_DIR"];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  let server: AdapterServer;
  t.after(async () => {
    try {
      await server?.stop();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
  git(root, "init", "-q", source);
  git(source, "-c", "user.name=Test", "-c", "user.email=t@example.org", "commit", "-qm", "base", "--allow-empty");
  git(source, "worktree", "add", "-q", "--detach", destination);
  process.env.ANTECHAMBER_PI_BINARY = resolve("test/fixtures/turn-omo.mjs");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.ANTECHAMBER_STATE_DIR = join(root, "state");
  const start = async () => {
    server = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: source });
    await server.start();
  };
  await start();
  const post = (route: string, body: unknown) =>
    fetch(`${server.url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  const created = await post("/api/session", { id: sessionID });
  assert.equal(created.status, 200);
  assert.equal(record(record(await created.json()).data).id, sessionID);
  const get = async (suffix = "") => {
    const response = await fetch(`${server.url}${path}${suffix}`);
    assert.equal(response.status, 200);
    return record(await response.json()).data;
  };
  return {
    root,
    source,
    destination,
    files() {
      const dir = piSessionDir(source);
      const names = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
      assert.equal(names.length, 1);
      const [name] = names;
      assert.ok(name);
      return { original: join(dir, name), moved: join(piSessionDir(destination), name) };
    },
    subscribe: () => events(t, server.url),
    prompt: (text: string) => post(`${path}/prompt`, { text }),
    move: (directory = destination) => post(`${path}/move`, { directory }),
    async expectSession(directory: string) {
      const info = record(await get());
      assert.equal(info.id, sessionID);
      assert.equal(info.projectID, directory);
      assert.equal(record(info.location).directory, directory);
    },
    async expectTranscript() {
      const messages = await get("/message?order=asc");
      assert.ok(Array.isArray(messages));
      const turns = messages.map(record).filter((item) => item.type !== "idle");
      assert.deepEqual(
        turns.map((item) => [item.type, item.text ?? item.content]),
        [
          ["user", "keep this turn"],
          ["assistant", [{ type: "text", text: "result" }]],
        ],
      );
    },
    async restart() {
      await server.stop();
      await start();
    },
  };
}

test("moving to a linked worktree publishes the new location and preserves the session across restart", async (t) => {
  const api = await setup(t);
  const stream = await api.subscribe();
  assert.equal((await api.prompt("keep this turn")).status, 200);
  await stream.wait("session.idle");
  await api.expectTranscript();
  const { original, moved } = api.files();
  const header = sessionHeader(original);
  assert.equal(header.cwd, api.source);

  assert.equal((await api.move()).status, 204);
  const { data } = await stream.wait("session.moved");
  assert.equal(data.sessionID, sessionID);
  assert.equal(record(data.location).directory, api.destination);
  assert.equal(data.projectID, api.destination);
  assert.equal(existsSync(original), false);
  const next = sessionHeader(moved);
  assert.equal(next.cwd, api.destination);
  assert.equal(next.id, header.id);
  await api.expectSession(api.destination);
  await api.expectTranscript();
  await api.restart();
  await api.expectSession(api.destination);
  await api.expectTranscript();
});

test("an empty session moves its existing native file before the first prompt", async (t) => {
  const api = await setup(t);
  const { original, moved } = api.files();
  const header = sessionHeader(original);
  assert.equal(header.cwd, api.source);
  assert.equal(typeof header.id, "string");

  assert.equal((await api.move()).status, 204);
  assert.equal(existsSync(original), false);
  const next = sessionHeader(moved);
  assert.equal(next.cwd, api.destination);
  assert.equal(next.id, header.id);
  await api.expectSession(api.destination);
});

test("moving to an unrelated Git repository is rejected without changing the source", async (t) => {
  const api = await setup(t);
  const other = join(api.root, "unrelated");
  git(api.root, "init", "-q", other);
  const { original } = api.files();
  const before = readFileSync(original);
  const response = await api.move(other);
  assert.equal(response.status, 400);
  assert.notEqual(record(await response.json()).name, "UnsupportedError");
  await api.expectSession(api.source);
  assert.deepEqual(readFileSync(original), before);
});

test("a busy session refuses to move while its turn is running", async (t) => {
  const api = await setup(t);
  const stream = await api.subscribe();
  assert.equal((await api.prompt("hold")).status, 200);
  await stream.wait("session.execution.started");
  assert.equal((await api.move()).status, 409);
  await api.expectSession(api.source);
});

test("a filename collision leaves both transcripts and the session location untouched", async (t) => {
  const api = await setup(t);
  const { original, moved } = api.files();
  const before = readFileSync(original);
  mkdirSync(piSessionDir(api.destination), { recursive: true });
  const existing = `${JSON.stringify({ type: "session", id: "other", cwd: api.destination })}\n`;
  writeFileSync(moved, existing);
  const response = await api.move();
  assert.equal(response.status, 409);
  assert.equal(record(await response.json()).name, "SessionMoveError");
  assert.deepEqual(readFileSync(original), before);
  assert.equal(readFileSync(moved, "utf8"), existing);
  await api.expectSession(api.source);
});

test("a failed registry commit returns the native session to the source before answering", async (t) => {
  const api = await setup(t);
  const { original, moved } = api.files();
  const header = sessionHeader(original);
  const db = new DatabaseSync(join(api.root, "state", "sessions.sqlite"));
  try {
    db.exec(`CREATE TRIGGER reject_move BEFORE UPDATE ON sessions WHEN NEW.directory <> OLD.directory
      BEGIN SELECT RAISE(ABORT, 'registry move refused'); END`);
    assert.equal((await api.move()).status, 500);
  } finally {
    db.close();
  }
  assert.equal(existsSync(moved), false);
  assert.deepEqual(sessionHeader(original), header);
  await api.expectSession(api.source);
  await api.restart();
  await api.expectSession(api.source);
});
