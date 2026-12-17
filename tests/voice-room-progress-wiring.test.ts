import assert from "node:assert/strict";
import test from "node:test";
import {
  isProviderProgressChunk,
  progressLimits,
  ProgressWatch,
  type Clock,
} from "../src/voice-room/progress-watch.js";
import {
  ROOM_MODEL_FIRST_OUTPUT_MS,
  ROOM_MODEL_IDLE_MS,
  ROOM_MODEL_ROUND_TIMEOUT_MS,
} from "../src/voice-room/model.js";

/** The shape a provider adapter streams, which is not the agent envelope ProgressWatch reads. */
const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
  id: "chatcmpl-x",
  object: "chat.completion.chunk",
  model: "m",
  choices: [{ index: 0, delta, finish_reason: finish }],
});

test("a provider chunk counts as progress only when it carries output", () => {
  assert.equal(isProviderProgressChunk(chunk({ content: "你" })), true);
  assert.equal(isProviderProgressChunk(chunk({ reasoning_content: "…" })), true);
  assert.equal(isProviderProgressChunk(chunk({ tool_calls: [{ index: 0, function: { name: "web_search" } }] })), true);
  assert.equal(isProviderProgressChunk(chunk({ tool_calls: [{ index: 0, function: { arguments: "{\"q\":" } }] })), true);

  // Keep-alives, role-only openers, usage and finish reasons prove nothing.
  assert.equal(isProviderProgressChunk(chunk({ content: "" })), false);
  assert.equal(isProviderProgressChunk(chunk({ role: "assistant" })), false);
  assert.equal(isProviderProgressChunk(chunk({}, "stop")), false);
  assert.equal(isProviderProgressChunk({ choices: [] }), false);
  assert.equal(isProviderProgressChunk({ usage: { completion_tokens: 10 } }), false);
  for (const junk of [null, undefined, 0, "", "text", [], {}]) {
    assert.equal(isProviderProgressChunk(junk), false, JSON.stringify(junk));
  }
});

test("the wired thresholds keep a reasoning model's first silence affordable", () => {
  // A first-output grace longer than the idle grace is the whole point: a reasoning model
  // thinks silently, but a gap between two outputs is a stall.
  assert.ok(ROOM_MODEL_FIRST_OUTPUT_MS > ROOM_MODEL_IDLE_MS);
  assert.ok(ROOM_MODEL_FIRST_OUTPUT_MS < ROOM_MODEL_ROUND_TIMEOUT_MS);

  const limits = progressLimits({
    totalMs: ROOM_MODEL_ROUND_TIMEOUT_MS,
    firstMs: ROOM_MODEL_FIRST_OUTPUT_MS,
    idleMs: ROOM_MODEL_IDLE_MS,
  });
  assert.equal(limits.firstMs, ROOM_MODEL_FIRST_OUTPUT_MS, "the backup reserve does not eat the first-output grace");
  assert.equal(limits.idleMs, ROOM_MODEL_IDLE_MS);
  // The sum of both graces still leaves the round timeout as the outer ceiling.
  assert.ok(limits.firstMs + limits.idleMs < ROOM_MODEL_ROUND_TIMEOUT_MS);
});

test("a stalled provider attempt fires once and disarms on stop", () => {
  let now = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let nextId = 1;
  const clock: Clock = {
    now: () => now,
    set: (fn, ms) => { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clear: timer => { timers.delete(timer as number); },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, entry] of [...timers]) if (entry.at <= now) { timers.delete(id); entry.fn(); }
  };

  let fired = 0;
  const watch = new ProgressWatch(clock, { firstMs: 45_000, idleMs: 20_000 }, () => { fired++; });

  // The wiring feeds this envelope for every provider chunk that carries output.
  const feed = (event: unknown) => watch.event(event);
  watch.start();
  advance(44_000);
  assert.equal(fired, 0, "silence within the first-output grace is a reasoning model, not a stall");
  feed({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } });
  advance(19_000);
  assert.equal(fired, 0, "the idle grace restarted at the first output");
  advance(2_000);
  assert.equal(fired, 1, "no output for the whole idle grace is a stall");

  // After stop() the timer is gone, so a tool window cannot fire it.
  watch.stop();
  advance(100_000);
  assert.equal(fired, 1, "a stopped watch never fires again");
});
