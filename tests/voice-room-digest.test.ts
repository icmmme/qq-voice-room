import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { textVariants } from "../src/identity-safety.js";
import { PrivacyGuard } from "../src/privacy.js";
import { checkRoomConfig } from "../src/voice-room/config.js";
import {
  DEFAULT_AI_STUDIO_BASE_URL,
  DEFAULT_DIGEST_DOMAINS,
  DEFAULT_DIGEST_MODEL_ID,
  readRoomDigestConfig,
} from "../src/voice-room/digest-config.js";
import {
  buildDigestPrompts,
  createDailyDigestGenerator,
  parseDailyDigestPayload,
  sanitizeDigestSvg,
  type DailyDigestPayload,
  type DigestGenerationContext,
} from "../src/voice-room/digest-generator.js";
import {
  formatDigestMessages,
  renderDailyDigestCards,
  renderDailyDigestCardsInSubprocess,
} from "../src/voice-room/digest-render.js";
import { RoomDigestScheduler, zonedDateParts } from "../src/voice-room/digest-scheduler.js";
import { DigestStore } from "../src/voice-room/digest-store.js";
import { RoomMemoryStore } from "../src/voice-room/memory.js";
import { startRoomQq } from "../src/voice-room/qq-server.js";

function sampleModelJson(domain0: string, domain1: string, suffix = ""): string {
  return JSON.stringify({
    themeTitle: `结构与节奏的配合${suffix}`,
    openingSummary: `今天带来「核心术语甲${suffix}」和「核心术语乙${suffix}」，分别解决构图聚焦和异步抗压。`,
    terms: [
      {
        domain: domain0,
        termZh: `核心术语甲${suffix}`,
        termEn: `Concept Alpha ${suffix || "One"}`,
        oneLiner: "一句话讲明白这个视觉控制概念。",
        keyMetrics: [
          { value: "指标 1", label: "核心判据说明一" },
          { value: "指标 2", label: "核心判据说明二" },
          { value: "指标 3", label: "核心判据说明三" },
        ],
        whyItExists: "没有它时画面缺少秩序，用户不知道第一眼看哪里。",
        useCases: ["评审画面构图与视觉焦点", "给设计师或 AI 提出明确改造要求"],
        exampleCaption: "左图散乱堆砌，右图通过主次留白一眼聚焦。",
        svgDiagram: `<svg viewBox="0 0 680 260"><rect x="20" y="20" width="640" height="220" rx="8" fill="#FFFFFF" stroke="#E7E5E4"/><text x="340" y="135" text-anchor="middle" font-size="18" fill="#1C1917">示例图解甲</text></svg>`,
        confusedWith: [
          { term: "相近概念A", difference: "前者管视线落点顺序，后者只管元素对齐。" },
        ],
        commonMistakes: ["把所有按钮都标成高饱和主色，导致没有重点。"],
        promptTemplate: "“请按主次权重拉开三层视觉落点，保留唯一强焦点。”",
      },
      {
        domain: domain1,
        termZh: `核心术语乙${suffix}`,
        termEn: `Concept Beta ${suffix || "Two"}`,
        oneLiner: "一句话讲明白这个架构稳定性概念。",
        keyMetrics: [
          { value: "阈值上限", label: "超过即触发保护机制" },
          { value: "零无界队列", label: "避免积压打爆内存" },
          { value: "快速降级", label: "保住主链路可用性" },
        ],
        whyItExists: "上游流量突增或下游变慢时，防止雪崩拖垮整条链路。",
        useCases: ["控制高并发异步任务积压", "保护下游数据库与第三方 API"],
        exampleCaption: "当下游消费变慢时，限流闸口先蓄水再按固定速率放行。",
        svgDiagram: `<svg viewBox="0 0 680 260"><rect x="30" y="40" width="220" height="180" fill="#EFF6FF" stroke="#1D4ED8"/><text x="140" y="135" text-anchor="middle" font-size="16" fill="#1D4ED8">上游请求</text></svg>`,
        confusedWith: [
          { term: "相近概念B", difference: "前者主动丢弃或排队保护系统，后者只是事后报错。" },
        ],
        commonMistakes: ["只加无界队列不设上限，最终把内存打爆。"],
        promptTemplate: "“为该异步出口加上有界队列与背压阈值，超过上限快速降级。”",
      },
    ],
  });
}

function samplePayload(date = "2026-12-07", domain0 = "美术设计", domain1 = "前端 UI/UX 设计"): DailyDigestPayload {
  const ctx: DigestGenerationContext = {
    date,
    targetDomains: [domain0, domain1],
    coveredTerms: [],
  };
  return parseDailyDigestPayload(sampleModelJson(domain0, domain1), ctx);
}

