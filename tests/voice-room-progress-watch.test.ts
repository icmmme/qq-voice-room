import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_IDLE_MS,
  isProgressEvent,
  MAX_RESERVE_MS,
  ProgressWatch,
  progressLimits,
  type Clock,
} from "../src/voice-room/progress-watch.js";

/** A manual clock: nothing fires until the test advances it. */
function manualClock(start = 0): Clock & { advance(ms: number): void; pending(): number; fire(): void } {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    set: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clear: timer => { timers.delete(timer as number); },
    advance(ms) {
      now += ms;
      for (const [id, entry] of [...timers]) {
        if (entry.at <= now) { timers.delete(id); entry.fn(); }
      }
    },
    pending: () => timers.size,
    fire() { for (const [id, entry] of [...timers]) { timers.delete(id); entry.fn(); } },
  };
}

const delta = (type: string, text: string) => ({ type: "message_update", assistantMessageEvent: { type, delta: text } });

test("the first output gets the first grace, later outputs the idle grace", () => {
  const clock = manualClock();
  let fired = 0;
  const watch = new ProgressWatch(clock, { firstMs: 45_000, idleMs: 20_000 }, () => { fired++; });

  watch.start();
  clock.advance(44_000);
  assert.equal(fired, 0, "a silent reasoning model is still within the first-output grace");
  assert.equal(watch.firstOutputMs, undefined);

  watch.event(delta("thinking_delta", "…"));
  assert.equal(watch.firstOutputMs, 44_000, "the first output is measured from start()");

  clock.advance(19_000);
  assert.equal(fired, 0, "the idle grace restarted at the first output");
  clock.advance(2_000);
  assert.equal(fired, 1, "no output for the whole idle grace fires once");

  watch.stop();
  clock.advance(100_000);
  assert.equal(fired, 1, "a stopped watch never fires again");
});

test("only real output counts as progress", () => {
  assert.equal(isProgressEvent(delta("text_delta", "字")), true);
  assert.equal(isProgressEvent(delta("thinking_delta", "字")), true);
  assert.equal(isProgressEvent(delta("toolcall_delta", "{")) , true);
  assert.equal(isProgressEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", toolCall: { name: "web_search" } } }), true);

  // An empty delta, a tool call with no name, another event type or a non-object are all silence.
  assert.equal(isProgressEvent(delta("text_delta", "")), false);
  assert.equal(isProgressEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", toolCall: { name: "" } } }), false);
  assert.equal(isProgressEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", toolCall: {} } }), false);
  assert.equal(isProgressEvent({ type: "message_update", assistantMessageEvent: { type: "other", delta: "x" } }), false);
  assert.equal(isProgressEvent({ type: "message_start", assistantMessageEvent: delta("text_delta", "x").assistantMessageEvent }), false);
  assert.equal(isProgressEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: 42 } }), false);
  for (const junk of [null, undefined, 0, "", "text", [], {}, { type: 1 }]) {
    assert.equal(isProgressEvent(junk), false);
  }
});

test("a tool window does not count against the model", () => {
  const clock = manualClock();
  let fired = 0;
  const watch = new ProgressWatch(clock, { firstMs: 5_000, idleMs: 5_000 }, () => { fired++; });

  watch.start();
  watch.event({ type: "message_end", message: { role: "assistant" } });
  assert.equal(clock.pending(), 0, "an assistant message_end disarms the timer");

  clock.advance(60_000);
  assert.equal(fired, 0, "time spent inside a tool never fires the watch");

  watch.event({ type: "turn_start" });
  clock.advance(5_000);
  assert.equal(fired, 1, "the next turn is armed again by turn_start");
});

test("a plain number limit is both graces", () => {
  const clock = manualClock();
  let fired = 0;
  const watch = new ProgressWatch(clock, 1_000, () => { fired++; });
  assert.deepEqual(watch.limits, { firstMs: 1_000, idleMs: 1_000 });
  watch.start();
  clock.advance(1_000);
  assert.equal(fired, 1);
});

test("progressLimits keeps the backup reserve out of the first-output grace", () => {
  assert.deepEqual(progressLimits({ totalMs: 90_000, firstMs: 45_000, idleMs: 20_000 }), { firstMs: 45_000, idleMs: 20_000 });
  assert.deepEqual(progressLimits({ totalMs: 90_000 }), { firstMs: DEFAULT_IDLE_MS, idleMs: DEFAULT_IDLE_MS });

  const reserve = Math.min(MAX_RESERVE_MS, Math.floor(90_000 / 4));
  assert.deepEqual(progressLimits({ totalMs: 90_000, firstMs: 120_000 }), { firstMs: 90_000 - reserve, idleMs: DEFAULT_IDLE_MS });

  for (const totalMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 10_000, 20_000, 90_000]) {
    const limits = progressLimits({ totalMs });
    assert.ok(Number.isSafeInteger(limits.firstMs) && limits.firstMs >= 1, `firstMs is a positive integer for ${totalMs}`);
    assert.ok(Number.isSafeInteger(limits.idleMs) && limits.idleMs >= 1, `idleMs is a positive integer for ${totalMs}`);
    assert.ok(Number.isFinite(totalMs) && totalMs > 0 ? limits.firstMs <= totalMs : true, `firstMs stays within ${totalMs}`);
  }
});
