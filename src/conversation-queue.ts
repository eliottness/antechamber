import type { ManagedSession } from "./managed-session.js";
import type { SessionLifecycle } from "./lifecycle.js";

/** The native action owns the per-session barrier; its HTTP waiter may leave earlier. */
export class ConversationQueue {
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(private readonly lifecycle: Pick<SessionLifecycle, "use">) {}

  get(sessionId: string): Promise<unknown> | undefined {
    return this.pending.get(sessionId);
  }

  async run<T>(s: ManagedSession, action: () => Promise<T>): Promise<T> {
    const previous = this.get(s.info.id);
    const next = previous ? previous.then(() => this.lifecycle.use(s, action)) : this.lifecycle.use(s, action);
    const settled = next.catch(() => undefined);
    this.pending.set(s.info.id, settled);
    try {
      return await next;
    } finally {
      if (this.get(s.info.id) === settled) this.pending.delete(s.info.id);
    }
  }
}

/** Cancellation releases only the caller; the native action keeps its queue lease. */
export async function waitForOperation<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