function pngDimensions(buf: Buffer): { width: number; height: number } {
  assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

test("readRoomDigestConfig handles defaults, AI Studio auto-enable, placeholders, and validation", () => {
  const defaults = readRoomDigestConfig({});
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.hour, 8);
  assert.equal(defaults.minute, 0);
  assert.equal(defaults.timeZone, "Asia/Shanghai");
  assert.equal(defaults.thinkingEffort, "low");
  assert.deepEqual(defaults.domains, DEFAULT_DIGEST_DOMAINS);
  assert.equal(defaults.dedicated, undefined);

  const placeholderIgnored = readRoomDigestConfig({
    DIGEST_API_KEY: "replace-with-your-api-key",
  });
  assert.equal(placeholderIgnored.enabled, false);
  assert.equal(placeholderIgnored.dedicated, undefined);

  const aiStudio = readRoomDigestConfig({
    DIGEST_API_KEY: "test-aistudio-key-123456",
  });
  assert.equal(aiStudio.enabled, true);
  assert.equal(aiStudio.dedicated?.baseUrl, DEFAULT_AI_STUDIO_BASE_URL);
  assert.equal(aiStudio.dedicated?.modelId, DEFAULT_DIGEST_MODEL_ID);
  assert.equal(aiStudio.dedicated?.apiKey, "test-aistudio-key-123456");

  const disabledOverride = readRoomDigestConfig({
    DIGEST_API_KEY: "test-aistudio-key-123456",
    DIGEST_ENABLED: "false",
    DIGEST_HOUR: "9",
    DIGEST_MINUTE: "30",
    DIGEST_DOMAINS: "电影编导，后端架构设计、平面设计",
  });
  assert.equal(disabledOverride.enabled, false);
  assert.equal(disabledOverride.hour, 9);
  assert.equal(disabledOverride.minute, 30);
  assert.deepEqual(disabledOverride.domains, ["电影编导", "后端架构设计", "平面设计"]);

  assert.throws(() => readRoomDigestConfig({ DIGEST_BASE_URL: "https://api.example.com/v1" }));
  assert.throws(() => readRoomDigestConfig({ DIGEST_API_KEY: "k", DIGEST_BASE_URL: "http://remote.invalid/v1" }));
  assert.throws(() => readRoomDigestConfig({ DIGEST_API_KEY: "k", DIGEST_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions" }));
  assert.throws(() => readRoomDigestConfig({ DIGEST_HOUR: "25" }));
  assert.throws(() => readRoomDigestConfig({ DIGEST_DOMAINS: "美术设计" }));
});

test("sanitizeDigestSvg strips unsafe SVG constructs and normalizes clean SVGs", () => {
  const clean = sanitizeDigestSvg(
    "```svg\n<svg viewBox=\"0 0 680 260\"><text font-family=\"Arial\" x=\"20\" y=\"30\">中文标签</text></svg>\n```",
    "测试词",
  );
  assert.equal(clean.usedFallback, false);
  assert.ok(clean.svg.includes('xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(clean.svg.includes('width="680" height="260"'));
  assert.ok(clean.svg.includes('font-family="Noto Sans SC, sans-serif"'));

  const withXmlns = sanitizeDigestSvg(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 260"><rect width="10" height="10"/></svg>',
    "测试词",
  );
  assert.equal(withXmlns.usedFallback, false);
  assert.ok(withXmlns.svg.includes("<rect"));

  for (const unsafe of [
    '<svg viewBox="0 0 680 260"><script>alert(1)</script></svg>',
    '<svg viewBox="0 0 680 260"><foreignObject><div>hi</div></foreignObject></svg>',
    '<svg viewBox="0 0 680 260"><image href="https://evil.test/x.png"/></svg>',
    '<svg viewBox="0 0 680 260" onload="fetch()"><rect/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://evil.test">x</a></svg>',
    "not an svg at all",
  ]) {
    const res = sanitizeDigestSvg(unsafe, "降级标题");
    assert.equal(res.usedFallback, true);
    assert.ok(res.svg.includes("降级标题"));
    assert.ok(res.svg.includes("<svg"));
  }
});

test("parseDailyDigestPayload rejects duplicate covered terms and privacy violations", () => {
  const ctx: DigestGenerationContext = {
    date: "2026-12-07",
    targetDomains: ["美术设计", "后端架构设计"],
    coveredTerms: ["核心术语甲"],
  };
  assert.throws(
    () => parseDailyDigestPayload(sampleModelJson("美术设计", "后端架构设计"), ctx),
    /duplicate covered term/,
  );

  const cleanCtx: DigestGenerationContext = {
    date: "2026-12-07",
    targetDomains: ["美术设计", "后端架构设计"],
    coveredTerms: [],
  };
  const parsed = parseDailyDigestPayload(sampleModelJson("美术设计", "后端架构设计"), cleanCtx);
  assert.equal(parsed.terms[0].keyMetrics.length, 3);
  assert.equal(parsed.terms[0].keyMetrics[0]!.value, "指标 1");
  const promptBuilt = buildDigestPrompts(cleanCtx);
  assert.ok(promptBuilt.systemPrompt.includes("禁止选择宽泛"));
  assert.throws(
    () => parseDailyDigestPayload(
      sampleModelJson("美术设计", "后端架构设计"),
      cleanCtx,
      text => !text.includes("核心术语甲"),
    ),
    /privacy\/safety/,
  );

  const guard = new PrivacyGuard({});
  const realPermitsText = (text: string) =>
    textVariants(text).every(v => guard.sanitizeForModel(v) === v && guard.redactOutbound(v) === v);

  const polygonPayload = JSON.parse(sampleModelJson("美术设计", "后端架构设计")) as Record<string, unknown>;
  const polygonTerms = polygonPayload.terms as Array<Record<string, unknown>>;
  polygonTerms[0]!.svgDiagram = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 260"><polygon points="155,107 155,157 197,132" fill="#FFFFFF"/><path d="M 10 20 L 120 80 L 160 120 L 200 140 L 240 160 L 280 180"/></svg>';
  const passedPolygon = parseDailyDigestPayload(JSON.stringify(polygonPayload), cleanCtx, realPermitsText);
  assert.ok(passedPolygon.terms[0].svgDiagram.includes('points="155,107 155,157 197,132"'));

  for (const leakySvg of [
    '<svg viewBox="0 0 680 260"><text x="20" y="30">13812345678</text></svg>',
    '<svg viewBox="0 0 680 260"><polygon points="13812345678,10 20,30"/></svg>',
  ]) {
    const badSvgPayload = JSON.parse(sampleModelJson("美术设计", "后端架构设计")) as Record<string, unknown>;
    (badSvgPayload.terms as Array<Record<string, unknown>>)[0]!.svgDiagram = leakySvg;
    assert.throws(
      () => parseDailyDigestPayload(JSON.stringify(badSvgPayload), cleanCtx, realPermitsText),
      /privacy\/safety/,
    );
  }
});

test("createDailyDigestGenerator retries 429/503 up to 2 times, sets token budgets, falls back to PA_MODEL, and hides secrets", async () => {
  const secretKey = "AIzaTestSecretKeyShouldNeverLeak999";
  const fallbackKey = "sk-FallbackSecretKeyShouldNeverLeak888";
  const calls: Array<{ url: string; model: string; maxTokens?: number; reasoningEffort?: unknown }> = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      model: string;
      max_tokens?: number;
      reasoning_effort?: unknown;
    };
    calls.push({ url, model: body.model, maxTokens: body.max_tokens, reasoningEffort: body.reasoning_effort });
    if (calls.length === 1) {
      return new Response("rate limit", { status: 429 });
    }
    if (calls.length === 2) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: sampleModelJson("美术设计", "电影编导", "重试成功") } }],
      }), { status: 200 });
    }
    return new Response("upstream error", { status: 500 });
  }) as typeof fetch;

  const config = readRoomDigestConfig({
    DIGEST_API_KEY: secretKey,
    DIGEST_THINKING: "high",
  });
  const generator = createDailyDigestGenerator({
    config,
    fallbackModel: { baseUrl: "https://fallback.invalid/v1", modelId: "primary-model", apiKey: fallbackKey },
    fetchImpl: mockFetch,
    retryDelayMs: 5,
  });

  const ctx: DigestGenerationContext = {
    date: "2026-12-07",
    targetDomains: ["美术设计", "电影编导"],
    coveredTerms: [],
  };
  const retried = await generator(ctx, new AbortController().signal);
  assert.equal(retried.providerUsed, "dedicated");
  assert.equal(retried.modelId, DEFAULT_DIGEST_MODEL_ID);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.maxTokens, 16384);
  assert.equal(calls[0]!.reasoningEffort, "high");

  // Now dedicated consistently fails -> 2 dedicated attempts then automatic fallback to primary model
  calls.length = 0;
  let fallbackThinking: unknown;
  const fallbackFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      model: string;
      max_tokens?: number;
      thinking?: unknown;
    };
    calls.push({ url, model: body.model, maxTokens: body.max_tokens });
    if (url.startsWith(DEFAULT_AI_STUDIO_BASE_URL)) {
      return new Response("unavailable", { status: 503 });
    }
    fallbackThinking = body.thinking;
    return new Response(JSON.stringify({
      choices: [{ message: { content: sampleModelJson("美术设计", "电影编导", "主模型兜底") } }],
    }), { status: 200 });
  }) as typeof fetch;

  const generator2 = createDailyDigestGenerator({
    config,
    fallbackModel: { baseUrl: "https://fallback.example.org/v1", modelId: "deepseek-flash", apiKey: fallbackKey },
    fetchImpl: fallbackFetch,
    retryDelayMs: 1,
  });
  const fellBack = await generator2(ctx, new AbortController().signal);
  assert.equal(fellBack.providerUsed, "fallback");
  assert.equal(fellBack.modelId, "deepseek-flash");
  assert.equal(calls.length, 3); // 2 dedicated attempts + 1 fallback
  assert.equal(calls[2]!.maxTokens, 8192);
  assert.deepEqual(fallbackThinking, { type: "disabled" });

  // Both failing must throw combined diagnostic without leaking keys
  const failFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith(DEFAULT_AI_STUDIO_BASE_URL)) {
      return new Response("bad", { status: 503 });
    }
    return new Response(JSON.stringify({
      choices: [{ finish_reason: "length", message: { content: "" } }],
    }), { status: 200 });
  }) as typeof fetch;
  const failingGen = createDailyDigestGenerator({
    config,
    fallbackModel: { baseUrl: "https://fallback.example.org/v1", modelId: "primary-model", apiKey: fallbackKey },
    fetchImpl: failFetch,
    retryDelayMs: 1,
  });
  await assert.rejects(
    () => failingGen(ctx, new AbortController().signal),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, "dedicated=http-503; fallback=empty-content(length)");
      assert.ok(!err.message.includes(secretKey));
      assert.ok(!err.message.includes(fallbackKey));
      return true;
    },
  );
});

