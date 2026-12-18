import type { ImageContent } from "@earendil-works/pi-ai";
import { checkRoomConfig, checkClosePolicy, ROOM_CLOSE_POLICY, ROOM_HISTORY_PAGE_LIMIT,
  roomInputId, type CheckedRoomConfig, type RoomClosePolicy } from "./config.js";
import { buildRoomPromptFromPages, recallsHistory, ROOM_HISTORY_GAP_MS, formatReadableTime, formatRelativeAge, type WebEvidenceItem } from "./context.js";
import { RoomStore, type RoomControlMutation, type RoomControlState, type RoomQueuePolicy,
  type RoomDeliveryObservation, type RoomHistorySearchHit, type LifecycleAdmission,
  type LifecycleAttempt, type LifecycleControlState, type LifecycleDeliveryItem,
  type LifecycleGenerationClaim, type LifecycleRequest } from "./store.js";
import { createHash, randomUUID } from "node:crypto";
import { isQuotedContinuation, ParticipationPolicy } from "./participation-policy.js";
import { buildVoiceTranslationPrompt, validJapaneseVoice } from "./language.js";
import { RoomSendError, type RoomCharacter, type RoomConfig, type RoomControlAction, type RoomControlResult,
  type RoomAmbientParticipationNotice, type RoomDependencies, type RoomInput, type RoomMessage,
  type RoomDelivery, type RoomParticipationMode, type RoomPrompt, type RoomPromptParts } from "./types.js";
import { estimateTokens } from "../prompting/token-estimate.js";
import { ROOM_LIFECYCLE_DEEP_MAX_SEGMENTS, ROOM_LIFECYCLE_DEEP_MAX_TOKENS, ROOM_LIFECYCLE_MAX_TOKENS,
  ROOM_LIFECYCLE_PROTOCOL_RESERVE_TOKENS, RoomModelError, type RoomHistorySearchItem,
  type RoomHistorySearchToolkit, type RoomLifecycleAnswer, type RoomLifecycleGenerateOptions } from "./model.js";
import type { RoomProjectInfoToolkit } from "./project-info.js";
import { dynamicPageTokenBudget, extractPublicUrls, WEB_HARD_CHAR_CEILING,
  type RoomWebToolkit } from "./web.js";
import { fetchRoomImages, type RoomImageFetcher } from "./image.js";
import {
  displayTextWithImagePlaceholder,
  isImageFollowUpText,
  RECENT_IMAGE_MAX_ENTRIES,
  RECENT_IMAGE_TTL_MS,
  RecentImageCache,
} from "./image-context.js";
import { shouldDeliverAsForwardCard } from "./delivery-policy.js";
import {
  DEFAULT_PROFILE_MAX_TOKENS,
  DEFAULT_ROOM_MEMORY_MAX_TOKENS,
  DEFAULT_SELECT_MAX_ITEMS,
  DEFAULT_SELECT_MAX_TOKENS,
  formatMemberProfileBlock,
  formatMemoryBlock,
  formatMemorySummary,
  formatRoomMemoryBlock,
  parseMemoryCommand,
  RoomMemoryStore,
} from "./memory.js";
import { dreamControl, dreamFocus, dreamStyle } from "./dream.js";
import type { RoomMemoryDistiller } from "./memory-distiller.js";
import type { RoomMemoryCompactor } from "./memory-compactor.js";
import { parseOwnerControlIntent, type OwnerControlIntent } from "./control-intent.js";
import {
  AMBIENT_HISTORY_LIMIT,
  ambientPlannerCharacters,
  ambientPlannerContextKey,
  ambientPlannerHistory,
  buildAmbientPlannerInput,
  checkedAmbientPlannerDecision,
  createAmbientPlannerPrompt,
  type RoomAmbientPlanner,
} from "./participation-planner.js";

export type RoomReceipt = "rejected" | "duplicate" | "paused" | "observed" | "scheduled" | "control";
type WorkerPhase = "starting" | "ready" | "faulted" | "closing" | "closed";
export const WORKER_EXPLICIT_NO_ANSWER_FALLBACK = Object.freeze({
  text: "这次没能生成回答。",
  reason: "explicit_no_answer_fallback",
} as const);
export interface RoomLifecycleModelPort {
  readonly visionCapable?: boolean;
  generate: (prompt: RoomPrompt, signal: AbortSignal, maxChars: number,
    options?: RoomLifecycleGenerateOptions) => Promise<RoomLifecycleAnswer>;
}
export interface RoomLifecycleDispatch {
  readonly item: Readonly<LifecycleDeliveryItem>;
  readonly attempt: Readonly<LifecycleAttempt>;
  readonly medium: "text" | "audio";
  readonly bytes?: Uint8Array;
  readonly forwardNodes?: readonly string[];
  readonly signal: AbortSignal;
  beforeSend(): void;
  observe(value: RoomDeliveryObservation): Promise<void>;
  released(): void;
  physicalSettled(): void;
  notSent(): void;
}
export interface RoomLifecycleWorker {
  model: RoomLifecycleModelPort;
  web?: RoomWebToolkit;
  imageFetcher?: RoomImageFetcher;
  memoryStore?: RoomMemoryStore;
  memoryDistiller?: RoomMemoryDistiller;
  memoryCompactor?: RoomMemoryCompactor;
  ambientPlanner?: RoomAmbientPlanner;
  projectInfo?: RoomProjectInfoToolkit;
  apiTimeoutMs: number;
  closePolicy?: Partial<RoomClosePolicy>;
  dispatch(request: RoomLifecycleDispatch): Promise<string>;
  beginClose(observeUntil: number): void;
  sealObservations(): void | Promise<void>;
}
export type RoomLifecycleReceipt = "rejected" | "duplicate" | "observed" | "scheduled" | "control";
const SESSION_MAX_MS = 30 * 60 * 1000;
const LIFECYCLE_GENERATION_LIMIT = 4;
const LIFECYCLE_OWNER_LEASE_MS = 5 * 60 * 1000;
const LIFECYCLE_RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;
const AMBIENT_GROUP_QUESTION_MAX_CHARS = 80;
const LIFECYCLE_DEEP_SEGMENT_MAX_CHARS = 4000;
const LIFECYCLE_WEB_FETCH_BUDGET_MS = 25000;

const PURE_CASUAL_GREETING_RE = /^(?:早|早安|早上好|午安|晚安|晚上好|你好|您好|哈喽|hello|hi|hey|yo|在吗|在不在|在么|睡了吗|吃饭了吗|吃了没|吃了吗|干嘛呢|干啥呢|在干嘛|最近咋样|咋样|哈哈+|呵+|嘿+|草|笑死|好耶|行|好|好的|收到|谢谢|感谢|辛苦了|ok|okay|thx|thanks|拜拜|溜了|睡了|[？?！!。.~～]+)$/i;

function isPureCasualGreeting(text: string, hasUrls: boolean): boolean {
  if (hasUrls) return false;
  const cleaned = text.replace(/@\S+/g, "").replace(/\s+/g, " ").trim();
  if (!cleaned) return true;
  if ([...cleaned].length > 8) return false;
  return PURE_CASUAL_GREETING_RE.test(cleaned);
}

/**
 * Marks a storage/execution-authority failure inside lifecycle delivery. It
 * exists so per-request degradation handlers can rethrow it instead of
 * recording a delivery outcome for what is really an infrastructure fault.
 */
class RoomLifecycleStorageError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
  }
}

class RoomLifecycleVoiceError extends Error {}

interface LifecycleTranslationPrompt { readonly requestId: string; readonly prompt: RoomPrompt }
type LifecycleImageNotice =
  | { readonly kind: "loaded"; readonly count: number }
  | { readonly kind: "partial"; readonly loaded: number; readonly failed: number }
  | { readonly kind: "fetch_failed"; readonly count: number }
  | { readonly kind: "vision_unconfigured"; readonly count: number };

/** One Room lifecycle runtime; adapters supply model, voice and transport operations. */
export class VoiceRoom {
  readonly config: CheckedRoomConfig;
  readonly store: RoomStore;
  private readonly now: () => number;
  private readonly online = new Set<string>();
  private closed = false;
  private lastError: string | null = null;
  private readonly consumer = "lifecycle" as const;
  private readonly physicalCalls = new Set<Promise<unknown>>();
  private receiptDrainDeadline = Infinity;
  private closePolicy: Readonly<RoomClosePolicy> = ROOM_CLOSE_POLICY;
  private startupPromise?: Promise<void>;
  private startupFence?: object;
  private closePromise?: Promise<void>;
  private workerPhase: WorkerPhase = "starting";
  private readyEpoch?: number;
  private lifecycleWorker?: RoomLifecycleWorker;
  private lifecycleOwnerToken?: string;
  private readonly lifecycleGenerations = new Map<string, { claim: LifecycleGenerationClaim; controller: AbortController }>();
  private lifecycleDelivery?: { requestId: string; accountKey: string; controller: AbortController; promise: Promise<void> };
  private lifecyclePumpPromise?: Promise<void>;
  private lifecycleDeliveryPumpPromise?: Promise<void>;
  private lifecycleWakeRequested = false;
  private lifecycleDeliveryWakeRequested = false;
  private readonly lifecycleAudioObservations = new Set<string>();
  private lifecycleLeaseTimer?: ReturnType<typeof setInterval>;
  private lifecycleRetentionTimer?: ReturnType<typeof setInterval>;
  /**
   * The semantic prompt is only reusable by later Japanese voice segments of
   * the same turn. Text-only and final-segment work never needs an entry.
   */
  private readonly lifecycleTranslationPrompts = new Map<string, LifecycleTranslationPrompt>();
  /** Structured paragraph nodes for long/deep turns delivered via QQ forward card. */
  private readonly lifecycleForwardNodes = new Map<string, readonly string[]>();
  /** Validated public image URLs per active request; strictly memory-only and never persisted to SQLite. */
  private readonly lifecycleInputImages = new Map<string, readonly string[]>();
  /** Memory-only recent image cache & observed URL cache (max 8 entries, 10-min TTL, cleared on close). */
  private readonly recentImageCache = new RecentImageCache();
  private readonly recentObservedImageUrls = new Map<number, {
    readonly messageRowId: number;
    readonly platformMessageId: string;
    readonly createdAt: number;
    readonly urls: readonly string[];
  }>();
  private readonly recentImageCounts = new Map<number, { readonly count: number; readonly createdAt: number }>();
  private readonly lifecycleControlFeedback = new Map<string, string>();
  private memoryStore?: RoomMemoryStore;
  private memoryDistiller?: RoomMemoryDistiller;
  private memoryCompactor?: RoomMemoryCompactor;
  private readonly lifecycleGenerationTasks = new Set<Promise<void>>();
  private readonly ambientTimers = new Set<ReturnType<typeof setTimeout>>();
  private ambientPlan?: { readonly controller: AbortController; readonly promise: Promise<void> };
  private executionRevision = 0;
  private readonly participationPolicy: ParticipationPolicy;

