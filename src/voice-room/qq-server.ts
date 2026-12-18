import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { QqPeer, QqApiError } from "../qq-peer.js";
import { checkRoomConfig, checkClosePolicy } from "./config.js";
import { parseRoomQqMessage } from "./qq-message.js";
import type { RoomQqSettings } from "./qq-config.js";
import { checkedWorkerQueue, RoomWorkerDeliveryError, workerDeliveryModes } from "./qq-config.js";
import { VoiceRoom, type RoomLifecycleModelPort } from "./runtime.js";
import type { RoomProjectInfoToolkit } from "./project-info.js";
import type { RoomAmbientPlanner } from "./participation-planner.js";
import type { RoomWebToolkit } from "./web.js";
import type { RoomImageFetcher } from "./image.js";
import { shouldDeliverAsForwardCard } from "./delivery-policy.js";
import { userNotice } from "./user-notice.js";
import { dreamNight } from "./dream.js";
import { formatMemorySummary, parseMemoryCommand, RoomMemoryStore } from "./memory.js";
import { roomHistoryWindowRows } from "./context.js";
import {
  RoomMemoryDistiller,
  type MemoryDistillGenerator,
  type MemoryDistillResult,
} from "./memory-distiller.js";
import {
  RoomMemoryCompactor,
  type MemoryCompactGenerator,
  type MemoryCompactNotice,
} from "./memory-compactor.js";
import type { RoomDigestConfig } from "./digest-config.js";
import {
  parseDailyDigestPayload,
  type DailyDigestPayload,
  type DigestGenerateResult,
  type DigestGenerationContext,
} from "./digest-generator.js";
import { formatDigestMessages, renderDailyDigestCardsInSubprocess } from "./digest-render.js";
import { DigestStore } from "./digest-store.js";
import { RoomDigestScheduler, type DigestNotice } from "./digest-scheduler.js";
import { buildPrivateQrRescueMessage, readQrCodePng, type QrRescueReason,
  type QrRescueSource } from "./qr-rescue.js";
import { RoomSendError, type RoomControlAction, type RoomDependencies, type RoomInput,
  type RoomParticipationMode, type RoomPrompt } from "./types.js";
import { roomRecord } from "./fish.js";

const AMBIENT_PLANNER_TRANSPORT_MAX_CHARS = 1000;

type RoomQqWorkerStatus = Omit<ReturnType<VoiceRoom["lifecycleStatus"]>, "audioFenceReason">
  & Pick<ReturnType<typeof workerDeliveryModes>, "configuredDeliveryMode"> & {
    effectiveDeliveryMode: "text" | "both";
    connectedAccountCount: number;
    audioCapable: boolean;
    audioBlockReason: ReturnType<VoiceRoom["lifecycleStatus"]>["audioFenceReason"]
      | "text_mode" | "tts_unavailable" | "worker_not_ready";
  };

