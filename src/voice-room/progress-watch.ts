/**
 * Progress-based liveness for one model round.
 *
 * Why this exists: a whole-round deadline (one budget covering request, streaming and
 * every tool call) cannot tell "the provider is working" from "the provider is hung".
 * A long tool call legitimately eats the budget, so the deadline kills a round that was
 * still making progress. This watcher replaces "did the round finish in time?" with
 * "did the round produce output recently?".
 *
 * Why two thresholds: a reasoning model may think silently for a long time before its
 * first token, so the wait for the FIRST output gets its own, usually larger, grace
 * (`firstMs`). Once output has been seen, silence means something is wrong much sooner,
 * so the gap between two consecutive outputs uses the tighter `idleMs`. Any real output
 * re-arms the timer, which is what lets a slow-but-alive round survive.
 *
 * Why tool time is not counted: between `toolcall_end` and the next `turn_start` the
 * harness is running the tool, not the model. This watcher only reacts to `turn_start`,
 * `message_update` and `message_end`; a turn that emits none of them never re-arms the
 * timer, and a caller that executes tools should `stop()` for the tool window and let
 * the next `turn_start` re-arm. Tool time therefore cannot cause a false "no progress"
 * verdict — only model silence can.
 *
 * The module is dependency-free on purpose: no project imports (so it can never join an
 * import cycle), no Node-only APIs, no file or network IO. Time and timers come solely
 * from the injected `Clock`, so tests drive it deterministically and it runs anywhere.
 */

/** Minimal time + timer surface, so the watcher never reaches for a global clock. */
export interface Clock {
  /** Current time in milliseconds. */
  now(): number;
  /** Schedule `fn` after `ms`; returns an opaque handle (a Node `Timeout`, or a number in tests). */
  set(fn: () => void, ms: number): unknown;
  /** Cancel a handle previously returned by `set`. */
  clear(timer: unknown): void;
}

/**
 * Wall-clock implementation for production.
 *
 * `ProgressWatch` unrefs whatever handle `set` returns, so a pending watchdog never keeps
 * the process alive; the round it guards is what holds the event loop open.
 */
export const wallClock: Clock = {
  now: () => Date.now(),
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (timer) => { clearTimeout(timer as ReturnType<typeof setTimeout>); },
};

/** Grace windows in milliseconds: before the first output, and between two outputs. */
export interface ProgressLimits {
  /** How long a turn may stay silent before its first output. */
  readonly firstMs: number;
  /** How long a turn may stay silent between two outputs. */
  readonly idleMs: number;
}

/** Input for {@link progressLimits}; only the round budget is required. */
export interface ProgressLimitsInput {
  /** Whole-round budget in milliseconds. */
  readonly totalMs: number;
  /** Grace for the model's own first output; defaults to the idle grace. */
  readonly firstMs?: number;
  /** Grace between two outputs; defaults to {@link DEFAULT_IDLE_MS}. */
  readonly idleMs?: number;
  /** Minimum time kept for a fallback model; defaults to `min(15000, floor(totalMs / 4))`. */
  readonly reserveMs?: number;
}

/** Default grace between two outputs, in milliseconds. */
export const DEFAULT_IDLE_MS = 20_000;

/** Largest slice of the round budget that may be reserved for a fallback model, in milliseconds. */
export const MAX_RESERVE_MS = 15_000;

/**
 * Smallest positive integer for a threshold.
 *
 * `Math.max(1, ...)` keeps a zero/negative/NaN input usable as a timer delay, and
 * `Math.trunc` keeps it an integer so a fractional budget never reaches `setTimeout`.
 */
function positiveMs(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : 1;
}

/** Time kept for a fallback model: at most 15s, and never more than a quarter of the budget. */
function defaultReserveMs(totalMs: number): number {
  return Math.min(MAX_RESERVE_MS, Math.floor(totalMs / 4));
}

/**
 * Derive the two thresholds from the round budget.
 *
 * `idleMs` is the gap allowed between two outputs (default 20s). `firstMs` is capped so
 * at least `reserveMs` of the round budget stays available for a fallback model: the
 * first-output grace may never consume the time a fallback needs to answer at all. The
 * result is `max(idleMs, min(requestedFirstMs, totalMs - reserveMs))`, clamped to a
 * positive integer and never above `totalMs`.
 */
export function progressLimits(input: ProgressLimitsInput): ProgressLimits {
  const totalMs = Number.isFinite(input.totalMs) ? Math.max(0, Math.trunc(input.totalMs)) : 0;
  const idleMs = positiveMs(input.idleMs ?? DEFAULT_IDLE_MS);
  const reserveMs = Number.isFinite(input.reserveMs)
    ? Math.max(0, Math.trunc(input.reserveMs as number))
    : defaultReserveMs(totalMs);
  const capMs = totalMs - reserveMs;
  const requested = Number.isFinite(input.firstMs) ? Math.trunc(input.firstMs as number) : idleMs;
  const firstMs = Math.min(positiveMs(Math.max(idleMs, Math.min(requested, capMs))), Math.max(1, totalMs));
  return { firstMs, idleMs };
}

/** Tool call shape used by the progress rule; only the name is inspected. */
interface ProgressToolCall {
  readonly name?: unknown;
}

/** Assistant-side sub-event shape used by the progress rule. */
interface ProgressAssistantEvent {
  readonly type?: unknown;
  readonly delta?: unknown;
  readonly toolCall?: ProgressToolCall | undefined;
}

