import type { RoomDigestConfig } from "./digest-config.js";
import type {
  DailyDigestPayload,
  DigestGenerateResult,
  DigestGenerationContext,
} from "./digest-generator.js";
import type { DigestHistoryEntry, DigestStore } from "./digest-store.js";
import type { RoomMemoryStore } from "./memory.js";

export const DEFAULT_DIGEST_CHECK_INTERVAL_MS = 60_000;
export const DEFAULT_DIGEST_MEMORY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface DigestNotice {
  readonly code: "generated" | "sent" | "failed" | "deferred-offline";
  readonly date: string;
  readonly providerUsed?: "dedicated" | "fallback";
  readonly modelId?: string;
  readonly reason?: string;
}

export type DigestTriggerResult =
  | { readonly kind: "sent"; readonly date: string; readonly entry: DigestHistoryEntry }
  | { readonly kind: "already_sent"; readonly date: string }
  | { readonly kind: "generated_pending"; readonly date: string; readonly entry: DigestHistoryEntry }
  | { readonly kind: "worker_not_ready"; readonly date: string }
  | { readonly kind: "busy" }
  | { readonly kind: "disabled" }
  | { readonly kind: "failed"; readonly reason: string };

export interface DigestStatusSnapshot {
  readonly enabled: boolean;
  readonly schedule: string;
  readonly timeZone: string;
  readonly modelMode: "dedicated" | "fallback";
  readonly modelId: string;
  readonly domains: readonly string[];
  readonly totalSent: number;
  readonly todayDate: string;
  readonly todayStatus: "none" | "pending_send" | "sent";
}

/** Computes YYYY-MM-DD and local HH:MM in an explicit IANA timezone. */
export function zonedDateParts(
  nowMs: number,
  timeZone: string,
): { readonly date: string; readonly hour: number; readonly minute: number } {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(nowMs));
  const lookup = (type: string) => parts.find(p => p.type === type)?.value ?? "";
  const year = lookup("year");
  const month = lookup("month");
  const day = lookup("day");
  const hour = Number(lookup("hour")) % 24;
  const minute = Number(lookup("minute"));
  return {
    date: `${year}-${month}-${day}`,
    hour,
    minute,
  };
}

function formatTwoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

function buildDigestMemorySummary(payload: DailyDigestPayload): string {
  const [t1, t2] = payload.terms;
  const full = `今日词卡（${payload.date}·${payload.themeTitle}）：${t1.termZh}（${t1.domain}，${t1.oneLiner}）；${t2.termZh}（${t2.domain}，${t2.oneLiner}）`;
  const chars = [...full];
  return chars.length <= 280 ? full : `${chars.slice(0, 279).join("")}…`;
}

export interface RoomDigestSchedulerOptions {
  readonly config: RoomDigestConfig;
  readonly fallbackModelId: string;
  readonly store: DigestStore;
  readonly generate?: (ctx: DigestGenerationContext, signal: AbortSignal) => Promise<DigestGenerateResult>;
  readonly renderCards: (payload: DailyDigestPayload) => Promise<readonly [Buffer, Buffer]>;
  readonly deliver: (payload: DailyDigestPayload, cards: readonly [Buffer, Buffer]) => Promise<void>;
  readonly canDeliver: () => boolean;
  readonly memoryStore?: RoomMemoryStore;
  readonly now?: () => number;
  readonly checkIntervalMs?: number;
  readonly onNotice?: (notice: DigestNotice) => void;
}

/** Coordinates scheduled daily generation, offline queue persistence, delivery, and room memory integration. */
export class RoomDigestScheduler {
  private readonly config: RoomDigestConfig;
  private readonly fallbackModelId: string;
  private readonly store: DigestStore;
  private readonly generate: RoomDigestSchedulerOptions["generate"];
  private readonly renderCards: RoomDigestSchedulerOptions["renderCards"];
  private readonly deliver: RoomDigestSchedulerOptions["deliver"];
  private readonly canDeliver: () => boolean;
  private readonly memoryStore?: RoomMemoryStore;
  private readonly now: () => number;
  private readonly checkIntervalMs: number;
  private readonly onNotice: (notice: DigestNotice) => void;

  private timer?: ReturnType<typeof setInterval>;
  private controller?: AbortController;
  private activeRun?: Promise<void>;
  private lastAutoFailedMinuteKey?: string;

