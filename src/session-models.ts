import type { EventSink, ManagedSession } from "./managed-session.js";
import { setThinkingLevel, type ModelSelection } from "./thinking-levels.js";
import type { OCModelRef } from "./types.js";

/**
 * On a device with no saved pick, OpenChamber 2.x restores a reopened session's effort from this
 * record and resends it with the next prompt, so a stale level silently resets the user's choice.
 */
export function syncRecordVariant(s: ManagedSession): void {
  if (s.info.model !== undefined) s.info.model = { ...s.info.model, variant: s.thinkingLevel ?? "default" };
}

interface SessionModelsServices {
  readonly persistMeta: (s: ManagedSession) => void;
  readonly emit: EventSink;
  readonly revive: (s: ManagedSession) => Promise<void>;
}

export class SessionModels {
  constructor(private readonly services: SessionModelsServices) {}

  async setModelLive(s: ManagedSession, ref: ModelSelection): Promise<OCModelRef> {
    const sessionId = s.info.id;
    if (s.pi === undefined) await this.services.revive(s);
    const pi = s.pi;
    if (pi === undefined) throw new Error(`session cannot be resumed: ${sessionId}`);
    // The client re-sends its selection on every send; an unchanged model must
    // not cost a round-trip nor emit a phantom "model switched" marker.
    if (s.model !== undefined && s.model.providerID === ref.providerID && s.model.modelID === ref.modelID) {
      await setThinkingLevel(s, pi, ref.variant);
      syncRecordVariant(s);
      return s.model;
    }
    const res = await pi.command<{ provider?: string; id?: string; responseModel?: string }>({
      type: "set_model",
      provider: ref.providerID,
      modelId: ref.modelID,
    });
    if (!res.success) throw new Error(res.error ?? `pi refused model ${ref.providerID}/${ref.modelID}`);
    // set_model may clamp thinking to the new model's supported range.
    delete s.thinkingLevel;
    // pi's response is the authority, not the request: it echoes the resolved
    // Model, including `responseModel` when the provider named a concrete one.
    const data = res.data;
    const resolved: OCModelRef = {
      providerID: typeof data?.provider === "string" && data.provider !== "" ? data.provider : ref.providerID,
      modelID:
        typeof data?.responseModel === "string" && data.responseModel !== ""
          ? data.responseModel
          : typeof data?.id === "string" && data.id !== ""
            ? data.id
            : ref.modelID,
    };
    // Adopt the switch before the read below, which can go unanswered mid-turn: OmO runs the new model either way.
    this.applyPiModel(s, resolved.providerID, resolved.modelID);
    if (ref.variant !== undefined) {
      const state = await pi.probe<{ thinkingLevel?: string }>({ type: "get_state" });
      if (!state.success || !state.data) throw new Error(state.error ?? "pi returned no state after model switch");
      if (state.data.thinkingLevel !== undefined) s.thinkingLevel = state.data.thinkingLevel;
    }
    await setThinkingLevel(s, pi, ref.variant);
    syncRecordVariant(s);
    // applyPiModel saved the record while the level was uncached; save the level read back.
    this.services.persistMeta(s);
    return resolved;
  }

  /**
   * Single funnel for "pi is now running this model": adopt it, persist it for
   * the next cold start, and tell the UI. Returns whether anything changed.
   */
  applyPiModel(s: ManagedSession, provider: unknown, modelId: unknown): boolean {
    if (typeof provider !== "string" || provider === "") return false;
    if (typeof modelId !== "string" || modelId === "") return false;
    const previous = s.model;
    if (previous !== undefined && previous.providerID === provider && previous.modelID === modelId) return false;
    const model: OCModelRef = { providerID: provider, modelID: modelId };
    s.model = model;
    s.info.model = { id: modelId, providerID: provider, variant: s.thinkingLevel ?? "default" };
    this.services.persistMeta(s);
    if (!s.initializing)
      this.services.emit(s.info.directory, {
        type: "model.changed",
        properties: { sessionID: s.info.id, model, ...(previous !== undefined ? { previous } : {}) },
      });
    return true;
  }
}