/** Agent event shape used by the progress rule. */
interface ProgressAgentEvent {
  readonly type?: unknown;
  readonly message?: { readonly role?: unknown } | undefined;
  readonly assistantMessageEvent?: ProgressAssistantEvent | undefined;
}

/** Sub-events that carry a chunk of model output. */
const DELTA_TYPES: readonly string[] = ["text_delta", "thinking_delta", "toolcall_delta"];

/** Narrow an unknown value to a readable record without trusting its shape. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

/** Unref a Node timer handle so a pending watchdog cannot keep the process alive. */
function unrefTimer(timer: unknown): void {
  (timer as { unref?: () => unknown } | null | undefined)?.unref?.();
}

/**
 * True when an agent event proves the round is alive: a `message_update` whose assistant
 * sub-event carries a non-empty text/thinking/toolcall delta, or a `toolcall_end` that
 * names the tool the model decided to call.
 *
 * Empty deltas are ignored on purpose: providers emit them as keep-alives and at block
 * boundaries, and they prove nothing about progress. This is the single definition shared
 * by {@link ProgressWatch.event} and by callers that only need the classification.
 */
export function isProgressEvent(event: unknown): boolean {
  const agentEvent = asRecord(event) as ProgressAgentEvent | undefined;
  if (!agentEvent || agentEvent.type !== "message_update") return false;
  const inner = asRecord(agentEvent.assistantMessageEvent) as ProgressAssistantEvent | undefined;
  if (!inner) return false;
  if (DELTA_TYPES.includes(typeof inner.type === "string" ? inner.type : "")) {
    return typeof inner.delta === "string" && inner.delta.length > 0;
  }
  if (inner.type === "toolcall_end") {
    return typeof inner.toolCall?.name === "string" && inner.toolCall.name.length > 0;
  }
  return false;
}

/**
 * True when a raw provider stream chunk proves the round is alive.
 *
 * A provider adapter reports `{ choices: [{ delta, finish_reason }] }`, not the agent
 * envelope {@link isProgressEvent} reads, so a caller that only has the provider stream
 * classifies it here. A non-empty content, reasoning or tool-call delta counts; a chunk
 * that only carries usage or a finish reason proves nothing and is ignored.
 */
export function isProviderProgressChunk(chunk: unknown): boolean {
  const row = asRecord(chunk);
  if (!row) return false;
  const choices = Array.isArray(row.choices) ? row.choices : undefined;
  const choice = asRecord(choices?.[0]);
  if (!choice) return false;
  const delta = asRecord(choice.delta) ?? asRecord(choice.message);
  if (!delta) return false;
  for (const field of ["content", "reasoning_content", "reasoning", "reasoning_text"] as const) {
    if (typeof delta[field] === "string" && (delta[field] as string).length > 0) return true;
  }
  const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : undefined;
  for (const call of calls ?? []) {
    const entry = asRecord(call);
    const fn = asRecord(entry?.function);
    if (typeof fn?.name === "string" && fn.name.length > 0) return true;
    if (typeof entry?.index === "number" && typeof fn?.arguments === "string" && fn.arguments.length > 0) return true;
  }
  return false;
}

/**
 * Calls `timeout` when a model turn stops producing output.
 *
 * Lifecycle: `turn_start` (or `start()`) arms the first-output grace; every valid output
 * re-arms with the idle grace and records `firstOutputMs` once; an assistant `message_end`
 * (or `stop()`) disarms. Unknown events are ignored.
 */
export class ProgressWatch {
  readonly limits: ProgressLimits;
  private readonly clock: Clock;
  private readonly timeout: () => void;
  private timer: unknown;
  private started = 0;
  private seen = false;
  private firstOutput: number | undefined;

  constructor(clock: Clock, limits: number | ProgressLimits, timeout: () => void) {
    this.clock = clock;
    this.limits = typeof limits === "number" ? { firstMs: limits, idleMs: limits } : limits;
    this.timeout = timeout;
  }

  /** Milliseconds from `start()` to the first valid output; `undefined` until one arrives. */
  get firstOutputMs(): number | undefined {
    return this.firstOutput;
  }

  /** Arm the first-output grace for a new model turn, forgetting the previous turn's timing. */
  start(): void {
    this.started = this.clock.now();
    this.seen = false;
    this.arm();
  }

  /** Disarm the timer: the turn finished, or is paused while a tool runs. */
  stop(): void {
    this.clock.clear(this.timer);
    this.timer = undefined;
  }

  /** Feed one agent event; unknown shapes are safe because only known fields are read. */
  event(event: unknown): void {
    const agentEvent = asRecord(event) as ProgressAgentEvent | undefined;
    const type = typeof agentEvent?.type === "string" ? agentEvent.type : undefined;
    if (type === "turn_start") {
      this.start();
      return;
    }
    if (type === "message_end" && agentEvent?.message?.role === "assistant") {
      this.stop();
      return;
    }
    if (isProgressEvent(event)) {
      this.firstOutput ??= this.clock.now() - this.started;
      this.seen = true;
      this.arm();
    }
  }

  /**
   * Replace the pending timer: the idle grace after output, the first-output grace before it.
   *
   * The handle is unrefed here rather than in `wallClock`, because an injected clock may
   * return a plain number (no `unref`) or a real `Timeout` (which must not pin the process).
   */
  private arm(): void {
    this.clock.clear(this.timer);
    this.timer = this.clock.set(this.timeout, this.seen ? this.limits.idleMs : this.limits.firstMs);
    unrefTimer(this.timer);
  }
}
