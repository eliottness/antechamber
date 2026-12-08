import assert from "node:assert/strict";
import test from "node:test";
import { bugHarness } from "./bug-harness.js";

const refusal = "Cyber safeguards flagged this message.";
const switched = "OmO switched from anthropic/claude-opus-5-5 to anthropic/claude-fable-5-2 and retried.";

// A refused reply OmO retried on another model was hidden as a same-model retry: the user saw only the fallback
// model's result, not that Opus refused or that OmO switched (ses_daabea92fffesmKWU64AFyPehQ, 2026-12-08).
test("a reply OmO retried on another model keeps its error and names the switch, live and after a restart", async (t) => {
  const h = bugHarness(t);
  const info = await h.manager.create(h.root);
  await h.manager.prompt(info.id, "refusal-fallback", undefined, false, "msg_refused");
  const failed = () =>
    h.manager
      .messages(info.id)
      ?.find((message) => message.info.role === "assistant" && message.info.modelID === "claude-opus-5-5")?.info;
  const live = failed();
  assert.ok(live?.role === "assistant");
  assert.equal(live.error?.data.message, `${refusal}\n\n${switched}`);
  // v2 fails the refused step with that error, and the retry's step ends on its own.
  const steps = h.frames.filter((frame) => frame.type === "session.step.failed" || frame.type === "session.step.ended");
  assert.deepEqual(
    steps.map((frame) => [frame.type, frame.data.assistantMessageID]),
    [
      ["session.step.failed", live.id],
      ["session.step.ended", h.manager.messages(info.id)?.at(-1)?.info.id],
    ],
  );
  const stepError = steps[0]?.data.error;
  assert.equal(
    typeof stepError === "object" && stepError !== null && "data" in stepError
      ? (stepError.data as { message?: string }).message
      : undefined,
    `${refusal}\n\n${switched}`,
  );

  await h.restart();
  const restored = failed();
  assert.equal(restored?.id, live.id);
  assert.equal(restored?.role === "assistant" ? restored.error?.data.message : undefined, `${refusal}\n\n${switched}`);
});
