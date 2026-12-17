import type { PiRpcClient } from "./pi-rpc.js";
import type { OCModelRef, OCUserMessage } from "./types.js";

export interface ModelSelection extends OCModelRef {
  readonly variant?: string;
}

export interface ThinkingModel {
  readonly reasoning?: boolean;
  readonly supportedThinkingLevels?: readonly string[];
  readonly thinkingLevelMap?: Readonly<Record<string, unknown>>;
}

/** OmO's RPC list is authoritative; null map entries explicitly disable a level. */
export function thinkingVariants(model: ThinkingModel): Record<string, Record<string, unknown>> | undefined {
  if (!model.reasoning) return undefined;
  const levels =
    model.supportedThinkingLevels ??
    Object.entries(model.thinkingLevelMap ?? {})
      .filter(([, value]) => value !== null)
      .map(([level]) => level);
  return levels.length === 0 ? undefined : Object.fromEntries(levels.map((level) => [level, {}]));
}

/**
 * A user message's model as OpenCode >= 1.4 stores it: the thinking level travels as
 * `model.variant`. Without it OpenChamber restores the agent's default effort on every
 * reopen and sends that with the next prompt, which resets the level and breaks the cache.
 */
export function userMessageModel(model: OCModelRef, variant: string | undefined): OCUserMessage["model"] {
  return { providerID: model.providerID, modelID: model.modelID, ...(variant !== undefined ? { variant } : {}) };
}

export interface ThinkingState {
  thinkingLevel?: string;
}

/** Cache only the level OmO actually applied, including when it clamps a request. */
export async function setThinkingLevel(
  state: ThinkingState,
  pi: PiRpcClient,
  level: string | undefined,
  stopOnTimeout = false,
): Promise<void> {
  if (level === undefined || state.thinkingLevel === level) return;
  const response = await pi.command({ type: "set_thinking_level", level });
  if (!response.success) throw new Error(response.error ?? `pi refused thinking level ${level}`);
  // The level changed; until the read below says to what, nothing is cached, so the next selection is sent again.
  delete state.thinkingLevel;
  // A picker change can land mid-turn: unless the caller is starting the agent, a read that goes unanswered fails
  // this request, not the turn.
  const current = await pi.command<{ thinkingLevel: string }>(
    { type: "get_state" },
    undefined,
    undefined,
    undefined,
    stopOnTimeout,
  );
  if (!current.success || !current.data) throw new Error(current.error ?? "pi returned no thinking state");
  state.thinkingLevel = current.data.thinkingLevel;
  if (state.thinkingLevel !== level)
    throw new Error(`pi requested thinking level ${level} but applied ${state.thinkingLevel}`);
}