  constructor(file: string, config: RoomConfig, private readonly deps: RoomDependencies,
    selection: { execution?: "lifecycle"; memoryStore?: RoomMemoryStore } = {}) {
    if (selection.execution !== undefined && selection.execution !== "lifecycle") throw new Error("room-consumer-invalid");
    this.config = checkRoomConfig(config);
    this.participationPolicy = new ParticipationPolicy(this.config);
    this.now = deps.now ?? Date.now;
    this.memoryStore = selection.memoryStore;
    this.store = new RoomStore(file, this.config);
    try {
      if (this.config.deliveryMode !== undefined) this.store.setDeliveryMode(this.config.deliveryMode);
      if (deps.voiceAvailable === false) this.store.setVoice(false);
    } catch (error) { this.store.close(); throw error; }
  }
  consumeMemoryControlFeedback(input: RoomInput): string | undefined {
    return this.consumeControlFeedback(input);
  }
  consumeControlFeedback(input: RoomInput): string | undefined {
    const key = this.store.eventKey(input);
    const feedback = this.lifecycleControlFeedback.get(key);
    if (feedback !== undefined) this.lifecycleControlFeedback.delete(key);
    return feedback;
  }
  private setControlFeedback(eventKey: string, feedback: string): void {
    this.lifecycleControlFeedback.delete(eventKey);
    this.lifecycleControlFeedback.set(eventKey, feedback);
    if (this.lifecycleControlFeedback.size > 16) {
      const oldest = this.lifecycleControlFeedback.keys().next().value;
      if (oldest !== undefined) this.lifecycleControlFeedback.delete(oldest);
    }
  }
  private applyOwnerControlIntent(
    intent:
      | OwnerControlIntent
      | { readonly kind: "fun_query" }
      | { readonly kind: "mode_query" }
      | { readonly kind: "delivery_query" },
    input: RoomInput,
    token: string,
  ): RoomReceipt {
    const eventKey = this.store.eventKey(input);
    if (intent.kind === "fun") {
      this.store.setEntertainmentMode(intent.enabled);
      this.setControlFeedback(
        eventKey,
        intent.enabled
          ? "已开启当前群娱乐模式（强人设，默认关闭深度思考）。"
          : "已关闭娱乐模式，切回主模式（极简同侪风）。",
      );
      return "control";
    }
    if (intent.kind === "delivery") {
      if (intent.deliveryMode === "both" && this.deps.voiceAvailable === false) {
        this.setControlFeedback(eventKey, "当前未配置语音合成（Fish TTS），无法开启语音回复，保持纯文字模式。");
        return "control";
      }
      this.store.setDeliveryMode(intent.deliveryMode);
      this.setControlFeedback(
        eventKey,
        intent.deliveryMode === "text"
          ? "已切换为纯文字模式（关闭语音回复，发 /room delivery both 或「开启语音」恢复）。"
          : "已切换为文字+语音模式（短回复附带语音，发 /room delivery text 或「只发文字」切回纯文字）。",
      );
      return "control";
    }
    if (intent.kind === "delivery_query") {
      const currentDelivery = this.store.deliveryMode() === "both" ? "both" : "text";
      this.setControlFeedback(
        eventKey,
        currentDelivery === "both"
          ? "当前投递模式：文字+语音（both，发 /room delivery text 切为纯文字）"
          : "当前投递模式：纯文字（text，发 /room delivery both 开启语音）",
      );
      return "control";
    }
    if (intent.kind === "fun_query") {
      const funEnabled = this.store.entertainmentMode();
      this.setControlFeedback(
        eventKey,
        funEnabled
          ? "当前对话风格：娱乐模式（强人设，发 /room fun off 切回主模式）"
          : "当前对话风格：主模式（极简同侪风，发 /room fun on 开启娱乐模式）",
      );
      return "control";
    }
    if (intent.kind === "status") {
      return "control";
    }
    if (intent.kind === "stop") {
      try {
        const result = this.store.stopLifecycleByControl(eventKey, this.readyEpoch!, token, this.now());
        if (result.kind === "duplicate") return "duplicate";
        if (result.kind === "rejected") return "rejected";
        this.executionRevision = result.executionRevision;
        this.abortLifecycleWork();
        this.wakeLifecycleGenerations();
        this.wakeLifecycleDelivery();
        this.setControlFeedback(eventKey, "已停止当前回复队列。");
        return "control";
      } catch {
        this.faultWorker("room-lifecycle-stop-failed");
        return "rejected";
      }
    }
    if (intent.kind === "mode_query") {
      const currentMode = this.store.lifecycleControlState().mode === "ambient" ? "ambient" : "mention_only";
      this.setControlFeedback(eventKey, `房间模式：${currentMode}`);
      return "control";
    }
    try {
      const result = this.store.applyLifecycleMode(intent.mode, eventKey, this.readyEpoch!, token, this.now());
      if (result.kind === "duplicate") return "duplicate";
      if (result.kind === "rejected") return "rejected";
      if (result.kind === "ignored") {
        this.setControlFeedback(eventKey, `房间模式已切换为 ${intent.mode}。`);
        return "control";
      }
      this.executionRevision = result.executionRevision;
      this.abortLifecycleWork();
      this.wakeLifecycleGenerations();
      this.wakeLifecycleDelivery();
      this.setControlFeedback(eventKey, `房间模式已切换为 ${intent.mode}。`);
      return "control";
    } catch {
      this.faultWorker("room-lifecycle-mode-failed");
      return "rejected";
    }
  }
  private pruneObservedImageUrls(now: number): void {
    for (const [rowId, entry] of this.recentObservedImageUrls) {
      if (now - entry.createdAt >= RECENT_IMAGE_TTL_MS) {
        this.recentObservedImageUrls.delete(rowId);
      }
    }
    for (const [rowId, entry] of this.recentImageCounts) {
      if (now - entry.createdAt >= RECENT_IMAGE_TTL_MS) {
        this.recentImageCounts.delete(rowId);
      }
    }
  }
  private rememberImageCount(messageRowId: number, count: number, createdAt: number): void {
    if (!Number.isSafeInteger(messageRowId) || messageRowId <= 0 || count <= 0) return;
    this.pruneObservedImageUrls(createdAt);
    this.recentImageCounts.delete(messageRowId);
    this.recentImageCounts.set(messageRowId, { count, createdAt });
    while (this.recentImageCounts.size > 32) {
      const oldest = this.recentImageCounts.keys().next().value;
      if (oldest === undefined) break;
      this.recentImageCounts.delete(oldest);
    }
  }
  private rememberObservedImageUrls(messageRowId: number, platformMessageId: string, createdAt: number,
    urls: readonly string[]): void {
    const id = platformMessageId.trim();
    if (!id || urls.length === 0 || !Number.isFinite(createdAt)) return;
    this.pruneObservedImageUrls(createdAt);
    for (const [existingRowId, existing] of this.recentObservedImageUrls) {
      if (existing.platformMessageId === id || existingRowId === messageRowId) {
        this.recentObservedImageUrls.delete(existingRowId);
      }
    }
    this.recentObservedImageUrls.set(messageRowId, Object.freeze({
      messageRowId,
      platformMessageId: id,
      createdAt,
      urls: Object.freeze([...urls]),
    }));
    const sorted = [...this.recentObservedImageUrls.values()]
      .sort((left, right) => left.createdAt - right.createdAt || left.messageRowId - right.messageRowId);
    const trimmed = sorted.length > RECENT_IMAGE_MAX_ENTRIES
      ? sorted.slice(sorted.length - RECENT_IMAGE_MAX_ENTRIES)
      : sorted;
    this.recentObservedImageUrls.clear();
    for (const entry of trimmed) {
      this.recentObservedImageUrls.set(entry.messageRowId, entry);
    }
  }
  activeIngressAccountKey(): string {
    if (this.online.has(this.config.ingressAccountKey)) return this.config.ingressAccountKey;
    for (const character of this.config.characters) {
      if (this.online.has(character.accountKey)) return character.accountKey;
    }
    return this.config.ingressAccountKey;
  }
  setOnline(accountKey: string, value: boolean): void {
    if (!this.config.characters.some(c => c.accountKey === accountKey)) throw new Error("room-account-unknown");
    const prevIngress = this.activeIngressAccountKey();
    if (value) {
      this.online.add(accountKey);
      if (this.online.size > 0) {
        this.wakeLifecycleGenerations();
        this.wakeLifecycleDelivery();
      }
    } else {
      this.online.delete(accountKey);
      if (this.online.size === 0 || accountKey === prevIngress) {
        this.cancelLifecycleConnectionWork();
      } else {
        this.cancelLifecycleAccountWork(accountKey);
      }
    }
  }
  /** Read-only readiness gate: ready once recovery/control init completes and at least one account is online. */
  get ready(): boolean {
    return !this.closed && this.workerPhase === "ready" && this.online.size > 0;
  }
  private controlResult(kind: RoomControlResult["kind"], action: RoomControlAction, reason: string | null,
    state: RoomControlState, cancelledQueued = 0, cancelledActive = false): RoomControlResult {
    return Object.freeze({ kind, action, reason, mode: state.mode, paused: state.paused, epoch: state.epoch,
      executionRevision: state.executionRevision, sessionExpiresAt: state.sessionExpiresAt,
      cancelledQueued, cancelledActive });
  }
  /** Local deterministic control seam used by tests and owner runtime pause/resume. */
  handleControl(action: RoomControlAction, input: RoomInput, mode?: RoomParticipationMode): RoomControlResult {
    return this.applyRuntimeControl(action, input, mode);
  }
  private applyRuntimeControl(action: RoomControlAction, input: RoomInput, mode?: RoomParticipationMode): RoomControlResult {
    let fallback: RoomControlState;
    try { fallback = this.store.controlState(); }
    catch { fallback = { mode: "mention_only", paused: true, epoch: 0, executionRevision: 0, sessionExpiresAt: null }; }
    if (this.workerPhase !== "ready" || this.closed) {
      return this.controlResult("rejected", action, "room-not-ready", fallback);
    }
    const account = this.config.characters.find(c => c.accountKey === input.accountKey);
    if (!account || input.selfId !== account.selfId || input.groupId !== this.config.groupId
      || !/^[1-9]\d{0,15}$/.test(input.senderId) || !Number.isSafeInteger(Number(input.senderId))
      || this.config.characters.some(c => c.selfId === input.senderId) || !roomInputId(input.messageId)
      || input.unsupported) return this.controlResult("rejected", action, "control_identity_invalid", fallback);
    if (input.senderId !== this.config.ownerId && action !== "stop") {
      return this.controlResult("rejected", action, "control_forbidden", fallback);
    }
    const eventKey = this.store.eventKey(input);
    try {
      const original = this.store.controlResultForEvent(eventKey);
      if (original) return original;
      if (this.store.seenEvent(eventKey)) return this.controlResult("duplicate", action, "duplicate_control", fallback);
    } catch { return this.controlResult("rejected", action, "control_storage_failed", fallback); }
    try { this.store.expireSession(this.now()); }
    catch { return this.controlResult("rejected", action, "control_storage_failed", fallback); }
    const before = this.store.controlState();
    if (action === "status") return this.controlResult("observed", action, null, before);
    const now = this.now();
    const recordOutcome = (kind: "ignored" | "rejected", reason: string): RoomControlResult => {
      try {
        const saved = this.store.applyControl({ eventKey, now, expectedEpoch: this.readyEpoch!,
          expectedRevision: before.executionRevision, bumpRevision: false,
          outcome: { action, kind, reason, cancelledActive: false } });
        if (saved.localResult) return saved.localResult;
        return this.controlResult(saved.kind === "duplicate" ? "duplicate" : "rejected", action,
          saved.kind === "duplicate" ? "duplicate_control" : "control_revision_conflict", saved.state);
      } catch { return this.controlResult("rejected", action, "control_storage_failed", before); }
    };
    let mutation: RoomControlMutation;
    switch (action) {
      case "stop": {
        const queued = this.store.inspectQueue().queuedCount;
        const shouldBump = before.mode !== "mention_only" || before.sessionExpiresAt !== null || queued > 0;
        if (!shouldBump) return recordOutcome("ignored", "already_stopped");
        mutation = { eventKey, now, expectedEpoch: this.readyEpoch!, expectedRevision: before.executionRevision,
          mode: "mention_only", sessionExpiresAt: null, bumpRevision: true, cancelQueuedReason: "control_stop" };
        break;
      }
      case "pause":
        if (before.paused) return recordOutcome("ignored", "already_paused");
        mutation = { eventKey, now, expectedEpoch: this.readyEpoch!, expectedRevision: before.executionRevision,
          paused: true, bumpRevision: true };
        break;
      case "resume":
        if (!before.paused) return recordOutcome("ignored", "not_paused");
        mutation = { eventKey, now, expectedEpoch: this.readyEpoch!, expectedRevision: before.executionRevision,
          paused: false, bumpRevision: false };
        break;
      case "start_session":
      case "extend_session": {
        if (action === "extend_session" && before.mode !== "session") {
          return recordOutcome("rejected", "control_no_session");
        }
        const expires = now + SESSION_MAX_MS;
        mutation = { eventKey, now, expectedEpoch: this.readyEpoch!, expectedRevision: before.executionRevision,
          mode: "session", sessionExpiresAt: expires,
          bumpRevision: before.mode !== "session" || before.sessionExpiresAt !== expires };
        break;
      }
      case "set_mode": {
        if (mode !== "mention_only" && mode !== "session") {
          return recordOutcome("rejected", "control_mode_invalid");
        }
        const expires = mode === "session" ? now + SESSION_MAX_MS : null;
        if (before.mode === mode && before.sessionExpiresAt === expires) {
          return recordOutcome("ignored", "already_in_mode");
        }
        mutation = { eventKey, now, expectedEpoch: this.readyEpoch!, expectedRevision: before.executionRevision,
          mode, sessionExpiresAt: expires, bumpRevision: true };
        break;
      }
      default:
        return this.controlResult("rejected", action, "control_unsupported", before);
    }
    let result;
    try { result = this.store.applyControl({ ...mutation, outcome: { action, kind: "applied", reason: null,
      cancelledActive: false } }); }
    catch { return this.controlResult("rejected", action, "control_storage_failed", before); }
    if (result.kind === "duplicate") return result.localResult
      ?? this.controlResult("duplicate", action, "duplicate_control", result.state);
    if (result.kind === "stale") return this.controlResult("rejected", action, "control_revision_conflict", result.state);
    this.executionRevision = result.state.executionRevision;
    if (action === "resume") this.onLifecyclePauseChange(false);
    if (action === "pause") this.onLifecyclePauseChange(true);
    return this.controlResult("applied", action, null, result.state, result.cancelledQueued, false);
  }
  private permits(text: string): boolean {
    try { return this.deps.permitsText(text) === true; } catch { return false; }
  }
  private permitsPrompt(prompt: Parameters<NonNullable<RoomDependencies["permitsPrompt"]>>[0]): boolean {
    try { return this.deps.permitsPrompt ? this.deps.permitsPrompt(prompt) === true
      : this.permits(prompt.systemPrompt) && this.permits(prompt.messages[0].content); } catch { return false; }
  }
  /** Worker-only lifecycle ingress. Old Session/Stop/Pause/Resume commands are unreachable. */
  receiveLifecycle(input: RoomInput, policy: RoomQueuePolicy): RoomReceipt {
    if (this.consumer !== "lifecycle" || !this.ready || this.closed
      || input.accountKey !== this.activeIngressAccountKey()) return "rejected";
    const token = this.lifecycleOwnerToken;
    if (!token) return "rejected";
    const text = input.text.trim();
    if (input.text.length > 8000 || input.text.includes("\0")
      || (text && !this.permits(text))) return "rejected";
    if (text.startsWith("/room")) {
      if (input.senderId !== this.config.ownerId) return "rejected";
      const dream = /^\/room dream (\S+) (style .+|status|versions|accept|reject|(?:diff|rollback)(?: \d+)?|clear|correct .+)$/u.exec(text);
      if (dream) {
        const role = this.config.characters.find(item => item.id === dream[1] || item.name === dream[1]);
        if (!role) return "rejected";
        const feedback = dreamControl(this.store, role.id, dream[2]!, this.now(), value => this.permits(value));
        this.setControlFeedback(this.store.eventKey(input), feedback);
        return "control";
      }
      const memoryCmd = parseMemoryCommand(text, { permitsText: candidate => this.permits(candidate) });
      if (memoryCmd) {
        if (!this.memoryStore) return "rejected";
        if (memoryCmd.kind === "invalid" || memoryCmd.kind === "rejected") return "rejected";
        const eventKey = this.store.eventKey(input);
        if (memoryCmd.kind === "remember") {
          const remembered = this.memoryStore.remember({
            scope: memoryCmd.scope,
            content: memoryCmd.fact,
            now: this.now(),
          });
          if (!remembered.ok) return "rejected";
          const verb = remembered.action === "updated" ? "已更新" : "已记住";
          this.setControlFeedback(eventKey, `${verb} [${remembered.entry.id}]：${remembered.entry.content}`);
          return "control";
        }
        if (memoryCmd.kind === "forget") {
          const forgotten = this.memoryStore.forget(memoryCmd.query, { now: this.now() });
          const feedback = forgotten.removed.length > 0
            ? `已遗忘 ${forgotten.removed.length} 条长期记忆（剩余 ${forgotten.remaining} 条）。`
            : "未找到匹配的长期记忆。";
          this.setControlFeedback(eventKey, feedback);
          return "control";
        }
        const entries = this.memoryStore.list({ now: this.now() });
        this.setControlFeedback(
          eventKey,
          formatMemorySummary(entries, { permitsText: candidate => this.permits(candidate) }),
        );
        return "control";
      }
      if (/^\/room\s+status$/.test(text)) return this.applyOwnerControlIntent({ kind: "status" }, input, token);
      if (/^\/room\s+qr$/.test(text)) return "control";
      if (/^\/room\s+digest(?:\s+(status|now|force))?$/.test(text)) return "control";
      const funCmd = /^\/room\s+fun(?:\s+(on|off))?$/i.exec(text);
      if (funCmd) {
        return funCmd[1]
          ? this.applyOwnerControlIntent({ kind: "fun", enabled: funCmd[1].toLowerCase() === "on" }, input, token)
          : this.applyOwnerControlIntent({ kind: "fun_query" }, input, token);
      }
      const deliveryCmd = /^\/room\s+delivery(?:\s+(text|both))?$/i.exec(text);
      if (deliveryCmd) {
        return deliveryCmd[1]
          ? this.applyOwnerControlIntent({ kind: "delivery", deliveryMode: deliveryCmd[1].toLowerCase() as "text" | "both" }, input, token)
          : this.applyOwnerControlIntent({ kind: "delivery_query" }, input, token);
      }
      if (/^\/room\s+text$/i.test(text)) {
        return this.applyOwnerControlIntent({ kind: "delivery", deliveryMode: "text" }, input, token);
      }
      const voiceCmd = /^\/room\s+voice(?:\s+(on|off))?$/i.exec(text);
      if (voiceCmd) {
        const enabled = voiceCmd[1] ? voiceCmd[1].toLowerCase() === "on" : true;
        return this.applyOwnerControlIntent({ kind: "delivery", deliveryMode: enabled ? "both" : "text" }, input, token);
      }
      if (/^\/room\s+stop$/.test(text)) {
        return this.applyOwnerControlIntent({ kind: "stop" }, input, token);
      }
      const command = /^\/room\s+mode(?:\s+(mention_only|ambient))?$/.exec(text);
      if (!command) return "rejected";
      if (command[1] === undefined) return this.applyOwnerControlIntent({ kind: "mode_query" }, input, token);
      return this.applyOwnerControlIntent({ kind: "mode", mode: command[1] as "mention_only" | "ambient" }, input, token);
    }
    const deliveryMode = this.store.deliveryMode();
    if (deliveryMode !== "text" && deliveryMode !== "both") return "rejected";
    if (deliveryMode === "both" && this.deps.voiceAvailable === false) return "rejected";
    try {
      const explicitCharacterIds = [...new Set((input.mentions ?? []).flatMap(id => {
        const character = this.config.characters.find(item => item.selfId === id);
        return character ? [character.id] : [];
      }))];
      if (input.senderId === this.config.ownerId && explicitCharacterIds.length > 0 && !(input.images?.length)) {
        const preference = /^以后(?:回答|回复|讲技术)(?:请)?(通俗|精简|深入)(?:一点|一些|点)?[。！!]?$/u.exec(text);
        if (preference && explicitCharacterIds.length === 1 && !input.replyToMessageId) {
          const feedback = dreamControl(this.store, explicitCharacterIds[0]!, "style " + preference[1],
            this.now(), value => this.permits(value));
          this.setControlFeedback(this.store.eventKey(input), feedback);
          return "control";
        }
        const intent = parseOwnerControlIntent(text);
        if (intent) {
          return this.applyOwnerControlIntent(intent, input, token);
        }
      }
      const quoted = input.mentions?.length || input.replyToMessageId === undefined
        || !isQuotedContinuation(input.text)
        ? undefined : this.store.trustedLifecycleReplyTarget(input.replyToMessageId);
      const quotedCharacter = quoted && this.config.characters.find(character =>
        character.id === quoted.speakerId && character.accountKey === quoted.accountKey);
      const rawSelected = explicitCharacterIds.length
        ? explicitCharacterIds : quotedCharacter ? [quotedCharacter.id] : [];
      const selectedCharacterIds = Object.freeze(rawSelected.filter(id => {
        const character = this.config.characters.find(item => item.id === id);
        return Boolean(character && this.online.has(character.accountKey));
      }));
      const lifecycleMode = this.lifecycleControl().mode;
      const admitted: LifecycleAdmission = this.store.acceptLifecycleInput(input, {
        ownerToken: token, expectedEpoch: this.readyEpoch!, now: this.now(),
        source: selectedCharacterIds.length ? "direct" : lifecycleMode === "ambient" ? "ambient" : "direct",
        characterIds: selectedCharacterIds,
        admissionReason: explicitCharacterIds.length && selectedCharacterIds.length ? "explicit_direct"
          : quotedCharacter && selectedCharacterIds.length ? "quoted_direct" : null,
        enqueue: selectedCharacterIds.length > 0, deliveryMode, policy,
      });
      if (admitted.messageRowId !== undefined) {
        this.memoryDistiller?.notifyActivity(this.now());
      }
      if (admitted.messageRowId !== undefined && input.images?.length) {
        const imageTimestamp = this.now();
        this.rememberImageCount(admitted.messageRowId, input.images.length, imageTimestamp);
        if (admitted.kind === "record_only") {
          this.rememberObservedImageUrls(admitted.messageRowId, input.messageId, imageTimestamp, input.images);
        }
      }
      if (admitted.kind === "enqueue") {
        if (admitted.request && input.images?.length) {
          this.lifecycleInputImages.set(admitted.request.requestId, Object.freeze([...input.images]));
        }
        this.wakeLifecycleGenerations();
        return "scheduled";
      }
      if (admitted.kind === "record_only" && lifecycleMode === "ambient" && admitted.messageRowId !== undefined) {
        this.scheduleAmbientOpportunity(admitted.messageRowId, policy,
          Boolean(input.mentions?.length || input.replyToMessageId !== undefined));
      }
      return admitted.kind === "duplicate" ? "duplicate"
        : admitted.kind === "record_only" ? "observed" : "rejected";
    } catch {
      this.faultWorker("room-lifecycle-admission-failed");
      return "rejected";
    }
  }
  lifecycleStatus() {
    const phase = this.workerPhase;
    let paused: boolean | null = null;
    let ingressReady = false;
    let faultReason = phase === "faulted" ? this.lastError : null;
    let audioFenceReason: "audio_in_flight" | "audio_result_unknown" | "storage_unavailable" | null = null;
    const audioInFlight = this.lifecycleAudioInFlight();
    if (phase !== "closed") {
      try {
        paused = this.lifecycleControl().paused;
        ingressReady = this.ready && !paused && this.lifecycleOwnerLive();
      } catch { faultReason ??= "storage_unavailable"; }
      try {
        const fence = this.store.lifecycleAudioFenceInfo();
        if (fence) audioFenceReason = this.lifecycleAudioObservations.has(fence.attemptId)
          ? "audio_in_flight" : "audio_result_unknown";
      } catch { audioFenceReason = "storage_unavailable"; }
    }
    return { phase, paused, ingressReady, textCanProgress: ingressReady && !audioInFlight, audioFenceReason, faultReason };
  }