export interface RoomQqNotice {
  type: "connected" | "disconnected" | "rejected" | "received" | "error" | "participation" | "voice-preparation" | "runtime-status";
  code: string;
  elapsedMs?: number;
  anchorRowId?: number;
  status?: RoomQqWorkerStatus;
}
const equal = (a: string, b: string) => {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const PRIVATE_IPV4_RE = new RegExp(
  `^(?:127\\.0\\.0\\.1|10\\.${OCTET}\\.${OCTET}\\.${OCTET}|172\\.(?:1[6-9]|2\\d|3[01])\\.${OCTET}\\.${OCTET}|192\\.168\\.${OCTET}\\.${OCTET})$`,
);
function resolveListenHost(raw?: string): string {
  const host = raw?.trim();
  if (!host) return "127.0.0.1";
  if (!PRIVATE_IPV4_RE.test(host)) throw new Error("room-listen-host-invalid");
  return host;
}

/** Local reverse Universal WS. One path/token/self-id per account; never starts ordinary QQ bridge. */
export async function startRoomQq(settings: RoomQqSettings,
  deps: Pick<RoomDependencies, "persona" | "permitsText" | "permitsPrompt" | "now" | "onContextCompacted">
    & Partial<Pick<RoomDependencies, "generate" | "translateVoice">>
    & {
      lifecycleModel?: RoomLifecycleModelPort;
      web?: RoomWebToolkit;
      imageFetcher?: RoomImageFetcher;
      memoryStore?: RoomMemoryStore;
      distillMemory?: MemoryDistillGenerator;
      onMemoryDistilled?: (result: MemoryDistillResult) => void;
      compactMemory?: MemoryCompactGenerator;
      learnExpression?: MemoryCompactGenerator;
      onMemoryCompacted?: (notice: MemoryCompactNotice) => void;
      digestConfig?: RoomDigestConfig;
      digestFallbackModelId?: string;
      digestGenerator?: (ctx: DigestGenerationContext, signal: AbortSignal) => Promise<DigestGenerateResult>;
      digestRenderer?: (payload: DailyDigestPayload) => Promise<readonly [Buffer, Buffer]>;
      onDigestNotice?: (notice: DigestNotice) => void;
      projectInfo?: RoomProjectInfoToolkit;
    },
  onNotice: (notice: RoomQqNotice) => void = () => {},
  voice?: { synthesize: RoomDependencies["synthesize"] },
  options: {
    disconnectGraceMs?: number;
    offlineAlertMs?: number;
    startupSingleAccountMs?: number;
    livenessProbeMs?: number;
    ingressFailoverMs?: number;
    listenHost?: string;
    qrRescueSources?: ReadonlyMap<string, QrRescueSource>;
    readQrCode?: (source: QrRescueSource) => Promise<Buffer | null>;
    digestCheckIntervalMs?: number;
  } = {}) {
  const listenHost = resolveListenHost(options.listenHost);
  const testMode = settings.apiTimeoutMs <= 1000;
  const disconnectGraceMs = options.disconnectGraceMs ?? (testMode ? 0 : 10_000);
  const offlineAlertMs = options.offlineAlertMs ?? (testMode ? 150 : 30_000);
  const startupSingleAccountMs = options.startupSingleAccountMs ?? (testMode ? 250 : 15_000);
  const livenessProbeMs = options.livenessProbeMs ?? (testMode ? 0 : 60_000);
  const ingressFailoverMs = options.ingressFailoverMs ?? (testMode ? 0 : 800);
  const qrRescueSources = options.qrRescueSources;
  const readQrCode = options.readQrCode ?? readQrCodePng;
  const workerSelected = settings.execution === "worker";
  const workerTts = typeof voice?.synthesize === "function";
  const startupModes = workerSelected ? workerDeliveryModes(settings.room.deliveryMode, workerTts) : undefined;
  const config = checkRoomConfig(startupModes
    ? { ...settings.room, deliveryMode: startupModes.effectiveDeliveryMode ?? undefined } : settings.room);
  const closePolicy = checkClosePolicy(settings.closePolicy);
  if ((settings.execution !== undefined && settings.execution !== "legacy" && !workerSelected)
    || (workerSelected && (!settings.workerQueue || typeof deps.lifecycleModel?.generate !== "function"))) {
    throw new Error("room-worker-config-invalid");
  }
  const workerQueue = workerSelected ? checkedWorkerQueue(settings.workerQueue) : undefined;
  const memoryStore = deps.memoryStore
    ?? (workerSelected ? new RoomMemoryStore(settings.dataDir, { permitsText: deps.permitsText, now: deps.now }) : undefined);
  let memoryDistiller: RoomMemoryDistiller | undefined;
  let memoryCompactor: RoomMemoryCompactor | undefined;
  // Reuse the lifecycle model endpoint through its existing JSON envelope. This
  // keeps production on the same model/config as lifecycle generation and adds
  // no second provider, dependency, config field or test-only entry point.
  const ambientPlanner: RoomAmbientPlanner | undefined = workerSelected && deps.lifecycleModel
    ? {
        plan: async (_input, prompt, signal) => {
          const character = config.characters[0]!;
          const maxChars = AMBIENT_PLANNER_TRANSPORT_MAX_CHARS;
          const roomPrompt: RoomPrompt = Object.freeze({
            systemPrompt: prompt.systemPrompt,
            messages: Object.freeze([{ role: "user" as const,
              content: `${prompt.messages[0].content}\n\nAmbient planner transport protocol: `
                + `return exactly {"kind":"reply","segments":["<planner decision JSON>"]}. `
                + `The single segment must be the planner decision JSON object, for example `
                + `{"kind":"skip"} or {"kind":"join","characterIds":["configured-id"]}. `
                + `Do not return a lifecycle skip for this request.` }]) as RoomPrompt["messages"],
            tools: Object.freeze([]) as readonly [],
            personaHash: createHash("sha256").update(prompt.systemPrompt).digest("hex"),
            characterId: character.id,
            accountKey: character.accountKey,
            voiceKey: character.voiceKey,
            targetId: 0,
          });
          const answer = await deps.lifecycleModel!.generate(roomPrompt, signal, maxChars);
          if (answer.kind === "skip") return Object.freeze({ kind: "skip" as const });
          if (answer.segments.length !== 1) throw new Error("room-ambient-planner-envelope-invalid");
          let decision: unknown;
          try { decision = JSON.parse(answer.segments[0]!); }
          catch { throw new Error("room-ambient-planner-decision-invalid"); }
          return decision;
        },
      }
    : undefined;
  if (!Number.isInteger(settings.port) || settings.port < 0 || settings.port > 65535
    || !Number.isInteger(settings.apiTimeoutMs) || settings.apiTimeoutMs < 100 || settings.apiTimeoutMs > 60000
    || settings.accounts.length !== config.characters.length
    || new Set(settings.accounts.map(a => a.accountKey)).size !== settings.accounts.length
    || new Set(settings.accounts.map(a => a.token)).size !== settings.accounts.length
    || settings.accounts.some(a => !config.characters.some(c => c.accountKey === a.accountKey) || !/^[\x21-\x7e]{16,256}$/.test(a.token))) {
    throw new Error("room-transport-config-invalid");
  }
  const notice = (type: RoomQqNotice["type"], code: string, elapsedMs?: number) => {
    try { onNotice({ type, code, ...(elapsedMs === undefined ? {} : { elapsedMs }) }); } catch { /* Observer only. */ }
  };
  const peers = new Map<string, QqPeer>();
  const ackAt = new Map<string, number>();
  const disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const offlineAlertTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingFailoverTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const recentPrimaryFingerprints = new Map<string, number>();
  const zombieOfflineAccounts = new Set<string>();
  const zombieAlertedAccounts = new Set<string>();
  let startupFallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let closing = false, closePromise: Promise<void> | undefined;
  let workerStarted = false;
  let digestScheduler: RoomDigestScheduler | undefined;
  const clearTimerMap = (timers: Map<string, ReturnType<typeof setTimeout>>, key?: string) => {
    if (key !== undefined) {
      const existing = timers.get(key);
      if (existing) { clearTimeout(existing); timers.delete(key); }
      return;
    }
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  };
  const ensureWorkerStarted = () => {
    if (!workerSelected || workerStarted || closing) return;
    workerStarted = true;
    if (startupFallbackTimer) { clearTimeout(startupFallbackTimer); startupFallbackTimer = undefined; }
    digestScheduler?.notifyPeerOnline();
    void room.startLifecycleProductionWorker({ model: deps.lifecycleModel!, ambientPlanner,
      ...(deps.web ? { web: deps.web } : {}),
      ...(deps.imageFetcher ? { imageFetcher: deps.imageFetcher } : {}),
      ...(memoryStore ? { memoryStore } : {}),
      ...(memoryDistiller ? { memoryDistiller } : {}),
      ...(memoryCompactor ? { memoryCompactor } : {}),
      ...(deps.projectInfo ? { projectInfo: deps.projectInfo } : {}),
      apiTimeoutMs: settings.apiTimeoutMs,
      closePolicy, dispatch: async request => {
        if (closing || request.signal.aborted) throw new RoomSendError("rejected");
        const peer = peers.get(request.attempt.accountKey);
        if (!peer?.open) throw new RoomSendError("rejected");
        if (request.medium === "audio" && !request.bytes) throw new RoomSendError("rejected");
        const attemptOptions = {
          attemptId: request.attempt.attemptId, beforeSend: request.beforeSend, observe: request.observe,
          released: request.released, physicalSettled: request.physicalSettled, notSent: request.notSent,
          capacity: closePolicy.perAccountCapacity,
        };
        const splitFallbackNodes = request.item.segment.text.split(/\n{2,}/).map(part => part.trim()).filter(Boolean);
        const forwardNodes = request.medium === "text"
          ? (request.forwardNodes?.length
            ? request.forwardNodes
            : request.item.segment.deliveryMode === "text"
              && shouldDeliverAsForwardCard({
                text: request.item.segment.text,
                segmentCount: splitFallbackNodes.length,
              })
              ? splitFallbackNodes
              : undefined)
          : undefined;
        if (forwardNodes && forwardNodes.length > 0) {
          const messages = forwardNodes.map(nodeText => ({
            type: "node",
            data: {
              uin: request.item.character.selfId,
              name: request.item.character.name,
              content: [{ type: "text", data: { text: nodeText } }],
            },
          }));
          try {
            return await peer.requestAttempt("send_group_forward_msg",
              { group_id: Number(config.groupId), messages }, attemptOptions);
          } catch (error) {
            throw new RoomSendError(error instanceof QqApiError && error.code === "api-rejected" ? "rejected" : "uncertain");
          }
        }
        const message = request.medium === "audio" ? [roomRecord(request.bytes!)]
          : [{ type: "text", data: { text: request.item.segment.text } }];
        try { return await peer.requestAttempt("send_group_msg", { group_id: Number(config.groupId), message, auto_escape: true },
          attemptOptions); }
        catch (error) { throw new RoomSendError(error instanceof QqApiError && error.code === "api-rejected" ? "rejected" : "uncertain"); }
      }, beginClose: until => { for (const p of peers.values()) p.beginObservationClose(until); },
      sealObservations: () => Promise.all([...peers.values()].map(p => p.sealObservations())).then(() => {}),
    }).catch(() => notice("error", "room-worker-startup-failed"));
  };
  const room = new VoiceRoom(join(settings.dataDir, "room.sqlite"), config, {
    persona: deps.persona, ...(deps.translateVoice ? { translateVoice: deps.translateVoice } : {}),
    permitsText: deps.permitsText, ...(deps.permitsPrompt ? { permitsPrompt: deps.permitsPrompt } : {}),
    ...(deps.now ? { now: deps.now } : {}), ...(deps.onContextCompacted ? { onContextCompacted: deps.onContextCompacted } : {}),
    voiceAvailable: Boolean(voice), onParticipation: decision => notice("participation", decision.reason),
    onVoicePreparation: decision => notice("voice-preparation", decision.code, decision.elapsedMs),
    onAmbientParticipation: ({ code, anchorRowId }) => onNotice({ type: "participation", code, anchorRowId }),
    synthesize: voice?.synthesize ?? (async () => { throw new Error("room-voice-unavailable"); }),
  }, { execution: "lifecycle" });
  if (workerSelected && memoryStore && deps.distillMemory) {
    memoryDistiller = new RoomMemoryDistiller({
      dataDir: settings.dataDir,
      store: room.store,
      memoryStore,
      generate: deps.distillMemory,
      permitsText: deps.permitsText,
      now: deps.now,
      onDistilled: deps.onMemoryDistilled,
    });
  }
  if (workerSelected && deps.compactMemory) {
    // The window the prompt selects is the one compaction overflows from, so both read the
    // same number: a row outside one boundary but inside the other would never be shown and
    // never be summarized either.
    memoryCompactor = new RoomMemoryCompactor({
      store: room.store,
      generate: deps.compactMemory,
      permitsText: deps.permitsText,
      now: deps.now,
      windowRows: roomHistoryWindowRows(config.limits),
      ...(deps.onMemoryCompacted ? { onCompacted: deps.onMemoryCompacted } : {}),
    });
  }
  const findHealthyDigestPeer = () => {
    for (const character of config.characters) {
      const candidate = peers.get(character.accountKey);
      if (candidate?.open && !zombieOfflineAccounts.has(character.accountKey)) {
        return { peer: candidate, character };
      }
    }
    return undefined;
  };
  if (workerSelected && deps.digestConfig?.enabled) {
    const digestConfig = deps.digestConfig;
    const digestStore = new DigestStore(settings.dataDir);
    const renderCards = deps.digestRenderer ?? (payload => renderDailyDigestCardsInSubprocess(payload, {
      regularPath: digestConfig.fontRegularPath,
      boldPath: digestConfig.fontBoldPath,
      dataDir: settings.dataDir,
    }));
    digestScheduler = new RoomDigestScheduler({
      config: digestConfig,
      fallbackModelId: deps.digestFallbackModelId ?? "primary",
      store: digestStore,
      generate: deps.digestGenerator,
      renderCards,
      canDeliver: () => !closing && workerStarted && Boolean(findHealthyDigestPeer()),
      deliver: async (payload, cards) => {
        const target = findHealthyDigestPeer();
        if (!target) throw new RoomSendError("rejected");
        const { openingText, introNodeText, promptsNodeText } = formatDigestMessages(payload);
        if (!deps.permitsText(openingText) || !deps.permitsText(introNodeText) || !deps.permitsText(promptsNodeText)) {
          throw new Error("digest-privacy-rejected");
        }
        await target.peer.request("send_group_msg", {
          group_id: Number(config.groupId),
          message: [{ type: "text", data: { text: openingText } }],
          auto_escape: true,
        });
        const makeNode = (content: unknown[]) => ({
          type: "node",
          data: { uin: target.character.selfId, name: target.character.name, content },
        });
        await target.peer.request("send_group_forward_msg", {
          group_id: Number(config.groupId),
          messages: [
            makeNode([{ type: "text", data: { text: introNodeText } }]),
            makeNode([{ type: "image", data: { file: `base64://${cards[0].toString("base64")}` } }]),
            makeNode([{ type: "image", data: { file: `base64://${cards[1].toString("base64")}` } }]),
            makeNode([{ type: "text", data: { text: promptsNodeText } }]),
          ],
        });
      },
      now: deps.now,
      checkIntervalMs: options.digestCheckIntervalMs,
      onNotice: deps.onDigestNotice,
    });
  }
  let workerModes: Pick<RoomQqWorkerStatus, "configuredDeliveryMode" | "effectiveDeliveryMode"> | undefined;
  if (startupModes) {
    try {
      const effectiveDeliveryMode = startupModes.effectiveDeliveryMode ?? room.store.deliveryMode();
      if (effectiveDeliveryMode !== "text" && effectiveDeliveryMode !== "both") throw new RoomWorkerDeliveryError("stored");
      workerModes = { configuredDeliveryMode: startupModes.configuredDeliveryMode, effectiveDeliveryMode };
    } catch (error) { await room.close(); throw error; }
  }
  function workerStatus(): RoomQqWorkerStatus | undefined {
    if (!workerModes) return;
    const { audioFenceReason, ...runtime } = room.lifecycleStatus();
    const liveDelivery = room.store.deliveryMode();
    const effectiveDeliveryMode: "text" | "both" = liveDelivery === "both" && workerTts ? "both" : "text";
    const audioCapable = effectiveDeliveryMode === "both";
    const audioBlockReason = audioFenceReason ?? (!audioCapable
      ? workerTts || workerModes.configuredDeliveryMode === "text"
        ? "text_mode"
        : "tts_unavailable"
      : !runtime.ingressReady ? "worker_not_ready" : null);
    return {
      ...runtime,
      configuredDeliveryMode: workerModes.configuredDeliveryMode,
      effectiveDeliveryMode,
      connectedAccountCount: peers.size,
      audioCapable,
      audioBlockReason,
    };
  }
  let lastWorkerStatus: string | undefined;
  function publishWorkerStatus() {
    const status = workerStatus();
    if (!status) return;
    const snapshot = JSON.stringify(status);
    if (snapshot === lastWorkerStatus) return;
    lastWorkerStatus = snapshot;
    try { onNotice({ type: "runtime-status", code: "room-worker-status", status }); } catch { /* Observer only. */ }
  }
  const MAX_PUBLISH_BODY_BYTES = 4 * 1024 * 1024;
  const PNG_MAGIC_HEX = "89504e470d0a1a0a";
  const sendJson = (res: ServerResponse, statusCode: number, body: unknown) => {
    const encoded = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(encoded.length),
      Connection: "close",
    });
    res.end(encoded);
  };
  const readJsonBody = (req: IncomingMessage, maxBytes: number): Promise<unknown> => new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new Error("payload-too-large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid-json"));
      }
    });
    req.on("error", err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });

  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    if (req.method === "POST" && req.url === "/internal/digest/publish") {
      const auth = req.headers.authorization;
      const primaryToken = settings.accounts[0]?.token ?? "";
      if (typeof auth !== "string" || !primaryToken || !equal(auth, `Bearer ${primaryToken}`)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      if (!digestScheduler) {
        sendJson(res, 503, { ok: false, error: "digest-disabled" });
        return;
      }
      void (async () => {
        try {
          const rawBody = await readJsonBody(req, MAX_PUBLISH_BODY_BYTES);
          if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
            sendJson(res, 400, { ok: false, error: "invalid-body" });
            return;
          }
          const body = rawBody as Record<string, unknown>;
          const rawPayload = body.payload;
          if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
            sendJson(res, 400, { ok: false, error: "invalid-payload" });
            return;
          }
          const payloadObj = rawPayload as Record<string, unknown>;
          const date = typeof payloadObj.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(payloadObj.date)
            ? payloadObj.date : "";
          const terms = Array.isArray(payloadObj.terms) ? payloadObj.terms : [];
          const d0 = typeof (terms[0] as { domain?: unknown } | undefined)?.domain === "string"
            ? String((terms[0] as { domain: string }).domain) : "";
          const d1 = typeof (terms[1] as { domain?: unknown } | undefined)?.domain === "string"
            ? String((terms[1] as { domain: string }).domain) : "";
          if (!date || !d0 || !d1) {
            sendJson(res, 400, { ok: false, error: "missing-date-or-domains" });
            return;
          }
          const validated = parseDailyDigestPayload(
            JSON.stringify(rawPayload),
            { date, targetDomains: [d0, d1], coveredTerms: [] },
            deps.permitsText,
          );
          if (!Array.isArray(body.cardsBase64) || body.cardsBase64.length !== 2
            || typeof body.cardsBase64[0] !== "string" || typeof body.cardsBase64[1] !== "string") {
            sendJson(res, 400, { ok: false, error: "invalid-cards" });
            return;
          }
          const png1 = Buffer.from(body.cardsBase64[0], "base64");
          const png2 = Buffer.from(body.cardsBase64[1], "base64");
          if (png1.length < 8 || png2.length < 8
            || png1.subarray(0, 8).toString("hex") !== PNG_MAGIC_HEX
            || png2.subarray(0, 8).toString("hex") !== PNG_MAGIC_HEX) {
            sendJson(res, 400, { ok: false, error: "invalid-png" });
            return;
          }
          const modelId = typeof body.modelId === "string" && body.modelId.trim()
            ? body.modelId.trim().slice(0, 64)
            : "agy-automation";
          const result = await digestScheduler.publishExternal(validated, [png1, png2], {
            force: Boolean(body.force),
            modelId,
          });
          sendJson(res, 200, { ok: true, result });
        } catch (error) {
          const code = error instanceof Error ? error.message : "publish-failed";
          const statusCode = code === "payload-too-large" ? 413 : 400;
          sendJson(res, statusCode, { ok: false, error: code });
        }
      })();
      return;
    }
    res.writeHead(404, { Connection: "close" });
    res.end();
  });
  server.headersTimeout = 5000; server.requestTimeout = 30000;
  const connections = new Set<Socket>();
  server.on("connection", socket => { connections.add(socket); socket.once("close", () => connections.delete(socket)); });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });

  async function acknowledge(accountKey: string, text: string, throttle = true) {
    // Independent best-effort control ACK; never blocks stop and cannot accumulate a control queue.
    if (throttle) {
      const now = Date.now();
      if (now - (ackAt.get(accountKey) ?? -Infinity) < 1000) return;
      ackAt.set(accountKey, now);
    }
    try { await peers.get(accountKey)?.request("send_group_msg", { group_id: Number(config.groupId),
      message: [{ type: "text", data: { text } }], auto_escape: true }); }
    catch { notice("error", "control-ack-failed"); }
  }
  function alertHealthyPeer(excludeAccountKey: string, text: string) {
    let targetKey: string | undefined;
    for (const [key, candidate] of peers.entries()) {
      if (key === excludeAccountKey || !candidate.open) continue;
      if (!zombieOfflineAccounts.has(key)) { targetKey = key; break; }
      targetKey ??= key;
    }
    if (targetKey) void acknowledge(targetKey, text, false);
  }
  async function sendQrRescuePrivate(offlineAccountKey: string, reason: QrRescueReason,
    preferredSenderKey?: string): Promise<boolean> {
    const source = qrRescueSources?.get(offlineAccountKey);
    if (!source) return false;
    let senderKey = preferredSenderKey && preferredSenderKey !== offlineAccountKey
      && peers.get(preferredSenderKey)?.open && !zombieOfflineAccounts.has(preferredSenderKey)
      ? preferredSenderKey : undefined;
    if (!senderKey) {
      for (const [key, candidate] of peers.entries()) {
        if (key === offlineAccountKey || !candidate.open) continue;
        if (!zombieOfflineAccounts.has(key)) { senderKey = key; break; }
        senderKey ??= key;
      }
    }
    if (!senderKey) return false;
    const png = await readQrCode(source);
    if (!png) {
      notice("error", "qr-rescue-unavailable");
      return false;
    }
    const offlineChar = config.characters.find(c => c.accountKey === offlineAccountKey);
    const message = buildPrivateQrRescueMessage(offlineChar?.name ?? offlineAccountKey, png, reason);
    try {
      await peers.get(senderKey)?.request("send_private_msg", {
        user_id: Number(config.ownerId),
        message,
      });
      notice("disconnected", "qr-rescue-sent");
      return true;
    } catch {
      notice("error", "qr-rescue-failed");
      return false;
    }
  }
  function handleLifecycleInput(accountKey: string, input: RoomInput) {
    try {
      const receipt = room.receiveLifecycle(input, workerQueue!);
      notice("received", receipt);
      if (receipt === "control") {
        const trimmed = input.text.trim();
        if (/^\/room\s+qr$/.test(trimmed)) {
          const offlineChars = config.characters.filter(
            c => !peers.get(c.accountKey)?.open || zombieOfflineAccounts.has(c.accountKey));
          if (!offlineChars.length) {
            void acknowledge(accountKey, "当前所有账号均在线，无需扫码。");
            return;
          }
          if (!qrRescueSources?.size) {
            void acknowledge(accountKey, "未配置二维码互救来源（ROOM_QR_RESCUE_SOURCES）。");
            return;
          }
          void (async () => {
            const sentNames: string[] = [];
            for (const c of offlineChars) {
              if (await sendQrRescuePrivate(c.accountKey, "manual", accountKey)) {
                sentNames.push(c.name);
              }
            }
            const reply = sentNames.length > 0
              ? `已私聊发送 ${sentNames.join("、")} 的最新登录二维码，请在手机 QQ 查收。`
              : "未能读取到有效二维码图片或私聊发送失败，请检查容器日志或稍后重试。";
            if (deps.permitsText(reply)) void acknowledge(accountKey, reply);
          })();
          return;
        }
        const digestCmd = /^\/room\s+digest(?:\s+(status|now|force))?$/.exec(trimmed);
        if (digestCmd) {
          const sub = digestCmd[1] ?? "status";
          if (sub === "status") {
            if (!digestScheduler) {
              const msg = "每日词卡未启用（可配置 DIGEST_API_KEY 或设置 DIGEST_ENABLED=true）。";
              if (deps.permitsText(msg)) void acknowledge(accountKey, msg);
              return;
            }
            const st = digestScheduler.statusSnapshot();
            const todayLabel = st.todayStatus === "sent"
              ? "今日已发送"
              : st.todayStatus === "pending_send"
                ? "今日待补发"
                : "今日未生成";
            const summary = `每日词卡：${st.enabled ? "已开启" : "未开启"}｜时间 ${st.schedule} (${st.timeZone})｜模型 ${st.modelId}(${st.modelMode})｜${todayLabel}｜累计 ${st.totalSent} 期｜领域：${st.domains.join(" / ")}`;
            if (deps.permitsText(summary)) void acknowledge(accountKey, summary);
            return;
          }
          if (!digestScheduler) {
            const msg = "每日词卡尚未启用，请先配置 DIGEST_API_KEY 或设置 DIGEST_ENABLED=true。";
            if (deps.permitsText(msg)) void acknowledge(accountKey, msg);
            return;
          }
          const force = sub === "force";
          void acknowledge(accountKey, force
            ? "正在强制重新生成并发送今日词卡，请稍候（约 20~60 秒）..."
            : "正在生成并发送今日词卡，请稍候（约 20~60 秒）...");
          void digestScheduler.triggerNow({ force }).then(result => {
            if (result.kind === "already_sent") {
              void acknowledge(accountKey, `今日（${result.date}）词卡已发送过；如需重新生成请发送 /room digest force。`, false);
            } else if (result.kind === "busy") {
              void acknowledge(accountKey, "今日词卡正在生成中，请稍后再试。", false);
            } else if (result.kind === "worker_not_ready" || result.kind === "generated_pending") {
              void acknowledge(accountKey, `今日（${result.date}）词卡已生成并暂存，待账号恢复在线后自动发送。`, false);
            } else if (result.kind === "failed") {
              // The stored reason is a raw error message that can carry model output, so the
              // group only ever sees the fixed text for this failure.
              void acknowledge(accountKey, userNotice("digest_failed"), false);
            }
          });
          return;
        }
        const controlFeedback = room.consumeControlFeedback(input);
        if (trimmed.startsWith("/room dream ") || (input.senderId === config.ownerId && /^以后(?:回答|回复|讲技术)/u.test(trimmed))) {
          if (controlFeedback && input.senderId === config.ownerId && deps.permitsText(controlFeedback)) {
            const peer = peers.get(accountKey);
            if (peer?.open) {
              void peer.request("send_private_msg", {
                user_id: Number(config.ownerId), message: [{ type: "text", data: { text: controlFeedback } }], auto_escape: true,
              }).catch(() => notice("error", "dream-private-feedback-failed"));
            }
          }
          return;
        }
        const lifecycle = room.store.lifecycleControlState();
        const funEnabled = room.store.entertainmentMode();
        let text: string;
        if (controlFeedback !== undefined) {
          text = controlFeedback;
        } else {
          const memoryCmd = parseMemoryCommand(trimmed, { permitsText: deps.permitsText });
          if (memoryCmd?.kind === "list") {
            text = memoryStore
              ? formatMemorySummary(memoryStore.list(), { permitsText: deps.permitsText })
              : "长期记忆未启用。";
          } else {
            const st = workerStatus();
            const styleLabel = funEnabled ? "娱乐模式" : "主模式";
            text = st
              ? `房间状态：模式 ${lifecycle.mode}｜风格 ${styleLabel}｜投递 ${st.effectiveDeliveryMode}｜在线 ${st.connectedAccountCount}/${config.characters.length}｜${st.textCanProgress ? "文字正常" : "文字未就绪"}｜${st.audioBlockReason ? `语音受阻(${st.audioBlockReason})` : "语音正常"}${st.faultReason ? `｜故障(${st.faultReason})` : ""}`
              : `房间模式：${lifecycle.mode}｜风格 ${styleLabel}`;
          }
        }
        if (deps.permitsText(text)) {
          void acknowledge(accountKey, text);
        }
      } else if (receipt === "rejected" && input.senderId === config.ownerId && input.text.trim().startsWith("/room")) {
        const memoryCmd = parseMemoryCommand(input.text.trim(), { permitsText: deps.permitsText });
        if (memoryCmd?.kind === "rejected") {
          void acknowledge(accountKey, "未保存：记忆内容未通过隐私或安全检查。");
        } else if (memoryCmd?.kind === "invalid") {
          const usage = memoryCmd.action === "remember"
            ? "用法：/room remember <要记住的事实>"
            : memoryCmd.action === "forget"
              ? "用法：/room forget <编号或关键词>"
              : "用法：/room memory";
          void acknowledge(accountKey, `指令格式无效（${usage}）。`);
        }
      }
    } catch {
      try {
        room.store.cancelLifecycleAll("ingress_failed", Date.now());
      } catch { /* Do not continue on unavailable storage. */ }
      notice("error", "room-input-failed");
    }
  }
  function pruneFingerprints(now: number) {
    for (const [key, ts] of recentPrimaryFingerprints) {
      if (now - ts > 5000) recentPrimaryFingerprints.delete(key);
    }
  }
  server.on("upgrade", (req, socket, head) => {
    const deny = (status: number) => { notice("rejected", `upgrade-${status}`); socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    if (closing) { deny(503); return; }
    if (req.headers.origin || req.headers["x-client-role"] !== "Universal") { deny(403); return; }
    const account = settings.accounts.find(a => req.url === `/room/${a.accountKey}`);
    if (!account) { deny(404); return; }
    const auth = req.headers.authorization;
    if (typeof auth !== "string" || !equal(auth, `Bearer ${account.token}`)) { deny(401); return; }
    const character = config.characters.find(c => c.accountKey === account.accountKey)!;
    if (req.headers["x-self-id"] !== character.selfId) { deny(403); return; }
    if (peers.has(account.accountKey)) { deny(409); return; }
    sockets.handleUpgrade(req, socket, head, ws => {
      const peer = new QqPeer(ws, settings.apiTimeoutMs, value => {
        if (closing || peers.get(account.accountKey) !== peer) return;
        const input = parseRoomQqMessage(value, account.accountKey, config);
        if (!input) return;
        if (!room.ready) { notice("rejected", "room-not-ready"); return; }
        if (ingressFailoverMs <= 0) {
          handleLifecycleInput(account.accountKey, input);
          return;
        }
        const now = Date.now();
        pruneFingerprints(now);
        const fingerprint = `${input.senderId}\0${input.text.trim()}\0${input.images?.length ?? 0}`;
        if (account.accountKey === room.activeIngressAccountKey()) {
          recentPrimaryFingerprints.set(fingerprint, now);
          clearTimerMap(pendingFailoverTimers, fingerprint);
          handleLifecycleInput(account.accountKey, input);
          return;
        }
        if (recentPrimaryFingerprints.has(fingerprint)) {
          handleLifecycleInput(account.accountKey, input);
          return;
        }
        if (!pendingFailoverTimers.has(fingerprint)) {
          const timer = setTimeout(() => {
            pendingFailoverTimers.delete(fingerprint);
            if (closing || peers.get(account.accountKey) !== peer || !peer.open) return;
            const activeKey = room.activeIngressAccountKey();
            if (activeKey !== account.accountKey) {
              zombieOfflineAccounts.add(activeKey);
              try { room.setOnline(activeKey, false); } catch { notice("error", "disconnect-state-failed"); }
              notice("disconnected", "ingress-failover");
              publishWorkerStatus();
              if (!zombieAlertedAccounts.has(activeKey)) {
                zombieAlertedAccounts.add(activeKey);
                const deadChar = config.characters.find(c => c.accountKey === activeKey);
                void acknowledge(account.accountKey,
                  `提醒：${deadChar?.name ?? activeKey} 疑似假在线（未收到群消息），已自动切换由在线账号接管服务，请检查登录状态。`, false);
                void sendQrRescuePrivate(activeKey, "zombie", account.accountKey);
              }
            }
            handleLifecycleInput(account.accountKey, input);
          }, ingressFailoverMs);
          timer.unref();
          pendingFailoverTimers.set(fingerprint, timer);
        }
      });
      peers.set(account.accountKey, peer);
      clearTimerMap(disconnectTimers, account.accountKey);
      clearTimerMap(offlineAlertTimers, account.accountKey);
      zombieOfflineAccounts.delete(account.accountKey);
      zombieAlertedAccounts.delete(account.accountKey);
      room.setOnline(account.accountKey, true);
      if (workerSelected && !workerStarted) {
        if (peers.size === config.characters.length) {
          ensureWorkerStarted();
        } else if (peers.size > 0 && !startupFallbackTimer && startupSingleAccountMs >= 0) {
          startupFallbackTimer = setTimeout(() => {
            startupFallbackTimer = undefined;
            if (!closing && peers.size > 0) ensureWorkerStarted();
          }, startupSingleAccountMs);
          startupFallbackTimer.unref();
        }
      }
      notice("connected", "account-online");
      publishWorkerStatus();
      if (workerStarted) digestScheduler?.notifyPeerOnline();
      ws.once("close", () => {
        if (peers.get(account.accountKey) !== peer) return;
        peers.delete(account.accountKey);
        zombieOfflineAccounts.delete(account.accountKey);
        zombieAlertedAccounts.delete(account.accountKey);
        if (!closing) {
          const applyOffline = () => {
            if (closing || peers.has(account.accountKey)) return;
            try { room.setOnline(account.accountKey, false); } catch { notice("error", "disconnect-state-failed"); }
            notice("disconnected", "account-offline");
            publishWorkerStatus();
          };
          if (account.accountKey === room.activeIngressAccountKey() && disconnectGraceMs > 0) {
            clearTimerMap(disconnectTimers, account.accountKey);
            const timer = setTimeout(() => {
              disconnectTimers.delete(account.accountKey);
              applyOffline();
            }, disconnectGraceMs);
            timer.unref();
            disconnectTimers.set(account.accountKey, timer);
            publishWorkerStatus();
          } else {
            applyOffline();
          }
          if (offlineAlertMs > 0) {
            clearTimerMap(offlineAlertTimers, account.accountKey);
            const alertTimer = setTimeout(() => {
              offlineAlertTimers.delete(account.accountKey);
              if (closing || peers.has(account.accountKey)) return;
              notice("disconnected", "account-offline-alert");
              alertHealthyPeer(account.accountKey,
                `提醒：${character.name} 的 NapCat 连接已断开，当前由在线账号继续服务，请检查登录状态。`);
              void sendQrRescuePrivate(account.accountKey, "offline");
            }, offlineAlertMs);
            alertTimer.unref();
            offlineAlertTimers.set(account.accountKey, alertTimer);
          }
        }
      });
    });
  });
  sockets.on("error", () => notice("error", "websocket-server-failed"));
  server.on("error", () => notice("error", "http-server-failed"));
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject);
      server.listen(settings.port, listenHost, () => { server.off("error", reject); resolve(); }); });
  } catch (error) { sockets.close(); await room.close(); throw error; }
  digestScheduler?.start();
  publishWorkerStatus();
  const runLivenessProbe = async () => {
    if (closing) return;
    for (const [accountKey, peer] of [...peers.entries()]) {
      if (closing || !peer.open) continue;
      let status: unknown;
      try {
        status = await peer.requestData("get_status", {});
      } catch {
        continue;
      }
      if (closing || peers.get(accountKey) !== peer) continue;
      if (!status || typeof status !== "object") continue;
      const row = status as { online?: unknown; good?: unknown };
      if (row.online === false || row.good === false) {
        const newlyOffline = !zombieOfflineAccounts.has(accountKey);
        zombieOfflineAccounts.add(accountKey);
        if (newlyOffline) {
          try { room.setOnline(accountKey, false); } catch { notice("error", "disconnect-state-failed"); }
          notice("disconnected", "account-zombie-offline");
          publishWorkerStatus();
        }
        if (!zombieAlertedAccounts.has(accountKey)) {
          zombieAlertedAccounts.add(accountKey);
          const deadChar = config.characters.find(c => c.accountKey === accountKey);
          alertHealthyPeer(accountKey,
            `提醒：${deadChar?.name ?? accountKey} 的 QQ 登录态已失效（假在线），已自动切换由在线账号继续服务，请重新扫码。`);
          void sendQrRescuePrivate(accountKey, "zombie");
        }
      } else if (row.online === true && row.good !== false && zombieOfflineAccounts.has(accountKey)) {
        zombieOfflineAccounts.delete(accountKey);
        zombieAlertedAccounts.delete(accountKey);
        try { room.setOnline(accountKey, true); } catch { /* Ignore if closed. */ }
        notice("connected", "account-online");
        publishWorkerStatus();
      }
    }
  };
  const dreamAbort = new AbortController();
  const generateDream = deps.learnExpression;
  const dreamTimer = workerSelected && generateDream ? setInterval(() => {
    const now = deps.now?.() ?? Date.now();
    for (const character of config.characters) {
      void dreamNight(room.store, character.id, room.store.actor(config.ownerId), now,
        generateDream, deps.permitsText, dreamAbort.signal).catch(() => notice("error", "room-dream-failed"));
    }
  }, 60000).unref() : undefined;
  const poll = setInterval(() => {
    publishWorkerStatus();
  }, 500);
  const heartbeat = setInterval(() => {
    for (const peer of peers.values()) { if (!peer.alive) peer.close(); else { peer.alive = false; try { peer.socket.ping(); } catch { peer.close(); } } }
  }, 15000);
  const livenessTimer = livenessProbeMs > 0
    ? setInterval(() => { void runLivenessProbe(); }, livenessProbeMs)
    : undefined;
  poll.unref(); heartbeat.unref(); livenessTimer?.unref();
  const port = (server.address() as AddressInfo).port;
  return {
    room, url: `ws://${listenHost}:${port}`,
    status: () => ({ online: peers.size, ...room.status(), ...(workerModes ? { worker: workerStatus() } : {}) }),
    /** Local deterministic control seam; production Legacy receive() still owns command parsing. */
    control: (action: RoomControlAction, input: RoomInput, mode?: RoomParticipationMode) => room.handleControl(action, input, mode),
    close(): Promise<void> {
      return closePromise ??= (async () => {
        dreamAbort.abort();
        clearInterval(dreamTimer);
        closing = true; digestScheduler?.stop(); clearInterval(poll); clearInterval(heartbeat);
        if (livenessTimer) clearInterval(livenessTimer);
        clearTimerMap(disconnectTimers); clearTimerMap(offlineAlertTimers); clearTimerMap(pendingFailoverTimers);
        if (startupFallbackTimer) { clearTimeout(startupFallbackTimer); startupFallbackTimer = undefined; }
        try {
          if (!workerSelected) { for (const peer of peers.values()) peer.close(); peers.clear(); }
          await room.close();
        } finally {
          for (const peer of peers.values()) peer.close(); peers.clear(); sockets.close();
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => { for (const socket of connections) socket.destroy(); reject(new Error("room-release-timeout")); }, closePolicy.releaseMs);
            server.close(error => { clearTimeout(timer); if (error) reject(error); else resolve(); });
            for (const socket of connections) socket.destroy();
          });
        }
      })();
    },
  };
}