  constructor(options: RoomDigestSchedulerOptions) {
    this.config = options.config;
    this.fallbackModelId = options.fallbackModelId;
    this.store = options.store;
    this.generate = options.generate;
    this.renderCards = options.renderCards;
    this.deliver = options.deliver;
    this.canDeliver = options.canDeliver;
    this.memoryStore = options.memoryStore;
    this.now = options.now ?? Date.now;
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_DIGEST_CHECK_INTERVAL_MS;
    this.onNotice = options.onNotice ?? (() => {});
  }

  start(): void {
    if (!this.config.enabled || this.timer) return;
    this.controller = new AbortController();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.checkIntervalMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.controller?.abort();
    this.controller = undefined;
  }

  notifyPeerOnline(): void {
    if (!this.config.enabled) return;
    void this.tick();
  }

  statusSnapshot(): DigestStatusSnapshot {
    const parts = zonedDateParts(this.now(), this.config.timeZone);
    const entry = this.store.getByDate(parts.date);
    const stats = this.store.stats();
    return {
      enabled: this.config.enabled,
      schedule: `${formatTwoDigits(this.config.hour)}:${formatTwoDigits(this.config.minute)}`,
      timeZone: this.config.timeZone,
      modelMode: this.config.dedicated ? "dedicated" : "fallback",
      modelId: this.config.dedicated?.modelId ?? this.fallbackModelId,
      domains: this.config.domains,
      totalSent: stats.totalSent,
      todayDate: parts.date,
      todayStatus: entry?.status ?? "none",
    };
  }

  private emitNotice(notice: DigestNotice): void {
    try {
      this.onNotice(notice);
    } catch { /* Observer only. */ }
  }

  private async generateAndStore(date: string, signal: AbortSignal): Promise<{
    readonly entry: DigestHistoryEntry;
    readonly cards: readonly [Buffer, Buffer];
  }> {
    if (!this.generate) {
      throw new Error("digest-auto-generate-disabled");
    }
    const targetDomains = this.store.pickNextDomains(this.config.domains);
    const coveredTerms = this.store.coveredTerms();
    const generated = await this.generate({ date, targetDomains, coveredTerms }, signal);
    signal.throwIfAborted();
    const cards = await this.renderCards(generated.payload);
    signal.throwIfAborted();
    const entry = this.store.saveGenerated(
      {
        payload: generated.payload,
        providerUsed: generated.providerUsed,
        modelId: generated.modelId,
        generatedAt: this.now(),
      },
      cards,
    );
    this.emitNotice({
      code: "generated",
      date,
      providerUsed: generated.providerUsed,
      modelId: generated.modelId,
    });
    return { entry, cards };
  }

  private async deliverStored(entry: DigestHistoryEntry, preloadedCards?: readonly [Buffer, Buffer]): Promise<DigestHistoryEntry> {
    let cards = preloadedCards ?? this.store.readCards(entry);
    if (!cards) {
      cards = await this.renderCards(entry.payload);
      this.store.saveGenerated(
        {
          payload: entry.payload,
          providerUsed: entry.providerUsed,
          modelId: entry.modelId,
          generatedAt: entry.generatedAt,
        },
        cards,
      );
    }
    await this.deliver(entry.payload, cards);
    const sentEntry = this.store.markSent(entry.date, this.now()) ?? entry;
    this.memoryStore?.remember({
      scope: "room",
      content: buildDigestMemorySummary(entry.payload),
      tags: [
        "每日词卡",
        entry.payload.terms[0].termZh,
        entry.payload.terms[1].termZh,
      ],
      ttlMs: DEFAULT_DIGEST_MEMORY_TTL_MS,
      now: this.now(),
    });
    this.emitNotice({
      code: "sent",
      date: entry.date,
      providerUsed: entry.providerUsed,
      modelId: entry.modelId,
    });
    return sentEntry;
  }