  status() {
    try { this.store.expireSession(this.now()); } catch { /* Status remains read-only on storage failure. */ }
    const state = this.store.state(), control = this.store.controlState();
    return { execution: this.consumer, ready: this.ready, deliveryHold: this.store.deliveryHold(),
      paused: control.paused, epoch: state.epoch, voice: Boolean(state.voice),
      mode: control.mode, executionRevision: control.executionRevision, sessionExpiresAt: control.sessionExpiresAt,
      busy: this.lifecycleGenerations.size > 0 || Boolean(this.lifecycleDelivery),
      observedPending: 0, lastError: this.lastError,
      characters: this.config.characters.map(c => c.name), counts: this.store.counts(),
      automaticStopped: false,
      deliveryMode: this.store.deliveryMode() };
  }
  /**
   * Worker-only lifecycle startup. The same process, QQ adapter and SQLite
   * store remain authoritative.
   */
  startLifecycleProductionWorker(options: RoomLifecycleWorker): Promise<void> {
    if (this.startupPromise || this.closed) return Promise.reject(new Error("room-consumer-conflict"));
    if (!options || typeof options.dispatch !== "function" || typeof options.model?.generate !== "function"
      || typeof options.beginClose !== "function" || typeof options.sealObservations !== "function"
      || (options.ambientPlanner !== undefined && typeof options.ambientPlanner.plan !== "function")
      || !Number.isInteger(options.apiTimeoutMs) || options.apiTimeoutMs < 100
      || options.apiTimeoutMs > 60000) return Promise.reject(new Error("room-worker-port-invalid"));
    this.workerPhase = "starting";
    this.closePolicy = checkClosePolicy(options.closePolicy);
    this.lifecycleWorker = options;
    if (options.memoryStore !== undefined) this.memoryStore = options.memoryStore;
    if (options.memoryDistiller !== undefined) this.memoryDistiller = options.memoryDistiller;
    if (options.memoryCompactor !== undefined) this.memoryCompactor = options.memoryCompactor;
    this.store.setLifecyclePauseListener(paused => this.onLifecyclePauseChange(paused));
    this.store.beginDeliveryExecution();
    const fence = {};
    this.startupFence = fence;
    const isStarting = () => !this.closed && this.workerPhase === "starting" && this.startupFence === fence;
    this.startupPromise = Promise.resolve().then(() => {
      if (!isStarting()) return;
      const now = this.now();
      const expectedEpoch = this.store.state().epoch;
      this.store.recoverLifecycle(now);
      if (!isStarting()) return;
      const ownerToken = randomUUID();
      const leaseUntil = now + LIFECYCLE_OWNER_LEASE_MS;
      const control = this.store.initializeLifecycleControl(expectedEpoch, now, ownerToken, leaseUntil);
      if (!isStarting()) return;
      if (control.epoch !== expectedEpoch) throw new Error("room-lifecycle-recovery-invalid");
      this.lifecycleOwnerToken = ownerToken;
      this.readyEpoch = control.epoch;
      this.executionRevision = control.executionRevision;
      this.startupFence = undefined;
      this.workerPhase = "ready";
      this.startLifecycleLease();
      this.startLifecycleRetention();
      this.wakeLifecycleGenerations();
      this.wakeLifecycleDelivery();
    }).catch(error => {
      this.faultWorker("room-lifecycle-startup-failed");
      throw error;
    });
    return this.startupPromise;
  }
  private startLifecycleRetention(): void {
    this.stopLifecycleRetention();
    const timer = setInterval(() => {
      if (this.workerPhase !== "ready" || this.closed) return;
      try { this.store.cleanupBodyRetention(this.now()); }
      catch { /* Retention cleanup is best-effort and never faults live delivery. */ }
    }, LIFECYCLE_RETENTION_INTERVAL_MS);
    timer.unref();
    this.lifecycleRetentionTimer = timer;
  }
  private stopLifecycleRetention(): void {
    if (this.lifecycleRetentionTimer !== undefined) clearInterval(this.lifecycleRetentionTimer);
    this.lifecycleRetentionTimer = undefined;
  }
  private startLifecycleLease(): void {
    this.stopLifecycleLease();
    const every = Math.max(100, Math.floor(LIFECYCLE_OWNER_LEASE_MS / 3));
    const timer = setInterval(() => {
      const token = this.lifecycleOwnerToken;
      if (!token || this.consumer !== "lifecycle" || this.workerPhase !== "ready" || this.closed) return;
      try {
        const now = this.now();
        this.store.renewLifecycleOwner(token, now + LIFECYCLE_OWNER_LEASE_MS, now);
      } catch {
        this.faultWorker("room-lifecycle-owner-lost");
      }
    }, every);
    timer.unref();
    this.lifecycleLeaseTimer = timer;
  }
  private stopLifecycleLease(): void {
    if (this.lifecycleLeaseTimer !== undefined) clearInterval(this.lifecycleLeaseTimer);
    this.lifecycleLeaseTimer = undefined;
  }
  private lifecycleControl(): LifecycleControlState {
    return this.store.lifecycleControlState();
  }
  private lifecycleOwnerLive(now = this.now()): boolean {
    const token = this.lifecycleOwnerToken;
    return Boolean(token && this.consumer === "lifecycle" && this.workerPhase === "ready"
      && !this.closed && this.store.lifecycleOwnerValid(token, now));
  }
  private lifecycleRevisionLive(revision: number, accountKey?: string): boolean {
    try {
      const control = this.lifecycleControl();
      return this.lifecycleOwnerLive() && !control.paused && control.executionRevision === revision
        && control.epoch === this.readyEpoch
        && this.online.size > 0
        && (accountKey === undefined || this.online.has(accountKey));
    } catch { return false; }
  }
  /**
   * Strict reads let the delivery pump distinguish a storage outage from a
   * genuine execution fence that already owns settlement.
   */
  private lifecycleOwnerLiveStrict(now = this.now()): boolean {
    const token = this.lifecycleOwnerToken;
    if (!token || this.consumer !== "lifecycle" || this.workerPhase !== "ready" || this.closed) return false;
    try {
      return this.store.lifecycleOwnerValid(token, now);
    } catch (error) {
      throw new RoomLifecycleStorageError("lifecycle_owner_read_failed", error);
    }
  }
  private lifecycleRevisionLiveStrict(revision: number, accountKey?: string): boolean {
    let control: ReturnType<VoiceRoom["lifecycleControl"]>;
    try {
      control = this.lifecycleControl();
    } catch (error) {
      throw new RoomLifecycleStorageError("lifecycle_control_read_failed", error);
    }
    return this.lifecycleOwnerLiveStrict() && !control.paused && control.executionRevision === revision
      && control.epoch === this.readyEpoch
      && this.online.size > 0
      && (accountKey === undefined || this.online.has(accountKey));
  }
  private onLifecyclePauseChange(paused: boolean): void {
    if (this.consumer !== "lifecycle" || this.closed) return;
    try { this.executionRevision = this.lifecycleControl().executionRevision; }
    catch { return; }
    if (paused) {
      this.abortLifecycleWork();
      const token = this.lifecycleOwnerToken;
      if (token) {
        try { this.store.suspendLifecycleGenerations(token, this.now()); }
        catch { /* The owner/epoch fence already ends this work. */ }
      }
      return;
    }
    this.wakeLifecycleGenerations();
    this.wakeLifecycleDelivery();
  }
  private abortLifecycleWork(): void {
    this.lifecycleTranslationPrompts.clear();
    this.lifecycleForwardNodes.clear();
    this.lifecycleInputImages.clear();
    for (const generation of this.lifecycleGenerations.values()) generation.controller.abort();
    this.lifecycleDelivery?.controller.abort();
    this.clearAmbientTimers();
    this.ambientPlan?.controller.abort();
    this.lifecycleWakeRequested = false;
    this.lifecycleDeliveryWakeRequested = false;
  }
  private cancelLifecycleConnectionWork(): void {
    if (this.closed || this.workerPhase === "closed" || this.workerPhase === "faulted") return;
    try {
      this.store.cancelLifecycleAll("connection_lost", this.now());
      this.executionRevision = this.lifecycleControl().executionRevision;
      this.abortLifecycleWork();
      this.wakeLifecycleGenerations();
      this.wakeLifecycleDelivery();
    } catch {
      this.faultWorker("room-lifecycle-disconnect-cancel-failed");
    }
  }
  private cancelLifecycleAccountWork(accountKey: string): void {
    if (this.closed || this.workerPhase === "closed" || this.workerPhase === "faulted") return;
    for (const generation of this.lifecycleGenerations.values()) {
      if (generation.claim.character.accountKey === accountKey) {
        generation.controller.abort();
      }
    }
    if (this.lifecycleDelivery?.accountKey === accountKey) {
      this.lifecycleDelivery.controller.abort();
    }
    this.wakeLifecycleGenerations();
    this.wakeLifecycleDelivery();
  }
  private scheduleAmbientOpportunity(anchorRowId: number, policy: RoomQueuePolicy, blocked: boolean): void {
    if (this.consumer !== "lifecycle" || !this.lifecycleWorker?.ambientPlanner || this.closed) return;
    const anchor = this.store.historyMessage(anchorRowId);
    if (!anchor || anchor.speakerType !== "user" || anchor.createdAt === undefined) return;
    const now = this.now();
    const quietAt = anchor.createdAt + this.config.limits.ambientQuietMs;
    this.queueAmbientTimer(anchorRowId, policy, blocked, quietAt - now);
  }
  private queueAmbientTimer(anchorRowId: number, policy: RoomQueuePolicy, blocked: boolean, delayMs: number): void {
    const timer = setTimeout(() => {
      this.ambientTimers.delete(timer);
      void this.runAmbientOpportunity(anchorRowId, policy, blocked).catch(() => {
        this.faultWorker("room-ambient-opportunity-failed");
      });
    }, Math.max(0, delayMs));
    timer.unref();
    this.ambientTimers.add(timer);
  }
  private clearAmbientTimers(): void {
    for (const timer of this.ambientTimers) clearTimeout(timer);
    this.ambientTimers.clear();
  }
  private ambientOpportunityStopped(signal: AbortSignal, revision: number): boolean {
    if (signal.aborted || this.closed) return true;
    try {
      const control = this.lifecycleControl();
      return control.paused || control.mode !== "ambient" || !this.lifecycleRevisionLive(revision);
    } catch { return true; }
  }
  /** Deterministic offline seam; production opportunities are timer-driven. */
  ambientOpportunityForTest(anchorRowId: number, policy: RoomQueuePolicy, blocked = false): Promise<void> {
    if (this.consumer !== "lifecycle" || this.closed) return Promise.reject(new Error("room-ambient-not-ready"));
    return this.runAmbientOpportunity(anchorRowId, policy, blocked);
  }
  ambientAdmissionForTest(anchorRowId: number, characterIds: readonly string[],
    policy: RoomQueuePolicy): LifecycleAdmission {
    if (this.consumer !== "lifecycle" || !this.lifecycleOwnerToken || this.readyEpoch === undefined
      || this.closed) throw new Error("room-ambient-not-ready");
    const deliveryMode = this.store.deliveryMode();
    if (deliveryMode !== "text" && deliveryMode !== "both") throw new Error("room-ambient-delivery-invalid");
    const eventKey = createHash("sha256")
      .update(`test:${anchorRowId}:${[...characterIds].join(",")}`, "utf8").digest("hex");
    return this.store.acceptAmbientLifecycle(anchorRowId, characterIds, {
      ownerToken: this.lifecycleOwnerToken,
      expectedEpoch: this.readyEpoch,
      now: this.now(),
      policy,
      deliveryMode,
      eventKey,
    });
  }
  ambientClaimForTest(limit = 4): readonly LifecycleGenerationClaim[] {
    if (this.consumer !== "lifecycle" || !this.lifecycleOwnerToken || this.readyEpoch === undefined
      || this.closed) throw new Error("room-ambient-not-ready");
    return this.store.claimLifecycleGenerations(limit, this.lifecycleOwnerToken, this.readyEpoch, this.now());
  }
  private ambientParticipationNotice(code: RoomAmbientParticipationNotice["code"], anchorRowId: number): void {
    try { this.deps.onAmbientParticipation?.({ code, anchorRowId }); } catch { /* Observer only. */ }
  }
  private async runAmbientOpportunity(anchorRowId: number, policy: RoomQueuePolicy,
    blocked: boolean): Promise<void> {
    if (this.ambientPlan || this.consumer !== "lifecycle" || this.closed || this.workerPhase !== "ready") return;
    const planner = this.lifecycleWorker?.ambientPlanner;
    if (!planner) return;
    try {
      const now = this.now();
      const control = this.lifecycleControl();
      if (control.paused || control.mode !== "ambient") return;
      const anchor = this.store.historyMessage(anchorRowId);
      if (!anchor || anchor.speakerType !== "user" || anchor.createdAt === undefined
        || now - anchor.createdAt < this.config.limits.ambientQuietMs) return;
      if (!this.store.ambientAnchorCurrent(anchorRowId)) {
        this.ambientParticipationNotice("ambient_stale_anchor", anchorRowId);
        return;
      }
      const history = this.store.historyPage(Math.min(ROOM_HISTORY_PAGE_LIMIT, Math.max(this.config.limits.historyPageRows,
        this.config.limits.ambientMessages + 2)));
      const batch = this.store.ambientHumanBatch(anchorRowId,
        anchor.createdAt - Math.max(this.config.limits.ambientQuietMs, 120_000),
        Math.min(ROOM_HISTORY_PAGE_LIMIT, Math.max(this.config.limits.historyPageRows,
          this.config.limits.ambientMessages + 2)));
      const pending = batch.at(-1)?.id === anchorRowId ? batch : Object.freeze([anchor]);
      const participation = this.participationPolicy.decide({
        history,
        pendingIds: pending.map(row => row.id),
        now,
        observedAt: anchor.createdAt,
        lastAttemptAt: this.store.state().ambient_at,
        online: this.online,
        paused: control.paused,
        stopped: false,
        busy: this.lifecycleGenerations.size > 0 || Boolean(this.store.lifecycleHeadRequest()),
        blockedTarget: blocked,
        hasBudget: this.store.canSpend("model", now, 1) && this.store.canSpend("send", now),
      });
      if (!participation.shouldReply) {
        this.ambientParticipationNotice(`ambient_rule_${participation.reason}`, anchorRowId);
        return;
      }
      const onlineCharacters = this.config.characters.filter(character => this.online.has(character.accountKey));
      if (!onlineCharacters.length) return;
      const historyRows = this.store.historyPage(AMBIENT_HISTORY_LIMIT, { beforeId: anchorRowId });
      if (pending.some(row => !this.permits(row.text)) || historyRows.some(row => !this.permits(row.text))) return;
      let characters;
      try {
        characters = ambientPlannerCharacters(onlineCharacters, character => {
          const persona = this.deps.persona(character);
          if (typeof persona !== "string" || !this.permits(persona)) throw new Error("room-ambient-private");
          return persona;
        });
      } catch { return; }
      const input = buildAmbientPlannerInput(anchor.text,
        ambientPlannerHistory(historyRows, anchorRowId, this.config.characters), characters,
        0);
      const prompt = createAmbientPlannerPrompt(input);
      if (!this.permits(prompt.systemPrompt) || !this.permits(prompt.messages[0].content)) return;
      const contextKey = ambientPlannerContextKey(input);
      if (this.store.ambientCursor()?.contextKey === contextKey) return;
      const revision = control.executionRevision;
      const attemptAt = this.now();
      if (!this.store.spend("model", attemptAt, 1)) {
        this.store.ambientAttempt(attemptAt);
        this.recordAmbientOutcome(contextKey, "technical_defer");
        this.ambientParticipationNotice("ambient_model_budget_deferred", anchorRowId);
        return;
      }
      this.store.ambientAttempt(attemptAt);
      const controller = new AbortController();
      const promise = this.planAmbientOpportunity(planner, {
        anchorRowId, policy, input, prompt, contextKey, revision, controller,
        groupQuestion: participation.reason === "group-question",
      });
      this.ambientPlan = Object.freeze({ controller, promise });
      try { await promise; }
      finally { if (this.ambientPlan?.promise === promise) this.ambientPlan = undefined; }
    } catch {
      if (!this.closed) this.faultWorker("room-ambient-opportunity-failed");
    }
  }
  private async planAmbientOpportunity(planner: RoomAmbientPlanner, request: {
    anchorRowId: number; policy: RoomQueuePolicy; input: ReturnType<typeof buildAmbientPlannerInput>;
    prompt: ReturnType<typeof createAmbientPlannerPrompt>; contextKey: string; revision: number;
    controller: AbortController; groupQuestion: boolean;
  }): Promise<void> {
    let raw: unknown;
    try {
      raw = await this.callLifecycle(request.controller.signal, this.config.limits.requestTimeoutMs,
        signal => planner.plan(request.input, request.prompt, signal));
    } catch {
      if (this.ambientOpportunityStopped(request.controller.signal, request.revision)) return;
      this.recordAmbientOutcome(request.contextKey, "technical_defer");
      return;
    }
    if (this.ambientOpportunityStopped(request.controller.signal, request.revision)) return;
    const decision = checkedAmbientPlannerDecision(raw, request.input);
    if (!decision) {
      this.recordAmbientOutcome(request.contextKey, "technical_defer");
      return;
    }
    if (decision.kind === "skip") {
      this.recordAmbientOutcome(request.contextKey, "skip");
      this.ambientParticipationNotice("ambient_planner_skip", request.anchorRowId);
      return;
    }
    const deliveryMode = this.store.deliveryMode();
    if (deliveryMode !== "text" && deliveryMode !== "both") return;
    const characterIds = request.groupQuestion ? decision.characterIds.slice(0, 1) : decision.characterIds;
    let admission: LifecycleAdmission;
    try {
      admission = this.store.acceptAmbientLifecycle(request.anchorRowId, characterIds, {
        ownerToken: this.lifecycleOwnerToken!,
        expectedEpoch: this.readyEpoch!,
        now: this.now(),
        policy: request.policy,
        deliveryMode,
        eventKey: request.contextKey,
        admissionReason: request.groupQuestion ? "ambient_group_question" : null,
      });
    } catch {
      this.faultWorker("room-ambient-admission-failed");
      return;
    }
    if (admission.kind === "enqueue") {
      this.recordAmbientOutcome(request.contextKey, decision.kind);
      this.wakeLifecycleGenerations();
    } else if (admission.kind === "duplicate") {
      this.recordAmbientOutcome(request.contextKey, decision.kind);
    } else if (admission.reason !== "paused" && admission.reason !== "busy" && admission.reason !== "mode") {
      this.recordAmbientOutcome(request.contextKey, "technical_defer");
      if (admission.reason === "stale_anchor") this.ambientParticipationNotice("ambient_stale_anchor", request.anchorRowId);
    }
  }
  private recordAmbientOutcome(contextKey: string, outcome: "skip" | "join" | "initiate" | "technical_defer"): void {
    try { this.store.recordAmbientCursor(contextKey, outcome, this.now()); }
    catch { this.faultWorker("room-ambient-cursor-failed"); }
  }
  private lifecyclePrompt(character: RoomCharacter, request: LifecycleRequest,
    maxSegments = 2, maxChars = this.config.limits.maxTextChars,
    options: {
      deep?: boolean;
      entertainmentMode?: boolean;
      webEvidence?: readonly WebEvidenceItem[];
      quotedMessage?: RoomMessage;
      imageNotice?: LifecycleImageNotice;
    } = {}): RoomPrompt {
    const target = this.store.historyMessage(request.messageRowId);
    if (!target) throw new Error("room-lifecycle-target-missing");
    const persona = this.deps.persona(character);
    if (!this.permits(persona)) throw new Error("lifecycle_persona_privacy_rejected");
    const deep = Boolean(options.deep);
    const lifecycleOutputReserve = deep
      ? Math.min(
        Math.max(this.config.limits.outputTokens, 4096),
        ROOM_LIFECYCLE_DEEP_MAX_TOKENS,
        Math.max(this.config.limits.outputTokens, this.config.limits.contextTokens - 2048),
      )
      : Math.min(
        Math.max(this.config.limits.outputTokens, ROOM_LIFECYCLE_MAX_TOKENS),
        Math.max(this.config.limits.outputTokens, this.config.limits.contextTokens - 1025),
      );
    const candidates = this.store.promptHistory(target, this.now(), options.quotedMessage?.id);
    const base = buildRoomPromptFromPages(character, persona, target,
      (limit, beforeId) => candidates.filter(row => beforeId === undefined || row.id < beforeId).slice(-limit),
      { ...this.config.limits, outputTokens: lifecycleOutputReserve }, {
        now: this.now(),
        quotedMessage: options.quotedMessage,
        webEvidence: options.webEvidence,
      });
    const payload = JSON.parse(base.messages[0].content) as Record<string, unknown>;
    delete payload.search;
    delete payload.github;
    delete payload.directPage;
    // The rolling summary of what fell out of the window rides in the payload, so the same
    // budget and privacy checks that cover the window cover it. A read that fails only costs
    // the turn its background: the window below is complete on its own.
    try {
      const summary = this.store.memorySummary();
      const summaryText = summary && summary.lastMessageId < target.id
        && (recallsHistory(target.text) || (target.createdAt ?? this.now()) - summary.lastMessageAt <= ROOM_HISTORY_GAP_MS)
        ? summary.text : undefined;
      if (typeof summaryText === "string" && summaryText.trim() && this.permits(summaryText)) {
        payload.summaryBlock = summaryText.trim();
      }
    } catch { /* No summary this turn. */ }
    const now = this.now();
    this.pruneObservedImageUrls(now);
    const cachedImages = this.recentImageCache.list(now);
    const imageCountForRow = (rowId: unknown): number => {
      if (typeof rowId !== "number" || !Number.isSafeInteger(rowId)) return 0;
      const hit = cachedImages.find(entry => entry.messageRowId === rowId);
      if (hit) return hit.count;
      return this.recentImageCounts.get(rowId)?.count ?? 0;
    };
    if (payload.quotedMessage && typeof payload.quotedMessage === "object") {
      const quoted = payload.quotedMessage as { id?: unknown; text?: unknown };
      const imgCount = imageCountForRow(quoted.id);
      if (imgCount > 0 && typeof quoted.text === "string") {
        quoted.text = displayTextWithImagePlaceholder(quoted.text, imgCount);
      }
    }
    if (Array.isArray(payload.visibleHistory)) {
      for (const item of payload.visibleHistory as Array<{ id?: unknown; text?: unknown }>) {
        const imgCount = imageCountForRow(item.id);
        if (imgCount > 0 && typeof item.text === "string") {
          item.text = displayTextWithImagePlaceholder(item.text, imgCount);
        }
      }
    }
    if (options.imageNotice) {
      payload.attachedImageCount = options.imageNotice.kind === "partial"
        ? options.imageNotice.loaded + options.imageNotice.failed
        : options.imageNotice.count;
    }
    const imageInstruction = (() => {
      const notice = options.imageNotice;
      if (!notice) return "";
      if (notice.kind === "loaded") {
        return `\n图片说明：用户本次附带了 ${notice.count} 张图片且已成功加载到输入中。请直接结合图片内容与文字作答，不要编造图中不存在的细节。`;
      }
      if (notice.kind === "partial") {
        return `\n图片说明：用户附带了多张图片，其中 ${notice.loaded} 张已加载、${notice.failed} 张读取失败。请仅基于已加载的图片作答，并坦诚说明部分图片未能读取，不要猜测失败图片的内容。`;
      }
      if (notice.kind === "fetch_failed") {
        return `\n图片说明：用户附带了 ${notice.count} 张图片，但本次图片读取失败或无法访问。请坦诚告知无法查看该图片，绝不要猜测图片内容，并继续回答文字问题（如有）。`;
      }
      return `\n图片说明：用户附带了 ${notice.count} 张图片，但当前未启用看图（多模态）能力。请坦诚告知当前无法查看图片，绝不要猜测图片内容，并继续回答文字问题（如有）。`;
    })();
    const ambient = request.source === "ambient";
    const maxInputTokens = this.config.limits.contextTokens - lifecycleOutputReserve - 1024
      - ROOM_LIFECYCLE_PROTOCOL_RESERVE_TOKENS;
    const profileTokenBudget = maxInputTokens > 0
      ? Math.min(DEFAULT_PROFILE_MAX_TOKENS, Math.max(0, Math.floor(maxInputTokens * 0.25)))
      : DEFAULT_PROFILE_MAX_TOKENS;
    const roomMemoryTokenBudget = maxInputTokens > 0
      ? Math.min(DEFAULT_ROOM_MEMORY_MAX_TOKENS, Math.max(0, Math.floor(maxInputTokens * 0.10)))
      : DEFAULT_ROOM_MEMORY_MAX_TOKENS;
    const selectedMemories = this.memoryStore && profileTokenBudget > 0
      ? this.memoryStore.selectPromptMemories({
        queryText: target.text,
        senderKey: request.senderKey,
        maxMemberTokens: profileTokenBudget,
        ownsSource: (id, sender) => {
          const row = this.store.historyMessage(id);
          return row?.speakerType === "user" && row.speakerId === sender;
        },
        maxRoomTokens: roomMemoryTokenBudget,
        now,
        permitsText: text => this.permits(text),
      })
      : { memberProfile: [], roomContext: [] };
    if (!options.entertainmentMode && !ambient) {
      const focus = dreamFocus(this.store, character.id, target.text, now, value => this.permits(value));
      if (focus) payload.dreamFocus = focus;
    }
    let style = options.entertainmentMode || ambient ? "" : dreamStyle(this.store, character.id, value => this.permits(value));
    let selectedRoomMemories = [...selectedMemories.roomContext];
    let selectedMemberMemories = [...selectedMemories.memberProfile];
    /** The dynamic parts of one turn, kept apart so a renderer never parses the joined string. */
    const buildPromptParts = (
      roomEntries: typeof selectedRoomMemories,
      memberEntries: typeof selectedMemberMemories,
    ): RoomPromptParts => {
      const roomMemoryBlock = roomEntries.length > 0
        ? formatRoomMemoryBlock(roomEntries, { permitsText: text => this.permits(text) })
        : "";
      const memberProfileBlock = memberEntries.length > 0
        ? formatMemberProfileBlock(memberEntries, { permitsText: text => this.permits(text) })
        : "";
      const memoryCombined = [roomMemoryBlock, memberProfileBlock].filter(Boolean).join("\n\n");
      const rawProjectSummary = this.lifecycleWorker?.projectInfo?.compactSummary().trim() ?? "";
      return Object.freeze({
        characterName: character.name,
        persona,
        ...(style ? { dreamStyle: style } : {}),
        ...(rawProjectSummary && this.permits(rawProjectSummary) ? { projectSummary: rawProjectSummary } : {}),
        ...(memoryCombined ? { memoryBlock: memoryCombined } : {}),
        ...(imageInstruction ? { imageNotice: imageInstruction.replace(/^\n图片说明：/, "").trim() } : {}),
        isAmbient: ambient,
      });
    };
    /** The audited text: every part joined. Privacy checks and budget estimates read this. */
    const joinSystemPrompt = (parts: RoomPromptParts): string => [
      `当前角色：${parts.characterName}`,
      `## 角色人设\n${parts.persona ?? ""}`,
      ...(parts.dreamStyle ? [parts.dreamStyle] : []),
      ...(parts.projectSummary ? [`## 运行态概览\n${parts.projectSummary}`] : []),
      ...(parts.memoryBlock ? [`## 长期记忆（跨天事实与偏好）\n${parts.memoryBlock}`] : []),
      ...(parts.isAmbient ? ["这是主动参与的候选回复。"] : []),
      ...(parts.imageNotice ? [`图片说明：${parts.imageNotice}`] : []),
    ].join("\n\n");
    const hasTools = request.source === "direct" && Boolean(this.lifecycleWorker?.web);
    if (deep || !options.entertainmentMode) {
      payload.outputProtocol = `Return ONLY one JSON object matching {"kind":"reply","segments":["paragraph 1",...]}. `
        + `Use 1 to 5 natural segments matching the depth and mood of the request (hard upper bound ${maxSegments}). `
        + `Each segment must be non-empty and at most ${maxChars} Unicode characters. A real explicit @ must not be skipped.`;
    } else {
      const segmentRule = maxSegments === 1 ? "exactly one segment" : "one or two character lines";
      payload.outputProtocol = `Return ONLY one JSON object matching {"kind":"skip"} or `
        + `{"kind":"reply","segments":[${maxSegments === 1 ? '"one short segment"' : '"one or two character lines"'}]}. `
        + `Use ${segmentRule}. Each segment must be non-empty and at most ${maxChars} Unicode characters. ${hasTools ? "No " : "No tools, "}URLs, markdown, `
        + `role prefixes, or extra fields. ` + (ambient ? "Choose skip if there is no appropriate reply."
          : "A real explicit @ must not be skipped.");
    }
    let promptParts = buildPromptParts(selectedRoomMemories, selectedMemberMemories);
    let systemPrompt = joinSystemPrompt(promptParts);
    const history = Array.isArray(payload.visibleHistory)
      ? [...(payload.visibleHistory as Array<{ id?: unknown }>)] : [];
    let content = JSON.stringify(payload);
    if (payload.dreamFocus && maxInputTokens > 0 && estimateTokens(systemPrompt + "\n" + content) > maxInputTokens) {
      delete payload.dreamFocus;
      content = JSON.stringify(payload);
    }
    if (style && maxInputTokens > 0 && estimateTokens(systemPrompt + "\n" + content) > maxInputTokens) {
      style = "";
      promptParts = buildPromptParts(selectedRoomMemories, selectedMemberMemories);
      systemPrompt = joinSystemPrompt(promptParts);
    }
    // The summary goes before any window row: a shorter window still reads correctly, while a
    // dropped summary loses the whole earlier conversation and the omission note below only
    // says how many rows were left out.
    if (maxInputTokens > 0 && payload.summaryBlock !== undefined
      && estimateTokens(systemPrompt + "\n" + content) > maxInputTokens) {
      delete payload.summaryBlock;
      content = JSON.stringify(payload);
    }
    while (maxInputTokens > 0 && history.length > 1
      && estimateTokens(systemPrompt + "\n" + content) > maxInputTokens) {
      const trimIndex = history.findIndex(item => item.id !== target.id);
      if (trimIndex < 0) break;
      history.splice(trimIndex, 1);
      payload.visibleHistory = history;
      // Rows dropped here were counted as shown, so the omission note has to grow with them.
      const alreadyOmitted = typeof payload.omittedHistory === "number" && Number.isSafeInteger(payload.omittedHistory)
        ? payload.omittedHistory : 0;
      payload.omittedHistory = alreadyOmitted + 1;
      content = JSON.stringify(payload);
    }
    while (maxInputTokens > 0 && (selectedRoomMemories.length > 0 || selectedMemberMemories.length > 0)
      && estimateTokens(systemPrompt + "\n" + content) > maxInputTokens) {
      if (selectedRoomMemories.length > 0) {
        selectedRoomMemories = selectedRoomMemories.slice(0, -1);
      } else {
        selectedMemberMemories = selectedMemberMemories.slice(0, -1);
      }
      promptParts = buildPromptParts(selectedRoomMemories, selectedMemberMemories);
      systemPrompt = joinSystemPrompt(promptParts);
    }
    return Object.freeze({ ...base, systemPrompt, parts: promptParts,
      messages: Object.freeze([{ role: "user" as const, content }]) as RoomPrompt["messages"],
      tools: Object.freeze([]) as readonly [] });
  }
  private checkedLifecycleSegments(value: unknown, maxSegments = 2,
    maxChars = this.config.limits.maxTextChars): readonly string[] | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    const allowedUpper = Math.max(2, maxSegments);
    if (row.kind !== "reply" || Object.keys(row).sort().join(",") !== "kind,segments"
      || !Array.isArray(row.segments) || row.segments.length < 1 || row.segments.length > allowedUpper) return null;
    const segments: string[] = [];
    for (const value of row.segments.slice(0, maxSegments)) {
      if (typeof value !== "string" || !value.trim() || value.includes("\0")
        || [...value.trim()].length > maxChars || !this.permits(value.trim())) return null;
      segments.push(value.trim());
    }
    return Object.freeze(segments);
  }
  private wakeLifecycleGenerations(): void {
    if (this.consumer !== "lifecycle" || this.workerPhase !== "ready" || this.closed) return;
    this.lifecycleWakeRequested = true;
    if (this.lifecyclePumpPromise) return;
    this.lifecyclePumpPromise = Promise.resolve().then(() => this.pumpLifecycleGenerations()).catch(() => {
      this.faultWorker("room-lifecycle-generation-pump-failed");
    }).finally(() => {
      this.lifecyclePumpPromise = undefined;
      if (this.lifecycleWakeRequested && this.workerPhase === "ready" && !this.closed) this.wakeLifecycleGenerations();
    });
  }
  /**
   * Compaction runs after a turn settles, never inside it: it only compresses rows that are
   * already outside the recent-chat window, so the next turn can read it and this one cannot
   * wait on it.
   */
  private wakeMemoryCompaction(): void {
    if (this.closed || this.workerPhase !== "ready" || !this.memoryCompactor) return;
    void this.memoryCompactor.compactNow().catch(() => { /* A failed compaction never fails a turn. */ });
  }
  private async pumpLifecycleGenerations(): Promise<void> {
    while (this.workerPhase === "ready" && !this.closed) {
      this.lifecycleWakeRequested = false;
      if (this.lifecycleControl().paused) return;
      const free = LIFECYCLE_GENERATION_LIMIT - this.lifecycleGenerations.size;
      if (free <= 0) return;
      const token = this.lifecycleOwnerToken;
      if (!token) throw new Error("room-lifecycle-owner-lost");
      const claims = this.store.claimLifecycleGenerations(free, token, this.readyEpoch!, this.now());
      if (!claims.length) return;
      for (const claim of claims) {
        const controller = new AbortController();
        this.lifecycleGenerations.set(claim.turn.turnId, { claim, controller });
        const task = this.runLifecycleGeneration(claim, token, controller.signal).finally(() => {
          this.lifecycleGenerations.delete(claim.turn.turnId);
          this.lifecycleGenerationTasks.delete(task);
          this.wakeLifecycleGenerations();
          this.wakeLifecycleDelivery();
          this.wakeMemoryCompaction();
        });
        this.lifecycleGenerationTasks.add(task);
        void task.catch(() => { /* The task settles the turn or the owner is already fenced. */ });
      }
    }
  }
  private createLifecycleHistorySearch(character: RoomCharacter, beforeMessageId: number): RoomHistorySearchToolkit {
    return {
      search: (query, opts = {}) => {
        const now = this.now();
        const days = typeof opts.days === "number" && Number.isFinite(opts.days)
          ? Math.max(1, Math.min(7, Math.floor(opts.days)))
          : 7;
        const limit = typeof opts.limit === "number" && Number.isFinite(opts.limit)
          ? Math.max(1, Math.min(12, Math.floor(opts.limit)))
          : 8;
        const since = Math.max(0, now - days * 24 * 60 * 60 * 1000);
        const rawHits = this.store.searchHistory({
          query,
          beforeId: beforeMessageId,
          since,
          limit: Math.min(20, limit * 2),
        });
        const permitted = rawHits.filter(hit => {
          try {
            return this.permits(hit.text);
          } catch {
            return false;
          }
        });
        const sliced = permitted.slice(-limit);
        const humanIds: string[] = [];
        for (const hit of sliced) {
          if (hit.speakerType !== "bot" && hit.speakerId && !humanIds.includes(hit.speakerId)) {
            humanIds.push(hit.speakerId);
          }
        }
        const multiHumans = humanIds.length > 1;
        const humanLabels = new Map<string, string>();
        humanIds.forEach((id, index) => {
          const suffix = index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
          humanLabels.set(id, multiHumans ? `群友${suffix}` : "群友");
        });
        const labelHit = (hit: RoomHistorySearchHit): string => {
          if (hit.speakerType === "bot") {
            if (hit.speakerId === character.id) return `你（${character.name}）`;
            const peer = this.config.characters.find(c => c.id === hit.speakerId);
            return peer?.name || hit.speakerId || "群内角色";
          }
          return humanLabels.get(hit.speakerId) ?? "群友";
        };
        let textTrimmed = false;
        const hits: RoomHistorySearchItem[] = sliced.map(hit => {
          const cleanText = hit.text.replace(/\s+/g, " ").trim();
          const codePoints = [...cleanText];
          const clipped = codePoints.length > 300 ? `${codePoints.slice(0, 300).join("")}...` : cleanText;
          if (clipped !== cleanText) textTrimmed = true;
          return {
            id: hit.id,
            speaker: labelHit(hit),
            ago: formatRelativeAge(now, hit.createdAt) ?? "较早前",
            time: formatReadableTime(hit.createdAt),
            text: clipped,
          };
        });
        return {
          query,
          hits,
          ...(textTrimmed || permitted.length > sliced.length ? { truncated: true } : {}),
        };
      },
    };
  }
  private async runLifecycleGeneration(claim: LifecycleGenerationClaim, ownerToken: string,
    signal: AbortSignal): Promise<void> {
    const { request, turn, character } = claim;
    const revision = request.executionRevision;
    const target = this.store.historyMessage(request.messageRowId);
    const urls = request.source === "direct" && target ? extractPublicUrls(target.text) : [];
    const groupQuestion = request.admissionReason === "ambient_group_question";
    const entertainmentMode = this.store.entertainmentMode();
    const enableFinalThinking = request.source === "direct" && !entertainmentMode
      && Boolean(target && !isPureCasualGreeting(target.text, urls.length > 0));
    const deep = enableFinalThinking;
    const canAutoSearch = request.source === "direct" && Boolean(this.lifecycleWorker?.web);
    const maxSegments = groupQuestion ? 1
      : (!entertainmentMode || canAutoSearch || urls.length > 0) ? ROOM_LIFECYCLE_DEEP_MAX_SEGMENTS : 2;
    const maxChars = groupQuestion
      ? Math.min(this.config.limits.maxTextChars, AMBIENT_GROUP_QUESTION_MAX_CHARS)
      : (!entertainmentMode || canAutoSearch || urls.length > 0)
        ? Math.max(this.config.limits.maxTextChars, LIFECYCLE_DEEP_SEGMENT_MAX_CHARS)
        : this.config.limits.maxTextChars;
    const fail = (reason: string) => {
      if (signal.aborted || !this.lifecycleRevisionLive(revision, character.accountKey)
        || this.store.lifecycleControlState().executionRevision !== revision) return;
      this.store.settleLifecycleGeneration(turn.turnId, "failed", reason, ownerToken, this.now());
    };
    try {
      if (!this.online.has(character.accountKey) && this.online.size > 0) {
        if (this.lifecycleOwnerLive() && this.store.lifecycleControlState().executionRevision === revision) {
          this.store.settleLifecycleGeneration(turn.turnId, "failed", "account_offline", ownerToken, this.now());
        }
        return;
      }
      if (!this.lifecycleRevisionLive(revision, character.accountKey)) return;
      const quotedMessage = (target?.targetId ? this.store.historyMessage(target.targetId) : undefined)
        ?? (request.input.replyToMessageId
          ? (this.store.replyTarget(request.input.accountKey, request.input.replyToMessageId)
            ?? this.store.trustedLifecycleReplyTarget(request.input.replyToMessageId))
          : undefined);
      let webEvidence: readonly WebEvidenceItem[] = [];
      if (urls.length > 0 && this.lifecycleWorker?.web) {
        const remainingForFetch = Math.max(1, Math.min(LIFECYCLE_WEB_FETCH_BUDGET_MS, request.expiresAt - this.now()));
        const outputReserve = Math.min(
          Math.max(this.config.limits.outputTokens, 4096),
          ROOM_LIFECYCLE_DEEP_MAX_TOKENS,
          Math.max(this.config.limits.outputTokens, this.config.limits.contextTokens - 2048),
        );
        const remainingInputForWeb = Math.max(1600, this.config.limits.contextTokens - outputReserve - 1024 - 2048);
        const perPageTokens = dynamicPageTokenBudget(remainingInputForWeb, urls.length);
        try {
          const fetched = await this.callLifecycle(signal, remainingForFetch, child =>
            Promise.all(urls.map(url => this.lifecycleWorker!.web!.fetchUrl(url, {
              maxChars: WEB_HARD_CHAR_CEILING,
              maxTokens: perPageTokens,
            }, child).catch(() => null))));
          webEvidence = Object.freeze(fetched.filter((item): item is WebEvidenceItem => item !== null));
        } catch {
          if (signal.aborted || !this.lifecycleRevisionLive(revision, character.accountKey)) return;
          webEvidence = [];
        }
      }
      if (signal.aborted || !this.lifecycleRevisionLive(revision, character.accountKey)) return;
      const imageUrls = this.lifecycleInputImages.get(request.requestId) ?? [];
      let fetchedImages: readonly ImageContent[] = [];
      let imageNotice: LifecycleImageNotice | undefined;
      const visionCapable = Boolean(this.lifecycleWorker?.model.visionCapable);
      const loadFromUrls = async (
        urls: readonly string[],
        meta?: { readonly messageRowId: number; readonly platformMessageId: string; readonly createdAt: number },
      ): Promise<void> => {
        if (urls.length === 0) return;
        if (!visionCapable) {
          imageNotice = { kind: "vision_unconfigured", count: urls.length };
          return;
        }
        const remainingForFetch = Math.max(1, Math.min(LIFECYCLE_WEB_FETCH_BUDGET_MS, request.expiresAt - this.now()));
        const fetcher = this.lifecycleWorker?.imageFetcher ?? fetchRoomImages;
        try {
          const batch = await this.callLifecycle(signal, remainingForFetch, child => fetcher(urls, child));
          fetchedImages = batch.images;
          imageNotice = batch.images.length > 0 && batch.failed === 0
            ? { kind: "loaded", count: batch.images.length }
            : batch.images.length > 0
              ? { kind: "partial", loaded: batch.images.length, failed: batch.failed }
              : { kind: "fetch_failed", count: urls.length };
          if (batch.images.length > 0 && meta) {
            this.recentImageCache.remember({
              messageRowId: meta.messageRowId,
              platformMessageId: meta.platformMessageId,
              createdAt: meta.createdAt,
              count: batch.images.length,
              images: batch.images,
            }, this.now());
            this.recentObservedImageUrls.delete(meta.messageRowId);
          }
        } catch {
          if (signal.aborted || !this.lifecycleRevisionLive(revision, character.accountKey)) return;
          fetchedImages = [];
          imageNotice = { kind: "fetch_failed", count: urls.length };
        }
      };
      if (imageUrls.length > 0) {
        await loadFromUrls(imageUrls, {
          messageRowId: request.messageRowId,
          platformMessageId: request.input.messageId,
          createdAt: target?.createdAt ?? this.now(),
        });
      } else {
        const now = this.now();
        this.pruneObservedImageUrls(now);
        const directObserved = this.recentObservedImageUrls.get(request.messageRowId);
        if (directObserved) {
          await loadFromUrls(directObserved.urls, directObserved);
        } else {
          const targetText = target?.text ?? "";
          const quotedId = request.input.replyToMessageId?.trim();
          const quotedCached = quotedId ? this.recentImageCache.get(quotedId, now) : null;
          if (quotedCached) {
            fetchedImages = quotedCached.images;
            imageNotice = { kind: "loaded", count: quotedCached.count };
          } else {
            const quotedObserved = quotedId
              ? [...this.recentObservedImageUrls.values()].find(entry => entry.platformMessageId === quotedId)
              : undefined;
            if (quotedObserved) {
              await loadFromUrls(quotedObserved.urls, quotedObserved);
            } else if (isImageFollowUpText(targetText)) {
              const latestCached = this.recentImageCache.list(now).at(-1);
              const latestObserved = [...this.recentObservedImageUrls.values()].at(-1);
              if (latestObserved && (!latestCached || latestObserved.createdAt > latestCached.createdAt)) {
                await loadFromUrls(latestObserved.urls, latestObserved);
              } else {
                const match = this.recentImageCache.resolveForFollowUp({
                  quotedPlatformMessageId: quotedId,
                  targetText,
                  now,
                });
                if (match) {
                  fetchedImages = match.images;
                  imageNotice = { kind: "loaded", count: match.entry.count };
                }
              }
            }
          }
        }
      }
      if (signal.aborted || !this.lifecycleRevisionLive(revision, character.accountKey)) return;
      const prompt = this.lifecyclePrompt(character, request, maxSegments, maxChars, {
        deep,
        entertainmentMode,
        ...(webEvidence.length ? { webEvidence } : {}),
        ...(quotedMessage ? { quotedMessage } : {}),
        ...(imageNotice ? { imageNotice } : {}),
      });
      if (!this.permitsPrompt(prompt)) return fail("lifecycle_privacy_rejected");
      const modelReserve = request.source === "ambient" ? 1 : 0;
      if (!this.store.spend("model", this.now(), modelReserve)) {
        if (request.source !== "ambient") return fail("model_budget_exhausted");
        this.recordAmbientOutcome(request.eventKey, "technical_defer");
        this.ambientParticipationNotice("ambient_model_budget_deferred", request.messageRowId);
        this.store.settleLifecycleGeneration(turn.turnId, "skipped", "ambient_model_budget_deferred",
          ownerToken, this.now());
        return;
      }
      const remaining = Math.max(1, Math.min(this.config.limits.replyDeadlineMs,
        request.expiresAt - this.now()));
      const historySearch = request.source === "direct" && target
        ? this.createLifecycleHistorySearch(character, target.id)
        : undefined;
      const projectInfo = request.source === "direct" ? this.lifecycleWorker?.projectInfo : undefined;
      let answer: unknown;
      try {
        answer = await this.callLifecycle(signal, remaining, child => {
          const generateOptions: RoomLifecycleGenerateOptions = {
            ...(deep ? { deep: true, maxSegments } : { maxSegments }),
            ...(entertainmentMode ? { entertainmentMode: true } : {}),
            ...(request.source === "direct" && this.lifecycleWorker?.web
              ? { web: this.lifecycleWorker.web } : {}),
            ...(historySearch ? { historySearch } : {}),
            ...(projectInfo ? { projectInfo } : {}),
            ...(deep || canAutoSearch || historySearch || projectInfo ? { deadlineMs: remaining } : {}),
            ...(fetchedImages.length ? { images: fetchedImages } : {}),
            onUsage: usage => {
              // Ledger bookkeeping only: a failed write must never fail the turn it describes.
              try { this.store.recordModelUsage(usage, this.now()); }
              catch { /* A lost usage row costs one report, never a turn. */ }
            },
          };
          return this.lifecycleWorker!.model.generate(prompt, child, maxChars, generateOptions);
        });
      } catch (error) {
        if (signal.aborted || !this.lifecycleRevisionLive(revision, character.accountKey)) return;
        return fail(error instanceof RoomModelError && error.code === "deadline"
          ? "lifecycle_generation_timeout" : "lifecycle_generation_failed");
      }
      if (signal.aborted || !this.lifecycleRevisionLive(revision, character.accountKey)
        || this.store.lifecycleControlState().executionRevision !== revision) return;
      const answerRow = answer && typeof answer === "object" && !Array.isArray(answer)
        ? answer as Record<string, unknown> : null;
      if (answerRow?.kind === "skip" && Object.keys(answerRow).length === 1) {
        if (request.source === "ambient") {
          this.store.settleLifecycleGeneration(turn.turnId, "skipped", "ambient_model_skip", ownerToken, this.now());
          return;
        }
        if (this.store.completeLifecycleTurn(turn.turnId,
          Object.freeze([{ text: WORKER_EXPLICIT_NO_ANSWER_FALLBACK.text }]), request.deliveryMode,
          ownerToken, this.now(), text => this.permits(text), WORKER_EXPLICIT_NO_ANSWER_FALLBACK.reason)) {
          this.releaseLifecycleTranslationPrompt(turn.turnId);
        }
        return;
      }
      const segments = this.checkedLifecycleSegments(answer, maxSegments, maxChars);
      if (!segments) return fail("lifecycle_answer_invalid");
      const joined = segments.join("\n\n");
      const shouldForward = request.source === "direct"
        && shouldDeliverAsForwardCard({
          text: joined,
          segmentCount: segments.length,
          hasWebEvidence: webEvidence.length > 0,
          deep,
        });
      if (shouldForward) {
        // Strategy A: long/deep replies pack into a single QQ forward card with zero TTS voice.
        if (this.store.completeLifecycleTurn(turn.turnId,
          Object.freeze([{ text: joined }]), "text", ownerToken, this.now(),
          text => this.permits(text))) {
          this.lifecycleForwardNodes.set(turn.turnId, segments);
          this.releaseLifecycleTranslationPrompt(turn.turnId);
        }
        return;
      }
      const deliveryMode = request.deliveryMode === "both"
        && segments.every(text => [...text].length <= this.config.limits.maxTextChars) ? "both" : "text";
      if (this.store.completeLifecycleTurn(turn.turnId,
        segments.map(text => ({ text })), deliveryMode, ownerToken, this.now(),
        text => this.permits(text))) {
        if (deliveryMode === "both") {
          this.retainLifecycleTranslationPrompt(turn.turnId, request, character, segments.length, prompt);
        } else {
          this.releaseLifecycleTranslationPrompt(turn.turnId);
        }
      }
    } catch (error) {
      if (!signal.aborted && this.lifecycleRevisionLive(revision, character.accountKey)) {
        fail(request.source !== "ambient" && error instanceof Error && /^[a-z][a-z0-9_-]{0,79}$/.test(error.message)
          ? error.message : "lifecycle_generation_failed");
      }
    } finally {
      try {
        if (this.store.lifecycleControlState().paused) {
          this.store.releaseLifecycleGeneration(turn.turnId, ownerToken, this.now());
        }
      } catch { /* A concurrent pause/cancel already settled this turn. */ }
    }
  }
  private wakeLifecycleDelivery(): void {
    if (this.consumer !== "lifecycle" || this.workerPhase !== "ready" || this.closed) return;
    this.lifecycleDeliveryWakeRequested = true;
    if (this.lifecycleDeliveryPumpPromise) return;
    this.lifecycleDeliveryPumpPromise = Promise.resolve().then(() => this.pumpLifecycleDelivery()).catch(() => {
      this.faultWorker("room-lifecycle-delivery-pump-failed");
    }).finally(() => {
      this.lifecycleDeliveryPumpPromise = undefined;
      if (this.lifecycleDeliveryWakeRequested && this.workerPhase === "ready" && !this.closed) {
        this.wakeLifecycleDelivery();
      }
    });
  }
  private retainLifecycleTranslationPrompt(turnId: string, request: LifecycleRequest,
    character: RoomCharacter, segmentCount: number, prompt: RoomPrompt): void {
    if (request.expiresAt > this.now() && request.deliveryMode === "both" && segmentCount > 1
      && this.config.characterLanguages[character.id]?.translateForVoice) {
      this.lifecycleTranslationPrompts.set(turnId, { requestId: request.requestId, prompt });
      return;
    }
    this.releaseLifecycleTranslationPrompt(turnId);
  }
  private releaseLifecycleTranslationPrompt(turnId: string): void {
    this.lifecycleTranslationPrompts.delete(turnId);
  }
  private releaseInactiveLifecycleTranslationPrompts(): void {
    for (const [turnId, entry] of this.lifecycleTranslationPrompts) {
      const request = this.lifecycleStore("lifecycle_prompt_cache_read_failed", () =>
        this.store.lifecycleRequestById(entry.requestId));
      const turn = request && this.lifecycleStore("lifecycle_prompt_cache_read_failed", () =>
        this.store.lifecycleTurns(entry.requestId).find(item => item.turnId === turnId));
      if (!request || ["completed", "failed", "cancelled", "restart_not_resumed"].includes(request.status)
        || !turn || !["ready", "delivering"].includes(turn.status)) {
        this.lifecycleTranslationPrompts.delete(turnId);
      }
    }
    if (this.lifecycleForwardNodes.size > 0) {
      const head = this.store.lifecycleHeadRequest();
      const activeTurnIds = new Set(head ? this.store.lifecycleTurns(head.requestId)
        .filter(turn => ["pending", "generating", "ready", "delivering"].includes(turn.status))
        .map(turn => turn.turnId) : []);
      for (const turnId of this.lifecycleForwardNodes.keys()) {
        if (!activeTurnIds.has(turnId) && !this.lifecycleGenerations.has(turnId)) {
          this.lifecycleForwardNodes.delete(turnId);
        }
      }
    }
    for (const requestId of this.lifecycleInputImages.keys()) {
      const request = this.lifecycleStore("lifecycle_prompt_cache_read_failed", () =>
        this.store.lifecycleRequestById(requestId));
      if (!request || ["completed", "failed", "cancelled", "restart_not_resumed"].includes(request.status)) {
        this.lifecycleInputImages.delete(requestId);
      }
    }
  }
  private settleExpiredLifecycle(now: number, code: string): number {
    const settled = this.lifecycleStore(code, () => this.store.settleExpiredLifecycle(now));
    this.releaseInactiveLifecycleTranslationPrompts();
    return settled;
  }
  private settleLifecycleTextOnly(item: Readonly<LifecycleDeliveryItem>, reason: string,
    ownerToken: string, now: number): void {
    this.settleLifecycleDelivery(item, "lifecycle_audio_degrade_failed", () => {
      if (!this.store.settleLifecycleTextOnly(item.segment.segmentId, reason, ownerToken, now)) {
        this.store.finishLifecycleSegment(item.segment.segmentId, "failed", reason, ownerToken, now);
      }
    });
    this.releaseInactiveLifecycleTranslationPrompts();
  }
  private async pumpLifecycleDelivery(): Promise<void> {
    while (this.workerPhase === "ready" && !this.closed && !this.lifecycleDelivery) {
      this.lifecycleDeliveryWakeRequested = false;
      if (this.lifecycleControl().paused) return;
      this.releaseInactiveLifecycleTranslationPrompts();
      // Only this process's own in-flight audio serializes the loop. A fence
      // that survived a restart means one old audio result is unknown; it keeps
      // blocking new audio, but it must not stall unrelated text delivery.
      if (this.lifecycleAudioInFlight()) return;
      this.settleExpiredLifecycle(this.now(), "lifecycle_expiry_failed");
      const token = this.lifecycleOwnerToken;
      if (!token) throw new Error("room-lifecycle-owner-lost");
      const head = this.store.lifecycleHeadRequest();
      if (!head) return;
      if (!this.store.claimLifecycleDelivery(head.requestId, token, this.now())) {
        const after = this.store.lifecycleHeadRequest();
        if (!after || after.requestId === head.requestId) return;
        continue;
      }
      const controller = new AbortController();
      const headItems = this.store.lifecycleDeliveryItems(head.requestId);
      const entry = {
        requestId: head.requestId,
        accountKey: headItems[0]?.character.accountKey ?? this.config.ingressAccountKey,
        controller,
        promise: Promise.resolve(),
      };
      const fingerprint = this.lifecycleDeliveryFingerprint(head.requestId);
      entry.promise = this.runLifecycleDelivery(head.requestId, token, controller.signal);
      this.lifecycleDelivery = entry;
      try {
        await entry.promise;
      } finally {
        if (this.lifecycleDelivery === entry) this.lifecycleDelivery = undefined;
      }
      // A step that neither settled anything nor advanced the head must not
      // re-enter the same work; wait for the next explicit wake instead.
      const after = this.store.lifecycleHeadRequest();
      if (after && after.requestId === head.requestId
        && this.lifecycleDeliveryFingerprint(head.requestId) === fingerprint) return;
    }
  }
  private lifecycleDeliveryFingerprint(requestId: string): string {
    // Deliberately not swallowed: a read failure here must surface as a worker
    // fault rather than a stable "no progress" fingerprint that parks the pump.
    const items = this.store.lifecycleDeliveryItems(requestId);
    return `${items[0]?.segment.segmentId ?? "-"}:${items[0]?.segment.state ?? "-"}:${items.length}`;
  }
  /**
   * True only while this process owns an audio physical call that has not
   * reported a result yet. A fence left by an earlier process is deliberately
   * excluded: it must keep blocking new audio, but it must not serialize text.
   */
  private lifecycleAudioInFlight(): boolean {
    // The in-memory observation set is the only accurate "this process is still
    // waiting on an audio call" signal: it is populated in `beforeSend` and
    // cleared on every terminal path (physicalSettled, released, notSent, and
    // the dispatch promise's settle/reject). The durable fence is deliberately
    // not consulted here - it can outlive its own call (unknown result,
    // restart), and its owner token proves only who started it, not that it
    // finished. The store still blocks new audio in `recordLifecycleStarted`.
    return this.lifecycleAudioObservations.size > 0;
  }
  private readLifecycleAudioFence(): ReturnType<VoiceRoom["store"]["lifecycleAudioFenceInfo"]> {
    return this.lifecycleStore("lifecycle_fence_read_failed", () => this.store.lifecycleAudioFenceInfo());
  }
  private lifecycleStore<T>(code: string, operation: () => T): T {
    try {
      return operation();
    } catch (error) {
      if (error instanceof RoomLifecycleStorageError) throw error;
      throw new RoomLifecycleStorageError(code, error);
    }
  }
  private async runLifecycleDelivery(requestId: string, ownerToken: string, signal: AbortSignal): Promise<void> {
    while (this.workerPhase === "ready" && !this.closed && !signal.aborted) {
      if (!this.lifecycleOwnerLiveStrict()) {
        this.lifecycleTranslationPrompts.clear();
        return;
      }
      this.releaseInactiveLifecycleTranslationPrompts();
      const request = this.store.lifecycleRequestById(requestId);
      if (!request || !["queued", "generating", "delivering"].includes(request.status)) return;
      // An expired request must leave the head. Settling it here uses the same
      // cancellation path as recovery, so a confirmed receipt is preserved and
      // only the unstarted remainder is terminated.
      if (request.expiresAt <= this.now()) {
        this.settleExpiredLifecycle(this.now(), "lifecycle_expiry_failed");
        return;
      }
      if (request.source === "ambient" && this.store.stopInvalidAmbientLifecycle(requestId, ownerToken, this.now())) {
        this.releaseInactiveLifecycleTranslationPrompts();
        return;
      }
      if (this.lifecycleAudioInFlight()) return;
      const item = this.store.lifecycleDeliveryItems(requestId)[0];
      if (!item) return;
      const before = this.lifecycleDeliveryFingerprint(requestId);
      if (item.segment.state === "pending") {
        if (this.lifecycleDelivery) this.lifecycleDelivery.accountKey = item.character.accountKey;
        await this.deliverLifecycleText(item, ownerToken, signal);
      } else {
        if (this.lifecycleDelivery) this.lifecycleDelivery.accountKey = item.character.accountKey;
        await this.deliverLifecycleAudio(item, ownerToken, signal);
      }
      if (this.lifecycleAudioInFlight()) return;
      // No settlement and no head movement means this step cannot make
      // progress; wait for the next explicit wake rather than re-enter.
      if (this.lifecycleDeliveryFingerprint(requestId) === before) return;
    }
  }
  private async deliverLifecycleText(item: Readonly<LifecycleDeliveryItem>, ownerToken: string,
    signal: AbortSignal): Promise<void> {
    if (!this.online.has(item.character.accountKey) && this.online.size > 0
      && this.lifecycleRevisionLiveStrict(item.request.executionRevision)) {
      this.settleLifecycleDelivery(item, "lifecycle_account_offline_settle_failed", () => {
        this.store.finishLifecycleSegment(item.segment.segmentId, "failed", "account_offline", ownerToken, this.now());
      });
      this.releaseInactiveLifecycleTranslationPrompts();
      return;
    }
    if (!this.lifecycleRevisionLiveStrict(item.request.executionRevision, item.character.accountKey)) return;
    let attempt: LifecycleAttempt;
    try {
      attempt = this.store.recordLifecycleIntent(item.segment.segmentId, "text", ownerToken, this.now());
    } catch (error) {
      // The intent transaction re-checks expiry and FIFO position. A rejection
      // is therefore a per-request outcome, not a reason to leave an expired
      // head parked in the queue: settle it and let the pump move on.
      // Anything else (a write that keeps failing) is a storage fault and must
      // reach `faultWorker`; swallowing it would park the head with the worker
      // still reporting `ready` and no deadline to recover it.
      if (!this.isLifecycleIntentRejection(error)) throw error;
      this.settleLifecycleIntentRejection(item, ownerToken);
      return;
    }
    await this.sendLifecycleDelivery(item, attempt, undefined, ownerToken, signal);
  }
  private async deliverLifecycleAudio(item: Readonly<LifecycleDeliveryItem>, ownerToken: string,
    signal: AbortSignal): Promise<void> {
    if (!this.online.has(item.character.accountKey) && this.online.size > 0
      && this.lifecycleRevisionLiveStrict(item.request.executionRevision)) {
      this.settleLifecycleTextOnly(item, "account_offline", ownerToken, this.now());
      return;
    }
    if (!this.lifecycleRevisionLiveStrict(item.request.executionRevision, item.character.accountKey)) return;
    const character = item.character;
    const language = this.config.characterLanguages[character.id]!;
    let voiceText = item.segment.text;
    let audio: Uint8Array;
    try {
      if (language.translateForVoice) {
        if (!this.deps.translateVoice) throw new RoomLifecycleVoiceError("voice_translation_unavailable");
        const prompt = this.lifecycleTranslationPrompts.get(item.turn.turnId)?.prompt ?? this.lifecycleStore(
          "lifecycle_audio_prompt_failed", () => this.lifecyclePrompt(character, item.request));
        const translation = buildVoiceTranslationPrompt(prompt, item.segment.text, { ...this.config.limits,
          maxTextChars: this.config.limits.maxTextChars, outputTokens: 2048 });
        if (!this.permitsPrompt(translation)
          || !this.lifecycleStore("lifecycle_audio_translation_spend_failed", () =>
            this.store.spend("model", this.now(), item.request.source === "ambient" ? 1 : 0))) {
          throw new RoomLifecycleVoiceError("voice_translation_blocked");
        }
        voiceText = await this.callLifecycleVoice(signal, item.request,
          child => this.deps.translateVoice!(translation, child));
        if (!validJapaneseVoice(voiceText, item.segment.text)) throw new RoomLifecycleVoiceError("voice_translation_invalid");
      }
      if (!this.permits(voiceText) || !voiceText.trim() || [...voiceText.trim()].length > 1000) {
        throw new RoomLifecycleVoiceError("voice_text_limit");
      }
      this.lifecycleStore("lifecycle_audio_prepare_failed", () =>
        this.store.prepareLifecycleVoice(item.segment.segmentId, voiceText.trim(), language.voiceLanguage,
          ownerToken, this.now(), text => this.permits(text)));
      if (!this.lifecycleStore("lifecycle_audio_tts_spend_failed", () => this.store.spend("tts", this.now()))) {
        throw new RoomLifecycleVoiceError("tts_budget");
      }
      const delivery: RoomDelivery = Object.freeze({ accountKey: character.accountKey, characterId: character.id,
        voiceKey: character.voiceKey, turnId: item.turn.turnId, text: item.segment.text,
        voiceText: voiceText.trim(), voiceLanguage: language.voiceLanguage });
      audio = await this.callLifecycleVoice(signal, item.request, child => this.deps.synthesize(delivery, child));
      if (!(audio instanceof Uint8Array) || !audio.byteLength || audio.byteLength > 10 * 1024 * 1024) {
        throw new RoomLifecycleVoiceError("voice_audio_invalid");
      }
    } catch (error) {
      if (!(error instanceof RoomLifecycleVoiceError)) throw error;
      if (signal.aborted || !this.lifecycleRevisionLiveStrict(item.request.executionRevision, character.accountKey)) {
        this.releaseInactiveLifecycleTranslationPrompts();
        return;
      }
      const now = this.now();
      if (item.request.expiresAt <= now) {
        this.settleExpiredLifecycle(now, "lifecycle_audio_expiry_failed");
        this.releaseInactiveLifecycleTranslationPrompts();
        return;
      }
      if (item.request.source === "ambient" && this.lifecycleStore("lifecycle_audio_anchor_check_failed", () =>
        this.store.stopInvalidAmbientLifecycle(item.request.requestId, ownerToken, now))) {
        this.releaseInactiveLifecycleTranslationPrompts();
        return;
      }
      const reason = error.message;
      const failureCode = reason === "tts_budget" ? "tts_budget_exhausted" : reason;
      this.settleLifecycleTextOnly(item, failureCode, ownerToken, now);
      return;
    }
    const refreshed = this.lifecycleStore("lifecycle_audio_items_read_failed", () =>
      this.store.lifecycleDeliveryItems(item.request.requestId)
        .find(candidate => candidate.segment.segmentId === item.segment.segmentId));
    if (!refreshed) return;
    const now = this.now();
    if (item.request.expiresAt <= now) {
      this.settleExpiredLifecycle(now, "lifecycle_audio_expiry_failed");
      this.releaseInactiveLifecycleTranslationPrompts();
      return;
    }
    if (this.settleLifecycleLegacyAudioFence(refreshed, ownerToken)) return;
    let attempt: LifecycleAttempt;
    try {
      attempt = this.store.recordLifecycleIntent(item.segment.segmentId, "audio", ownerToken, this.now());
    } catch (error) {
      if (!this.isLifecycleIntentRejection(error)) throw new RoomLifecycleStorageError("lifecycle_audio_intent_failed", error);
      this.settleLifecycleIntentRejection(refreshed, ownerToken);
      return;
    }
    await this.sendLifecycleDelivery(refreshed, attempt, audio, ownerToken, signal);
  }
  private async callLifecycleVoice<T>(signal: AbortSignal, request: LifecycleRequest,
    operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const remaining = Math.max(1, Math.min(this.config.limits.requestTimeoutMs, request.expiresAt - this.now()));
    try {
      return await this.callLifecycle(signal, remaining, operation);
    } catch (error) {
      const reason = request.source !== "ambient" && error instanceof Error && /^[a-z][a-z0-9_-]{0,79}$/.test(error.message)
        ? error.message : "voice_preparation_failed";
      throw new RoomLifecycleVoiceError(reason);
    }
  }
  private settleLifecycleLegacyAudioFence(item: Readonly<LifecycleDeliveryItem>, ownerToken: string): boolean {
    const fence = this.readLifecycleAudioFence();
    if (!fence || this.lifecycleAudioObservations.has(fence.attemptId)) return false;
    const reason = "audio_blocked_legacy_unknown";
    this.settleLifecycleDelivery(item, "lifecycle_audio_blocked_settle_failed", () => {
      const now = this.now();
      if (!this.store.settleLifecycleAudioBlocked(item.segment.segmentId, reason, ownerToken, now)) {
        this.store.finishLifecycleSegment(item.segment.segmentId, "blocked", reason, ownerToken, now);
      }
    });
    this.releaseInactiveLifecycleTranslationPrompts();
    return true;
  }
  private async sendLifecycleDelivery(item: Readonly<LifecycleDeliveryItem>, attempt: LifecycleAttempt,
    bytes: Uint8Array | undefined, ownerToken: string, signal: AbortSignal): Promise<void> {
    let receipt: string | undefined, preflightFailure: unknown;
    const delivery = this.dispatchLifecycleAttempt(item, attempt, bytes, ownerToken, signal,
      error => { preflightFailure = error; });
    try {
      receipt = await delivery;
    } catch (error) {
      if (error instanceof RoomLifecycleStorageError) throw error;
    }
    if (preflightFailure instanceof RoomLifecycleStorageError) throw preflightFailure;
    if (receipt !== undefined) {
      this.commitLifecycleDeliveryAck(attempt, receipt, ownerToken);
      return;
    }
    if (this.isLifecycleSendBudgetStop(preflightFailure)) {
      this.settleLifecycleSendBudget(item, ownerToken);
      return;
    }
    if (this.isLifecycleIntentRejection(preflightFailure)) {
      this.settleLifecycleIntentRejection(item, ownerToken);
      return;
    }
    if (preflightFailure instanceof Error && preflightFailure.message === "room-lifecycle-audio-busy"
      && (this.lifecycleAudioInFlight() || this.settleLifecycleLegacyAudioFence(item, ownerToken))) return;
    this.settleLifecycleAttemptFailure(attempt, signal, ownerToken);
  }
  private dispatchLifecycleAttempt(item: Readonly<LifecycleDeliveryItem>, attempt: LifecycleAttempt,
    bytes: Uint8Array | undefined, ownerToken: string, signal: AbortSignal,
    onPreflightFailure: (error: unknown) => void): Promise<string> {
    const request = this.lifecycleStore("lifecycle_delivery_request_read_failed", () =>
      this.store.lifecycleRequestById(item.request.requestId));
    if (!request) throw new RoomLifecycleStorageError("lifecycle_delivery_request_missing");
    const medium = attempt.medium;
    const forwardNodes = medium === "text" ? this.lifecycleForwardNodes.get(item.turn.turnId) : undefined;
    const remaining = Math.max(1, Math.min(this.config.limits.requestTimeoutMs, request.expiresAt - this.now()));
    return this.callLifecycle(signal, remaining, child => {
      const call = Promise.resolve().then(() => this.lifecycleWorker!.dispatch({ item, attempt, medium, bytes,
        ...(forwardNodes ? { forwardNodes } : {}),
        signal: child,
        beforeSend: () => {
          try {
            if (child.aborted || !this.lifecycleStore("lifecycle_delivery_start_check_failed", () =>
              this.store.lifecycleCanSend(item.segment.segmentId, ownerToken, this.now()))) {
              throw new RoomSendError("rejected");
            }
            if (!this.store.recordLifecycleStarted(attempt.attemptId, ownerToken, this.now())) throw new RoomSendError("rejected");
            if (medium === "audio") this.lifecycleAudioObservations.add(attempt.attemptId);
          } catch (error) {
            const failure = error instanceof RoomLifecycleStorageError || error instanceof RoomSendError
              || this.isLifecycleIntentRejection(error) || this.isLifecycleSendBudgetStop(error)
              || (medium === "audio" && error instanceof Error && error.message === "room-lifecycle-audio-busy")
              ? error : new RoomLifecycleStorageError("lifecycle_delivery_start_failed", error);
            onPreflightFailure(failure);
            throw failure;
          }
        },
        observe: async value => {
          try {
            this.store.recordLifecycleObservation(attempt.attemptId, value, ownerToken, this.now());
          } catch (error) {
            this.faultWorker("room-lifecycle-delivery-observation-failed");
            throw error;
          }
        },
        released: () => {
          this.lifecycleAudioObservations.delete(attempt.attemptId);
          this.wakeLifecycleDelivery();
        },
        physicalSettled: () => {
          // The socket send callback proves this write's physical result is
          // known. Release the in-flight marker here rather than waiting for
          // observer-capacity release, which can trail by a full timeout and
          // would otherwise delay the next text/audio behind a settled call.
          this.lifecycleAudioObservations.delete(attempt.attemptId);
          try { this.store.releaseLifecycleAudioFence(attempt.attemptId, true); }
          catch { this.faultWorker("room-lifecycle-audio-release-failed"); }
          this.wakeLifecycleDelivery();
        },
        notSent: () => {
          this.lifecycleAudioObservations.delete(attempt.attemptId);
          try {
            this.store.finishLifecycleAttemptNotSent(attempt.attemptId, ownerToken, this.now());
            this.releaseInactiveLifecycleTranslationPrompts();
          } catch {
            this.faultWorker("room-lifecycle-audio-not-sent-failed");
          }
          this.wakeLifecycleDelivery();
        },
      }));
      this.physicalCalls.add(call);
      const release = () => {
        this.physicalCalls.delete(call);
        this.wakeLifecycleDelivery();
      };
      void call.then(release, release);
      return call;
    }).then(receipt => {
      this.lifecycleAudioObservations.delete(attempt.attemptId);
      return receipt;
    }, error => {
      // A rejected/uncertain attempt must not keep the loop serialized behind
      // an observer that is still holding capacity.
      this.lifecycleAudioObservations.delete(attempt.attemptId);
      this.wakeLifecycleDelivery();
      throw error;
    });
  }
  private commitLifecycleDeliveryAck(attempt: LifecycleAttempt, receipt: string, ownerToken: string): void {
    if (this.lifecycleRevisionLiveStrict(attempt.revision, attempt.accountKey)) {
      try {
        if (attempt.medium === "text") {
          this.store.commitLifecycleText(attempt.attemptId, receipt, ownerToken, this.now());
          this.lifecycleForwardNodes.delete(attempt.turnId);
        } else {
          this.store.commitLifecycleVoice(attempt.attemptId, receipt, ownerToken, this.now());
        }
        if (attempt.medium === "audio") this.releaseInactiveLifecycleTranslationPrompts();
        this.wakeLifecycleDelivery();
        return;
      } catch (error) {
        if (!this.isLifecycleIntentRejection(error)
          || this.lifecycleRevisionLiveStrict(attempt.revision, attempt.accountKey)) {
          throw new RoomLifecycleStorageError("lifecycle_delivery_ack_commit_failed", error);
        }
      }
    }
    this.lifecycleStore("lifecycle_delivery_ack_abandon_failed", () =>
      this.store.abandonLifecycleAttempt(attempt.attemptId, "delivery_cancelled", this.now()));
    this.releaseInactiveLifecycleTranslationPrompts();
  }
  private settleLifecycleAttemptFailure(attempt: LifecycleAttempt, signal: AbortSignal, ownerToken: string): void {
    const current = this.lifecycleStore("lifecycle_delivery_attempt_read_failed", () =>
      this.store.lifecycleAttempt(attempt.attemptId));
    if (!current) {
      this.releaseInactiveLifecycleTranslationPrompts();
      return;
    }
    const receipts = this.lifecycleStore("lifecycle_delivery_receipt_read_failed", () =>
      this.store.lifecycleReceipts(attempt.attemptId));
    const ack = receipts.find(receipt => receipt.kind === "ack");
    if (ack?.messageId) {
      this.commitLifecycleDeliveryAck(attempt, ack.messageId, ownerToken);
      return;
    }
    if (current.startedAt === null) {
      this.lifecycleStore("lifecycle_delivery_attempt_settle_failed", () =>
        this.store.finishLifecycleAttempt(attempt.attemptId, signal.aborted ? "cancelled" : "failed",
          signal.aborted ? "delivery_cancelled" : "delivery_failed", ownerToken, this.now()));
      this.releaseInactiveLifecycleTranslationPrompts();
      return;
    }
    const rejected = receipts.some(receipt => receipt.kind === "rejected");
    this.lifecycleStore("lifecycle_delivery_attempt_settle_failed", () =>
      this.store.finishLifecycleAttempt(attempt.attemptId, rejected ? "failed" : "unknown",
        rejected ? "delivery_rejected" : "delivery_unknown", ownerToken, this.now()));
    this.releaseInactiveLifecycleTranslationPrompts();
  }
  private isLifecycleSendBudgetStop(failure: unknown): boolean {
    return failure instanceof Error && failure.message === "room-delivery-send-budget";
  }
  /**
   * `recordLifecycleIntent` throws these only after re-validating expiry, FIFO
   * head, owner and execution revision inside its own transaction. They are
   * per-request outcomes. Any other failure is a storage or authority fault and
   * must not be mistaken for one: swallowing it would leave the head parked
   * with the worker still reporting `ready`.
   */
  private isLifecycleIntentRejection(failure: unknown): boolean {
    if (!(failure instanceof Error)) return false;
    return failure.message === "room-lifecycle-attempt-invalid"
      || failure.message === "room-lifecycle-fifo-blocked"
      || failure.message === "room-lifecycle-owner-lost";
  }
  /**
   * `recordLifecycleIntent` re-validates expiry, FIFO head, revision and owner
   * inside its own transaction, so a rejection there means this attempt may
   * never start. Settle the underlying request through the existing expiry
   * path when it is past its deadline; otherwise leave it for the next wake so
   * an owner/revision change is not misreported as an expiry.
   */
  private settleLifecycleIntentRejection(item: Readonly<LifecycleDeliveryItem>, ownerToken: string): void {
    // Every read and write here is infrastructure, not a delivery outcome. They
    // are wrapped so the audio path's TTS-degradation catch cannot mistake a
    // storage fault for a synthesis failure and mark a never-started segment as
    // `completed` / `tts_text_only_*`.
    let current: ReturnType<VoiceRoom["store"]["lifecycleRequestById"]>;
    try {
      current = this.store.lifecycleRequestById(item.request.requestId);
    } catch (error) {
      throw new RoomLifecycleStorageError("lifecycle_intent_rejection_read_failed", error);
    }
    if (!current) return;
    if (current.expiresAt <= this.now()) {
      try {
        this.settleExpiredLifecycle(this.now(), "lifecycle_intent_rejection_settle_failed");
      } catch (error) {
        if (error instanceof RoomLifecycleStorageError) throw error;
        throw new RoomLifecycleStorageError("lifecycle_intent_rejection_settle_failed", error);
      }
      return;
    }
    // A revision/owner change already fenced this work; those paths own their
    // own settlement and wake-ups, so a rejection there is not a fault.
    if (!this.lifecycleOwnerLiveStrict()
      || !this.lifecycleRevisionLiveStrict(current.executionRevision, item.character.accountKey)) return;
    // Still open, still authorized and still the head: the rejection cannot
    // make progress and no deadline or wake-up would ever free it. Surface it
    // instead of leaving the worker reporting `ready` with a parked head.
    let head: ReturnType<VoiceRoom["store"]["lifecycleHeadRequest"]>;
    try {
      head = this.store.lifecycleHeadRequest();
    } catch (error) {
      throw new RoomLifecycleStorageError("lifecycle_intent_rejection_read_failed", error);
    }
    if (head && head.requestId === current.requestId) {
      throw new RoomLifecycleStorageError("lifecycle_intent_rejected_without_progress");
    }
  }
  private settleLifecycleDelivery(item: Readonly<LifecycleDeliveryItem>, code: string, settle: () => void): void {
    try {
      settle();
    } catch (error) {
      if (error instanceof Error && error.message === "room-lifecycle-owner-lost"
        && !this.lifecycleRevisionLiveStrict(item.request.executionRevision, item.character.accountKey)) {
        return;
      }
      throw new RoomLifecycleStorageError(code, error);
    }
  }
  private settleLifecycleSendBudget(item: Readonly<LifecycleDeliveryItem>, ownerToken: string): void {
    if (item.segment.state === "text_sent") {
      this.settleLifecycleTextOnly(item, "send_budget", ownerToken, this.now());
      return;
    }
    this.settleLifecycleDelivery(item, "lifecycle_send_budget_settle_failed", () => {
      const now = this.now();
      this.store.finishLifecycleSegment(item.segment.segmentId, "blocked", "send_budget_exhausted",
        ownerToken, now);
    });
    this.releaseInactiveLifecycleTranslationPrompts();
  }
  private async callLifecycle<T>(signal: AbortSignal, timeoutMs: number,
    operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeout = new AbortController();
    const child = AbortSignal.any([signal, timeout.signal]);
    const timer = setTimeout(() => timeout.abort(), Math.max(1, timeoutMs));
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error(signal.aborted ? "room-lifecycle-cancelled" : "room-lifecycle-timeout"));
      child.addEventListener("abort", onAbort, { once: true });
    });
    void aborted.catch(() => {});
    try {
      child.throwIfAborted();
      return await Promise.race([Promise.resolve().then(() => operation(child)), aborted]);
    } finally {
      clearTimeout(timer);
      child.removeEventListener("abort", onAbort);
    }
  }
  workerStatusForTest() {
    let control: RoomControlState | undefined;
    try { control = this.store.controlState(); } catch { /* Closed stores are reported by phase. */ }
    return Object.freeze({ consumer: this.consumer, phase: this.workerPhase, readyEpoch: this.readyEpoch,
      lastError: this.lastError,
      ...(control ? { mode: control.mode, paused: control.paused, executionRevision: control.executionRevision,
        sessionExpiresAt: control.sessionExpiresAt } : {}) });
  }
  private faultWorker(code: string): void {
    if (this.workerPhase === "closed" || this.workerPhase === "faulted") return;
    this.startupFence = undefined;
    this.lastError = code;
    if (this.workerPhase === "closing") return;
    this.workerPhase = "faulted";
    this.lifecycleWakeRequested = false;
    this.lifecycleDeliveryWakeRequested = false;
    this.stopLifecycleLease();
    this.memoryDistiller?.stop();
    this.memoryCompactor?.stop();
    this.stopLifecycleRetention();
    try { this.store.cancelLifecycleAll("lifecycle_fault", this.now()); }
    catch { /* The control fence below remains fail-closed. */ }
    this.abortLifecycleWork();
    try { this.executionRevision = this.store.faultControl().executionRevision; }
    catch { try { this.store.setPaused(true); } catch { /* Storage failure cannot grant further work. */ } }
  }
  async whenIdle(): Promise<void> {
    await this.startupPromise?.catch(() => {});
    // Generation completion can wake a delivery pump after the previous pump
    // has already drained. Keep observing all stages until none can create work.
    for (;;) {
      const work = [
        this.lifecyclePumpPromise,
        this.lifecycleDeliveryPumpPromise,
        this.lifecycleDelivery?.promise,
        this.ambientPlan?.promise,
      ].filter((promise): promise is Promise<void> => promise !== undefined);
      const tasks = [...this.lifecycleGenerationTasks];
      if (!work.length && !tasks.length) return;
      await Promise.allSettled([...work, ...tasks]);
    }
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (this.lifecycleWorker) return this.closeLifecycleProduction();
    this.closed = true;
    this.startupFence = undefined;
    this.workerPhase = "closing";
    this.stopLifecycleLease();
    this.stopLifecycleRetention();
    this.memoryDistiller?.stop();
    this.memoryCompactor?.stop();
    this.closePromise = (async () => {
      try { await this.startupPromise?.catch(() => {}); }
      finally {
        this.lifecycleInputImages.clear();
        this.recentImageCache.clear();
        this.recentObservedImageUrls.clear();
        this.recentImageCounts.clear();
        this.lifecycleControlFeedback.clear();
        this.store.close();
        this.workerPhase = "closed";
      }
    })();
    return this.closePromise;
  }
  private closeLifecycleProduction(): Promise<void> {
    const worker = this.lifecycleWorker!;
    this.closed = true;
    this.startupFence = undefined;
    this.workerPhase = "closing";
    this.lifecycleWakeRequested = false;
    this.lifecycleDeliveryWakeRequested = false;
    this.stopLifecycleLease();
    this.memoryDistiller?.stop();
    this.memoryCompactor?.stop();
    this.stopLifecycleRetention();
    const observeUntil = Date.now() + worker.apiTimeoutMs;
    this.receiptDrainDeadline = observeUntil + this.closePolicy.drainMs;
    try { worker.beginClose(observeUntil); } catch { this.lastError = "storage_fault"; }
    try { this.store.beginDeliveryClose(); } catch { this.lastError = "storage_fault"; }
    try { this.store.cancelLifecycleAll("process_closing", this.now()); }
    catch { this.lastError = "storage_fault"; }
    this.abortLifecycleWork();
    return this.closePromise = (async () => {
      try {
        await this.startupPromise?.catch(() => {});
        if (this.lifecyclePumpPromise) await this.lifecyclePumpPromise.catch(() => { this.lastError = "storage_fault"; });
        if (this.lifecycleDeliveryPumpPromise) {
          await this.lifecycleDeliveryPumpPromise.catch(() => { this.lastError = "storage_fault"; });
        }
        while (this.lifecycleGenerationTasks.size) {
          await Promise.allSettled([...this.lifecycleGenerationTasks]);
          if (Date.now() >= this.receiptDrainDeadline) break;
        }
        let unresolved = true;
        try { unresolved = this.store.hasUnresolvedLifecycleDelivery(); } catch { this.lastError = "storage_fault"; }
        if ((unresolved || this.lifecycleAudioObservations.size > 0) && Date.now() < observeUntil) {
          await new Promise<void>(resolve => setTimeout(resolve, observeUntil - Date.now()));
        }
        await worker.sealObservations();
      } finally {
        try { await worker.sealObservations(); }
        finally {
          this.lifecycleAudioObservations.clear();
          this.lifecycleInputImages.clear();
          this.recentImageCache.clear();
          this.recentObservedImageUrls.clear();
          this.recentImageCounts.clear();
          this.lifecycleControlFeedback.clear();
          this.store.close();
          this.workerPhase = "closed";
        }
      }
    })();
  }
}