test("DigestStore persists entries atomically and rotates least-recently-used domains", t => {
  const dir = mkdtempSync(join(tmpdir(), "digest-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new DigestStore(dir);
  const pair1 = store.pickNextDomains(DEFAULT_DIGEST_DOMAINS);
  assert.notEqual(pair1[0], pair1[1]);
  assert.deepEqual(pair1, ["美术设计", "电影编导"]);

  store.saveGenerated(
    {
      payload: samplePayload("2026-12-07", pair1[0], pair1[1]),
      providerUsed: "dedicated",
      modelId: "gemini-4-hydrogen",
      generatedAt: 1000,
    },
    [Buffer.from("png-1"), Buffer.from("png-2")],
  );
  const pair2 = store.pickNextDomains(DEFAULT_DIGEST_DOMAINS);
  assert.ok(!pair1.includes(pair2[0]) && !pair1.includes(pair2[1]));

  const loaded = new DigestStore(dir);
  const entry = loaded.getByDate("2026-12-07");
  assert.equal(entry?.status, "pending_send");
  const cards = loaded.readCards(entry!);
  assert.equal(cards?.[0].toString(), "png-1");
  assert.equal(cards?.[1].toString(), "png-2");

  loaded.markSent("2026-12-07", 2000);
  assert.equal(new DigestStore(dir).getByDate("2026-12-07")?.status, "sent");
  assert.equal(new DigestStore(dir).stats().totalSent, 1);
  assert.ok(new DigestStore(dir).coveredTerms().includes("核心术语甲"));
});

test("renderDailyDigestCards renders two 1560px wide PNG buffers with CJK typography and SVG diagrams", async () => {
  const payload = samplePayload();
  const cards = await renderDailyDigestCards(payload);
  assert.equal(cards.length, 2);
  for (const buf of cards) {
    assert.ok(buf.length > 10_000, `expected non-trivial PNG size, got ${buf.length}`);
    const dim = pngDimensions(buf);
    assert.equal(dim.width, 1560);
    assert.ok(dim.height > 800);
  }
  const formatted = formatDigestMessages(payload);
  assert.ok(formatted.openingText.includes("核心术语甲"));
  assert.ok(formatted.introNodeText.includes("一句话"));
  assert.ok(formatted.promptsNodeText.includes("Prompt"));
});

test("renderDailyDigestCardsInSubprocess isolates rendering into a child process and returns two 1560px PNGs", async () => {
  const payload = samplePayload();
  const cards = await renderDailyDigestCardsInSubprocess(payload);
  assert.equal(cards.length, 2);
  for (const buf of cards) {
    const dim = pngDimensions(buf);
    assert.equal(dim.width, 1560);
    assert.ok(dim.height > 800);
  }
});

test("RoomDigestScheduler enforces 08:00 Asia/Shanghai, offline pending queue, reconnect replay, and room memory", async t => {
  const dir = mkdtempSync(join(tmpdir(), "digest-sched-"));
  const memoryStore = new RoomMemoryStore(dir, { defaultTtlMs: 30 * 24 * 60 * 60 * 1000 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new DigestStore(dir);
  const config = readRoomDigestConfig({ DIGEST_ENABLED: "true", DIGEST_HOUR: "8", DIGEST_MINUTE: "0" });

  // 2026-12-07 07:59:00+08:00 -> before schedule
  let fakeNow = Date.parse("2026-12-07T07:59:00+08:00");
  assert.equal(zonedDateParts(fakeNow, "Asia/Shanghai").hour, 7);

  let peerOnline = false;
  let generateCalls = 0;
  const deliveries: Array<{ payload: DailyDigestPayload; cards: readonly [Buffer, Buffer] }> = [];

  const scheduler = new RoomDigestScheduler({
    config,
    fallbackModelId: "primary-model",
    store,
    memoryStore,
    now: () => fakeNow,
    canDeliver: () => peerOnline,
    generate: async ctx => {
      generateCalls += 1;
      return {
        payload: samplePayload(ctx.date, ctx.targetDomains[0], ctx.targetDomains[1]),
        providerUsed: "fallback",
        modelId: "primary-model",
      };
    },
    renderCards: async () => [Buffer.from("card-a"), Buffer.from("card-b")],
    deliver: async (payload, cards) => {
      deliveries.push({ payload, cards });
    },
  });

  await scheduler.tick();
  assert.equal(generateCalls, 0);
  assert.equal(deliveries.length, 0);

  // Advance to 08:00 while NapCat is offline -> generates & saves pending_send, does not deliver
  fakeNow = Date.parse("2026-12-07T08:00:00+08:00");
  await scheduler.tick();
  assert.equal(generateCalls, 1);
  assert.equal(deliveries.length, 0);
  assert.equal(store.getByDate("2026-12-07")?.status, "pending_send");

  // Reconnect triggers immediate replay without regenerating
  peerOnline = true;
  await scheduler.tick();
  assert.equal(generateCalls, 1);
  assert.equal(deliveries.length, 1);
  assert.equal(store.getByDate("2026-12-07")?.status, "sent");

  // Memory integration verified (RoomMemoryStore applies NFKC normalization)
  const roomMemories = memoryStore.list({ scope: "room", now: fakeNow });
  assert.equal(roomMemories.length, 1);
  assert.ok(roomMemories[0]!.content.includes("今日词卡(2026-12-07"));

  // Repeated ticks or /now without force do not double-send
  await scheduler.tick();
  assert.equal(deliveries.length, 1);
  const dupResult = await scheduler.triggerNow();
  assert.equal(dupResult.kind, "already_sent");

  // Force trigger regenerates and sends fresh issue
  const forceResult = await scheduler.triggerNow({ force: true });
  assert.equal(forceResult.kind, "sent");
  assert.equal(generateCalls, 2);
  assert.equal(deliveries.length, 2);
});

test("startRoomQq wires /room digest status & /room digest now with outside summary and 4-node forward bundle", async t => {
  const dir = mkdtempSync(join(tmpdir(), "digest-e2e-"));
  const personaA = join(dir, "a.md");
  const personaB = join(dir, "b.md");
  writeFileSync(personaA, "你是人物甲，表达简洁。");
  writeFileSync(personaB, "你是人物乙，表达简洁。");

  const sockets: WebSocket[] = [];
  let bridge: Awaited<ReturnType<typeof startRoomQq>> | undefined;
  t.after(async () => {
    for (const s of sockets) s.terminate();
    await bridge?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const room = checkRoomConfig({
    roomId: "digest-test-room",
    groupId: "900001",
    ownerId: "100001",
    ingressAccountKey: "account-a",
    deliveryMode: "text",
    characters: [
      { id: "character-a", accountKey: "account-a", selfId: "200001", name: "甲", voiceKey: "v-a" },
      { id: "character-b", accountKey: "account-b", selfId: "200002", name: "乙", voiceKey: "v-b" },
    ],
    limits: {
      contextTokens: 8192,
      outputTokens: 512,
      replyDeadlineMs: 10000,
      requestTimeoutMs: 5000,
    },
    participation: {
      enabled: false,
    },
  });

  const digestConfig = readRoomDigestConfig({
    DIGEST_ENABLED: "true",
    DIGEST_HOUR: "23",
    DIGEST_MINUTE: "59",
    DIGEST_TIMEZONE: "Asia/Shanghai",
  });

  bridge = await startRoomQq(
    {
      room,
      dataDir: join(dir, "data"),
      port: 0,
      apiTimeoutMs: 500,
      execution: "worker",
      workerQueue: { capacity: 16, memberLimit: null, memberWindowMs: 60_000, ttlMs: 300_000 },
      closePolicy: { observationCapacity: 32, perAccountCapacity: 16, drainMs: 200, releaseMs: 200, writeWaitMs: 50 },
      accounts: [
        { accountKey: "account-a", token: "token-aaaaaaaaaaaaaaaa", personaFile: personaA },
        { accountKey: "account-b", token: "token-bbbbbbbbbbbbbbbb", personaFile: personaB },
      ],
    },
    {
      persona: c => (c.id === "character-a" ? "你是人物甲。" : "你是人物乙。"),
      permitsText: () => true,
      permitsPrompt: () => true,
      now: () => Date.parse("2026-12-07T14:00:00+08:00"),
      lifecycleModel: {
        generate: async () => ({ kind: "skip" }),
      },
      digestConfig,
      digestFallbackModelId: "test-model",
      digestGenerator: async ctx => ({
        payload: samplePayload(ctx.date, ctx.targetDomains[0], ctx.targetDomains[1]),
        providerUsed: "fallback",
        modelId: "test-model",
      }),
      digestRenderer: async () => [Buffer.from("FAKEPNG1"), Buffer.from("FAKEPNG2")],
    },
  );

  const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
  const connect = (accountKey: string, selfId: string, token: string) =>
    new Promise<WebSocket>((resolveWs, rejectWs) => {
      const ws = new WebSocket(`${bridge!.url}/room/${accountKey}`, {
        headers: { Authorization: `Bearer ${token}`, "x-self-id": selfId, "x-client-role": "Universal" },
      });
      sockets.push(ws);
      ws.on("message", raw => {
        const msg = JSON.parse(String(raw)) as { action?: string; params?: Record<string, unknown>; echo?: string };
        if (msg.action && msg.echo) {
          actions.push({ action: msg.action, params: msg.params ?? {} });
          ws.send(JSON.stringify({ status: "ok", retcode: 0, data: 88001, echo: msg.echo }));
        }
      });
      ws.once("open", () => resolveWs(ws));
      ws.once("error", rejectWs);
    });

  const wsA = await connect("account-a", "200001", "token-aaaaaaaaaaaaaaaa");
  await connect("account-b", "200002", "token-bbbbbbbbbbbbbbbb");

  const waitFor = async (predicate: () => boolean, timeoutMs = 4000) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for expected action");
      await new Promise(r => setTimeout(r, 30));
    }
  };

  // Non-owner /room digest status is ignored
  wsA.send(JSON.stringify({
    post_type: "message",
    message_type: "group",
    self_id: 200001,
    group_id: 900001,
    user_id: 999999,
    message_id: 1001,
    raw_message: "/room digest status",
    message: [{ type: "text", data: { text: "/room digest status" } }],
  }));
  await new Promise(r => setTimeout(r, 100));
  assert.equal(actions.filter(a => a.action === "send_group_msg").length, 0);

  // Owner /room digest status
  wsA.send(JSON.stringify({
    post_type: "message",
    message_type: "group",
    self_id: 200001,
    group_id: 900001,
    user_id: 100001,
    message_id: 1002,
    raw_message: "/room digest status",
    message: [{ type: "text", data: { text: "/room digest status" } }],
  }));
  await waitFor(() => actions.some(a => a.action === "send_group_msg"));
  const statusMsg = String((actions.find(a => a.action === "send_group_msg")!.params.message as Array<{ data: { text: string } }>)[0]!.data.text);
  assert.ok(statusMsg.includes("每日词卡：已开启"));
  assert.ok(statusMsg.includes("23:59"));

  // Owner /room digest now -> opening summary outside + 4-node forward bundle
  wsA.send(JSON.stringify({
    post_type: "message",
    message_type: "group",
    self_id: 200001,
    group_id: 900001,
    user_id: 100001,
    message_id: 1003,
    raw_message: "/room digest now",
    message: [{ type: "text", data: { text: "/room digest now" } }],
  }));
  await waitFor(() => actions.some(a => a.action === "send_group_forward_msg"));

  const forwardIdx = actions.findIndex(a => a.action === "send_group_forward_msg");
  const openingIdx = actions.findIndex(a =>
    a.action === "send_group_msg"
    && String((a.params.message as Array<{ data: { text: string } }>)[0]?.data?.text ?? "").includes("今日技术词卡（2026-12-07）"),
  );
  assert.ok(openingIdx >= 0 && openingIdx < forwardIdx, "opening summary must be sent before forward bundle");

  const forwardMessages = actions[forwardIdx]!.params.messages as Array<{
    type: string;
    data: { uin: string; name: string; content: Array<{ type: string; data: Record<string, string> }> };
  }>;
  assert.equal(forwardMessages.length, 4);
  assert.equal(forwardMessages[0]!.data.content[0]!.type, "text");
  assert.equal(forwardMessages[1]!.data.content[0]!.type, "image");
  assert.equal(forwardMessages[1]!.data.content[0]!.data.file, `base64://${Buffer.from("FAKEPNG1").toString("base64")}`);
  assert.equal(forwardMessages[2]!.data.content[0]!.type, "image");
  assert.equal(forwardMessages[2]!.data.content[0]!.data.file, `base64://${Buffer.from("FAKEPNG2").toString("base64")}`);
  assert.equal(forwardMessages[3]!.data.content[0]!.type, "text");
});

test("DIGEST_AUTO_GENERATE=false skips scheduled generation while publishExternal stores offline and replays", async t => {
  const dir = mkdtempSync(join(tmpdir(), "digest-ext-"));
  const memoryStore = new RoomMemoryStore(dir, { defaultTtlMs: 30 * 24 * 60 * 60 * 1000 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new DigestStore(dir);
  const config = readRoomDigestConfig({
    DIGEST_ENABLED: "true",
    DIGEST_AUTO_GENERATE: "false",
    DIGEST_HOUR: "8",
    DIGEST_MINUTE: "0",
  });
  assert.equal(config.autoGenerate, false);

  const fakeNow = Date.parse("2026-12-08T08:00:00+08:00");
  let peerOnline = false;
  const deliveries: Array<{ payload: DailyDigestPayload; cards: readonly [Buffer, Buffer] }> = [];
  let generatorCalled = false;

  const scheduler = new RoomDigestScheduler({
    config,
    fallbackModelId: "primary-model",
    store,
    memoryStore,
    now: () => fakeNow,
    canDeliver: () => peerOnline,
    generate: async ctx => {
      generatorCalled = true;
      return {
        payload: samplePayload(ctx.date, ctx.targetDomains[0], ctx.targetDomains[1]),
        providerUsed: "fallback",
        modelId: "primary-model",
      };
    },
    renderCards: async () => [Buffer.from("c1"), Buffer.from("c2")],
    deliver: async (payload, cards) => {
      deliveries.push({ payload, cards });
    },
  });

  // tick() does not auto-generate when autoGenerate is false
  await scheduler.tick();
  assert.equal(generatorCalled, false);
  assert.equal(deliveries.length, 0);

  // publishExternal while NapCat offline persists pending_send without delivering
  const payload = samplePayload("2026-12-08", "美术设计", "电影编导");
  const pending = await scheduler.publishExternal(payload, [Buffer.from("pngA"), Buffer.from("pngB")], {
    modelId: "agy-hydrogen",
  });
  assert.equal(pending.kind, "generated_pending");
  assert.equal(store.getByDate("2026-12-08")?.status, "pending_send");
  assert.equal(store.getByDate("2026-12-08")?.modelId, "agy-hydrogen");

  // Reconnect replays the stored external digest automatically via tick()
  peerOnline = true;
  await scheduler.tick();
  assert.equal(deliveries.length, 1);
  assert.equal(store.getByDate("2026-12-08")?.status, "sent");
  assert.equal(memoryStore.list({ scope: "room", now: fakeNow }).length, 1);

  // Duplicate external publish without force is skipped cleanly
  const dup = await scheduler.publishExternal(payload, [Buffer.from("pngA"), Buffer.from("pngB")]);
  assert.equal(dup.kind, "already_sent");
});

test("POST /internal/digest/publish enforces Bearer token, PNG validation, and delivers to QQ", async t => {
  const dir = mkdtempSync(join(tmpdir(), "digest-http-"));
  const personaA = join(dir, "a.md");
  const personaB = join(dir, "b.md");
  writeFileSync(personaA, "你是人物甲。");
  writeFileSync(personaB, "你是人物乙。");

  const sockets: WebSocket[] = [];
  let bridge: Awaited<ReturnType<typeof startRoomQq>> | undefined;
  t.after(async () => {
    for (const s of sockets) s.terminate();
    await bridge?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const room = checkRoomConfig({
    roomId: "digest-http-room",
    groupId: "900002",
    ownerId: "100002",
    ingressAccountKey: "account-a",
    deliveryMode: "text",
    characters: [
      { id: "character-a", accountKey: "account-a", selfId: "200011", name: "甲", voiceKey: "v-a" },
      { id: "character-b", accountKey: "account-b", selfId: "200012", name: "乙", voiceKey: "v-b" },
    ],
  });

  const digestConfig = readRoomDigestConfig({
    DIGEST_ENABLED: "true",
    DIGEST_AUTO_GENERATE: "false",
    DIGEST_HOUR: "8",
    DIGEST_MINUTE: "15",
  });

  bridge = await startRoomQq(
    {
      room,
      dataDir: join(dir, "data"),
      port: 0,
      apiTimeoutMs: 500,
      execution: "worker",
      workerQueue: { capacity: 16, memberLimit: null, memberWindowMs: 60_000, ttlMs: 300_000 },
      closePolicy: { observationCapacity: 32, perAccountCapacity: 16, drainMs: 200, releaseMs: 200, writeWaitMs: 50 },
      accounts: [
        { accountKey: "account-a", token: "token-aaaaaaaaaaaaaaaa", personaFile: personaA },
        { accountKey: "account-b", token: "token-bbbbbbbbbbbbbbbb", personaFile: personaB },
      ],
    },
    {
      persona: () => "你是测试角色。",
      permitsText: () => true,
      permitsPrompt: () => true,
      lifecycleModel: { generate: async () => ({ kind: "skip" }) },
      digestConfig,
      digestFallbackModelId: "primary",
    },
  );

  const httpBase = bridge.url.replace(/^ws:/, "http:");
  const payload = samplePayload("2026-12-08", "平面设计", "后端架构设计");
  const validPng1 = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("card1body")]);
  const validPng2 = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("card2body")]);

  // 1. Missing/invalid Bearer token -> 401
  const unauthRes = await fetch(`${httpBase}/internal/digest/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer wrong-token" },
    body: JSON.stringify({ payload, cardsBase64: [validPng1.toString("base64"), validPng2.toString("base64")] }),
  });
  assert.equal(unauthRes.status, 401);

  // 2. Non-PNG image bytes -> 400
  const badPngRes = await fetch(`${httpBase}/internal/digest/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer token-aaaaaaaaaaaaaaaa" },
    body: JSON.stringify({
      payload,
      cardsBase64: [Buffer.from("not-a-png").toString("base64"), validPng2.toString("base64")],
    }),
  });
  assert.equal(badPngRes.status, 400);

  // Connect both WS peers
  const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
  const connect = (accountKey: string, selfId: string, token: string) =>
    new Promise<WebSocket>((resolveWs, rejectWs) => {
      const ws = new WebSocket(`${bridge!.url}/room/${accountKey}`, {
        headers: { Authorization: `Bearer ${token}`, "x-self-id": selfId, "x-client-role": "Universal" },
      });
      sockets.push(ws);
      ws.on("message", raw => {
        const msg = JSON.parse(String(raw)) as { action?: string; params?: Record<string, unknown>; echo?: string };
        if (msg.action && msg.echo) {
          actions.push({ action: msg.action, params: msg.params ?? {} });
          ws.send(JSON.stringify({ status: "ok", retcode: 0, data: 77001, echo: msg.echo }));
        }
      });
      ws.once("open", () => resolveWs(ws));
      ws.once("error", rejectWs);
    });

  await connect("account-a", "200011", "token-aaaaaaaaaaaaaaaa");
  await connect("account-b", "200012", "token-bbbbbbbbbbbbbbbb");
  await new Promise(r => setTimeout(r, 80));

  // 3. Valid Bearer + valid PNGs -> 200 and sends opening summary + 4-node forward bundle
  const okRes = await fetch(`${httpBase}/internal/digest/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer token-aaaaaaaaaaaaaaaa" },
    body: JSON.stringify({
      payload,
      cardsBase64: [validPng1.toString("base64"), validPng2.toString("base64")],
      modelId: "agy-hydrogen",
    }),
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json() as { ok: boolean; result: { kind: string; date: string } };
  assert.equal(okJson.ok, true);
  assert.equal(okJson.result.kind, "sent");
  assert.equal(okJson.result.date, "2026-12-08");

  const openIdx = actions.findIndex(a => a.action === "send_group_msg");
  const fwdIdx = actions.findIndex(a => a.action === "send_group_forward_msg");
  assert.ok(openIdx >= 0 && fwdIdx > openIdx);
  const fwdMsgs = actions[fwdIdx]!.params.messages as Array<{
    data: { content: Array<{ type: string; data: Record<string, string> }> };
  }>;
  assert.equal(fwdMsgs.length, 4);
  assert.equal(fwdMsgs[1]!.data.content[0]!.data.file, `base64://${validPng1.toString("base64")}`);
  assert.equal(fwdMsgs[2]!.data.content[0]!.data.file, `base64://${validPng2.toString("base64")}`);
});