  async tick(): Promise<void> {
    if (!this.config.enabled || this.activeRun) return;
    const parts = zonedDateParts(this.now(), this.config.timeZone);
    const due = parts.hour > this.config.hour
      || (parts.hour === this.config.hour && parts.minute >= this.config.minute);
    if (!due) return;

    const existing = this.store.getByDate(parts.date);
    if (existing?.status === "sent") return;
    if (existing?.status === "pending_send" && !this.canDeliver()) return;
    if (!existing && (!this.config.autoGenerate || !this.generate)) return;

    const minuteKey = `${parts.date}-${parts.hour}-${parts.minute}`;
    if (!existing && this.lastAutoFailedMinuteKey === minuteKey) return;

    const signal = this.controller?.signal ?? new AbortController().signal;
    const run = (async () => {
      try {
        let entry = existing;
        let cards: readonly [Buffer, Buffer] | undefined;
        if (!entry) {
          const created = await this.generateAndStore(parts.date, signal);
          entry = created.entry;
          cards = created.cards;
        }
        if (this.canDeliver()) {
          await this.deliverStored(entry, cards);
        } else {
          this.emitNotice({ code: "deferred-offline", date: parts.date });
        }
      } catch (error) {
        this.lastAutoFailedMinuteKey = minuteKey;
        const reason = error instanceof Error ? error.message : "unknown";
        this.emitNotice({ code: "failed", date: parts.date, reason });
      }
    })();

    this.activeRun = run;
    try {
      await run;
    } finally {
      if (this.activeRun === run) this.activeRun = undefined;
    }
  }

  async triggerNow(options: { readonly force?: boolean } = {}): Promise<DigestTriggerResult> {
    if (!this.config.enabled) return { kind: "disabled" };
    if (this.activeRun) return { kind: "busy" };

    const force = Boolean(options.force);
    const parts = zonedDateParts(this.now(), this.config.timeZone);
    const existing = this.store.getByDate(parts.date);
    if (!force && existing?.status === "sent") {
      return { kind: "already_sent", date: parts.date };
    }

    const signal = this.controller?.signal ?? new AbortController().signal;
    let outcome: DigestTriggerResult = { kind: "failed", reason: "unknown" };

    const run = (async () => {
      try {
        let entry = !force ? existing : undefined;
        let cards: readonly [Buffer, Buffer] | undefined;
        if (entry?.status === "pending_send" && !this.canDeliver()) {
          outcome = { kind: "worker_not_ready", date: parts.date };
          return;
        }
        if (!entry) {
          if (!this.generate) {
            outcome = { kind: "failed", reason: "auto-generate-disabled" };
            return;
          }
          const created = await this.generateAndStore(parts.date, signal);
          entry = created.entry;
          cards = created.cards;
        }
        if (!this.canDeliver()) {
          this.emitNotice({ code: "deferred-offline", date: parts.date });
          outcome = { kind: "generated_pending", date: parts.date, entry };
          return;
        }
        const sentEntry = await this.deliverStored(entry, cards);
        outcome = { kind: "sent", date: parts.date, entry: sentEntry };
      } catch (error) {
        const reason = error instanceof Error ? error.message : "unknown";
        this.emitNotice({ code: "failed", date: parts.date, reason });
        outcome = { kind: "failed", reason };
      }
    })();

    this.activeRun = run;
    try {
      await run;
    } finally {
      if (this.activeRun === run) this.activeRun = undefined;
    }
    return outcome;
  }

  /** Accepts externally generated digest payload + rendered PNG cards and delivers/stores them identically. */
  async publishExternal(
    payload: DailyDigestPayload,
    cards: readonly [Buffer, Buffer],
    options: { readonly force?: boolean; readonly modelId?: string } = {},
  ): Promise<DigestTriggerResult> {
    if (this.activeRun) return { kind: "busy" };
    const force = Boolean(options.force);
    const existing = this.store.getByDate(payload.date);
    if (!force && existing?.status === "sent") {
      return { kind: "already_sent", date: payload.date };
    }

    const modelId = options.modelId?.trim() || "agy-automation";
    let outcome: DigestTriggerResult = { kind: "failed", reason: "unknown" };
    const run = (async () => {
      try {
        const entry = this.store.saveGenerated(
          {
            payload,
            providerUsed: "dedicated",
            modelId,
            generatedAt: this.now(),
          },
          cards,
        );
        this.emitNotice({
          code: "generated",
          date: payload.date,
          providerUsed: "dedicated",
          modelId,
        });
        if (!this.canDeliver()) {
          this.emitNotice({ code: "deferred-offline", date: payload.date });
          outcome = { kind: "generated_pending", date: payload.date, entry };
          return;
        }
        const sentEntry = await this.deliverStored(entry, cards);
        outcome = { kind: "sent", date: payload.date, entry: sentEntry };
      } catch (error) {
        const reason = error instanceof Error ? error.message : "unknown";
        this.emitNotice({ code: "failed", date: payload.date, reason });
        outcome = { kind: "failed", reason };
      }
    })();

    this.activeRun = run;
    try {
      await run;
    } finally {
      if (this.activeRun === run) this.activeRun = undefined;
    }
    return outcome;
  }
}
