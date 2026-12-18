import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { isPlainPi } from "./config.js";
import { HttpError } from "./http.js";
import type { SessionLifecycle } from "./lifecycle.js";
import type { ManagedSession } from "./managed-session.js";
import { PiRpcClient } from "./pi-rpc.js";
import { piSessionDir, sessionFileMatches } from "./session-store.js";
import { worktreeDestination } from "./vcs.js";

interface Location {
  readonly directory: string;
  readonly piPath: string;
  readonly piSessionId: string;
}

interface MoveServices {
  readonly lifecycle: SessionLifecycle;
  readonly owned: Map<string, string>;
  readonly persistMeta: (session: ManagedSession) => void;
}

function matches(location: Location): boolean {
  return existsSync(location.piPath) && sessionFileMatches(location.piPath, location.piSessionId, location.directory);
}

// OmO's --rebind takes its native move lock and carries extension sidecars and resident blobs.
// Leave the session dormant: normal revival restores its saved leaf, title and effort before the next turn.
async function rebind(from: Location, to: Location): Promise<void> {
  const pi = new PiRpcClient({ cwd: to.directory, args: ["--rebind", from.piPath, "--no-extensions"] });
  try {
    const response = await pi.command<{ sessionId: string; sessionFile: string; cwd: string }>({ type: "get_state" });
    const state = response.data;
    if (
      !response.success ||
      state?.sessionId !== to.piSessionId ||
      state.cwd !== to.directory ||
      state.sessionFile !== to.piPath ||
      existsSync(from.piPath) ||
      !matches(to)
    ) {
      throw new HttpError(409, "SessionMoveError", response.error ?? "OmO did not confirm the new session location");
    }
  } finally {
    await pi.dispose();
  }
}

function relocated(s: ManagedSession, to: Location): ManagedSession {
  const { directory, piPath, piSessionId } = to;
  return {
    ...s,
    piPath,
    piSessionId,
    restored: { piPath, piSessionId },
    tree: { ...s.tree, fileSize: statSync(piPath).size },
    info: { ...s.info, directory, projectID: directory, time: { ...s.info.time, updated: Date.now() } },
  };
}

/** Called under both the conversation and lifecycle barriers. */
export async function moveSession(s: ManagedSession, target: string, services: MoveServices): Promise<boolean> {
  const piSessionId = s.piSessionId ?? s.restored?.piSessionId;
  const piPath = s.piPath ?? s.restored?.piPath;
  if (isPlainPi() || !piSessionId || !piPath || !services.owned.has(piSessionId)) {
    throw new HttpError(400, "UnsupportedError", "Only sessions saved by this adapter with OmO can move");
  }
  const directory = await worktreeDestination(s.info.directory, target);
  const from = { directory: realpathSync(s.info.directory), piPath, piSessionId };
  if (from.directory === directory) return false;
  const to = { directory, piPath: join(piSessionDir(directory), basename(piPath)), piSessionId };
  if (!matches(from) || piPath !== join(piSessionDir(from.directory), basename(piPath))) {
    throw new HttpError(409, "SessionMoveError", "The saved session no longer matches its source location");
  }
  if (existsSync(to.piPath)) throw new HttpError(409, "SessionMoveError", "A session file already exists there");
  if (!services.lifecycle.quiescent(s) || Object.keys(s.tree.queuedInputs ?? {}).length > 0) {
    throw new HttpError(
      409,
      "SessionBusyError",
      "Wait for the session and its background work to finish before moving",
    );
  }

  await services.lifecycle.dormant(s);
  try {
    await rebind(from, to);
    const moved = relocated(s, to);
    services.persistMeta(moved);
    Object.assign(s, moved);
    delete s.historyFileSize;
    services.owned.set(piSessionId, directory);
  } catch (error) {
    // The native rename precedes get_state. A failed launch or registry write may already have moved the file.
    if (!existsSync(from.piPath) && matches(to)) await rebind(to, from);
    throw error;
  }
  return true;
}
