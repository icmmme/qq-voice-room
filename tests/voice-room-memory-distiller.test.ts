import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkRoomConfig } from "../src/voice-room/config.js";
import { RoomMemoryStore, selectRelevantMemories } from "../src/voice-room/memory.js";
import {
  buildMemoryDistillPrompt,
  MEMORY_DISTILL_CURSOR_FILE,
  parseDistilledMemoryOps,
  parseDistilledMemories,
  RoomMemoryDistiller,
  type MemoryDistillResult,
} from "../src/voice-room/memory-distiller.js";
import { VoiceRoom } from "../src/voice-room/runtime.js";
import { RoomStore, type RoomQueuePolicy } from "../src/voice-room/store.js";
import type { RoomConfig, RoomInput, RoomMessage } from "../src/voice-room/types.js";

const QUEUE: RoomQueuePolicy = { capacity: 20, memberLimit: 20, memberWindowMs: 1000, ttlMs: 10000 };

/** The `[#123]` row ids the distill prompt showed, so a fake reply can cite real rows. */
function citedRowIds(userMessage: string): number[] {
  return [...userMessage.matchAll(/\[#(\d+)\]/g)].map(match => Number(match[1]));
}

function makeRoomConfig(): RoomConfig {
  return {
    roomId: "distill-test-room",
    groupId: "10000",
    ownerId: "10001",
    ingressAccountKey: "account-a",
    deliveryMode: "text",
    characters: [
      { id: "luna", accountKey: "account-a", selfId: "10002", name: "小露", voiceKey: "v-a" },
      { id: "momo", accountKey: "account-b", selfId: "10003", name: "小墨", voiceKey: "v-b" },
    ],
  };
}

function makeRoomInput(messageId: string, text: string, mentions: readonly string[] = [], senderId = "20001"): RoomInput {
  return {
    accountKey: "account-a",
    selfId: "10002",
    groupId: "10000",
    senderId,
    messageId,
    text,
    mentions: [...mentions],
  };
}

test("buildMemoryDistillPrompt and parseDistilledMemories anonymize speakers and reject unsafe entries", () => {
  const senderA = "member-aaaaaaaaaaaaaaaa";
  const senderB = "member-bbbbbbbbbbbbbbbb";
  const baseTs = Date.parse("2026-12-06T10:00:00Z");
  const rows: RoomMessage[] = [
    { id: 1, speakerType: "user", speakerId: senderA, accountKey: "account-a", targetId: null, platformId: "p1", text: "/room status", createdAt: baseTs, medium: "text" },
    { id: 2, speakerType: "user", speakerId: senderA, accountKey: "account-a", targetId: null, platformId: "p2", text: "[redacted:retention]", createdAt: baseTs + 1000, medium: "text" },
    { id: 3, speakerType: "user", speakerId: senderA, accountKey: "account-a", targetId: null, platformId: "p3", text: "我主力用 Rust 和 Tokio 写网关", createdAt: baseTs + 2000, medium: "text" },
    { id: 4, speakerType: "bot", speakerId: "luna", accountKey: "account-a", targetId: 3, platformId: "p4", text: "收到，每周五晚九点记得代码走查", createdAt: baseTs + 3000, medium: "text" },
    { id: 5, speakerType: "user", speakerId: senderB, accountKey: "account-a", targetId: null, platformId: "p5", text: "我的密钥是 INTERNAL_FORBIDDEN_MARKER", createdAt: baseTs + 4000, medium: "text" },
  ];

  const built = buildMemoryDistillPrompt(rows, text => !text.includes("INTERNAL_FORBIDDEN_MARKER"));
  assert.equal(built.eligibleCount, 2);
  assert.equal(built.slotToSenderKey.get("M1"), senderA);
  assert.equal(built.slotToSenderKey.get("M2"), undefined);
  assert.ok(built.userMessage.includes("[#3] M1：我主力用 Rust 和 Tokio 写网关"));
  assert.ok(built.userMessage.includes("[#4] Bot(luna)：收到,每周五晚九点记得代码走查"));
  // Only the rows actually shown may be cited: the skipped rows never reach the prompt.
  assert.deepEqual([...built.batchRowIds], [3, 4]);
  assert.equal(built.userMessage.includes(senderA), false, "prompt must not leak member HMAC hash");
  assert.equal(built.userMessage.includes("/room"), false);
  assert.equal(built.userMessage.includes("INTERNAL_FORBIDDEN_MARKER"), false);

  const rawJson = `\`\`\`json
  {
    "memories": [
      { "scope": "room", "content": "群里每周五晚九点准时组织代码走查", "tags": ["代码走查", "例行"] },
      { "scope": "member", "speaker": "M1", "category": "level:rust", "content": "主力技术栈为 Rust 与 Tokio", "tags": ["Rust"], "sources": [3] },
      { "scope": "member", "speaker": "M1", "content": "没有类别的条目应被丢弃", "sources": [3] },
      { "scope": "member", "speaker": "M1", "category": "gossip", "content": "不属于任何固定类别的条目应被丢弃", "sources": [3] },
      { "scope": "member", "speaker": "M99", "content": "未知槽位应被丢弃的记忆条目" },
      { "scope": "room", "content": "太短" },
      { "scope": "room", "content": "包含 INTERNAL_FORBIDDEN_MARKER 的不合规条目" },
      { "scope": "other", "content": "不支持的 scope 类型应被丢弃" }
    ]
  }
  \`\`\``;
  const parsed = parseDistilledMemories(
    rawJson,
    built.slotToSenderKey,
    text => !text.includes("INTERNAL_FORBIDDEN_MARKER"),
  );
  // Background distiller isolates to `member` profiles and drops `room` candidates.
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0], {
    scope: "member",
    senderKey: senderA,
    content: "主力技术栈为 Rust 与 Tokio",
    tags: ["Rust"],
    category: "level:rust",
  });

  // The distiller checks citations against the batch it actually showed.
  const cited = parseDistilledMemoryOps(rawJson, built.slotToSenderKey, new Set(), undefined, 4, built.batchRowIds);
  assert.deepEqual(cited.memories.map(entry => entry.sources), [[3]]);
  const fact = { scope: "member", speaker: "M1", category: "level:rust", content: "主力技术栈为 Rust 与 Tokio" };
  for (const bad of [{ sources: [5] }, {}, { sources: ["3"] }, { sources: [] }]) {
    assert.equal(
      parseDistilledMemoryOps(JSON.stringify({ memories: [{ ...fact, ...bad }] }), built.slotToSenderKey, new Set(), undefined, 4, built.batchRowIds).memories.length,
      0,
      "a row outside this batch, a missing citation, and a non-numeric citation are all dropped",
    );
  }
  // A row a forgotten fact already used must not produce a new fact.
  const blocked = parseDistilledMemoryOps(rawJson, built.slotToSenderKey, new Set(), undefined, 4, built.batchRowIds, new Set([3]));
  assert.equal(blocked.memories.length, 0);

  // Unpinned room entries must never enter distiller allowedUpdateIds.
  const withExisting = buildMemoryDistillPrompt(rows, undefined, [
    {
      id: "mem-room1234",
      scope: "room",
      content: "手动群规一条",
      tags: [],
      pinned: false,
      createdAt: baseTs,
      updatedAt: baseTs,
      expiresAt: null,
      deletedAt: null,
    },
    {
      id: "mem-mem12345",
      scope: "member",
      senderKey: senderA,
      content: "旧画像一条",
      tags: [],
      pinned: false,
      createdAt: baseTs,
      updatedAt: baseTs,
      expiresAt: null,
      deletedAt: null,
    },
  ]);
  assert.equal(withExisting.allowedUpdateIds.has("mem-room1234"), false);
  assert.equal(withExisting.allowedUpdateIds.has("mem-mem12345"), true);

  // Malformed JSON fails closed cleanly
  assert.deepEqual(parseDistilledMemories("not-json", built.slotToSenderKey), []);
});

test("RoomMemoryDistiller extracts L3/L4 entries, persists cursor, preserves pinned facts, and retries after generator failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qq-distill-e2e-"));
  const cfg = checkRoomConfig(makeRoomConfig());
  const store = new RoomStore(join(dir, "room.sqlite"), cfg);
  try {
    let now = Date.parse("2026-12-06T12:00:00Z");
    const memoryStore = new RoomMemoryStore(dir, {
      now: () => now,
      permitsText: text => !text.includes("SECRET_DO_NOT_SAVE"),
    });

    // Seed one manual pinned owner fact
    const manual = memoryStore.remember({ scope: "room", content: "群主手动置顶的群规不能覆盖", pinned: true, now });
    assert.equal(manual.ok, true);

    const actorA = store.actor("20001");
    const baseTs = now - 60_000;
    store.appendUser(makeRoomInput("d1", "/room status", [], "10001"), baseTs);
    store.appendUser(makeRoomInput("d2", "我平时后端只用 Go 和 PostgreSQL", [], "20001"), baseTs + 1000);
    store.appendUser(makeRoomInput("d3", "我们群下个月统一迁移到 Node 24", [], "20002"), baseTs + 2000);
    store.appendUser(makeRoomInput("d4", "这句包含 SECRET_DO_NOT_SAVE 不准入记忆", [], "20001"), baseTs + 3000);

    let shouldFail = true;
    let genCalls = 0;
    const distiller = new RoomMemoryDistiller({
      dataDir: dir,
      store,
      memoryStore,
      permitsText: text => !text.includes("SECRET_DO_NOT_SAVE"),
      now: () => now,
      minMessages: 4,
      cooldownMs: 60_000,
      generate: async (_sys, userMsg) => {
        genCalls++;
        if (shouldFail) throw new Error("transient-llm-error");
        const m = /\[#(\d+)\] (M\d+)：我平时后端只用 Go/.exec(userMsg);
        const speakerSlot = m?.[2] ?? "M1";
        const sources = m ? [Number(m[1])] : citedRowIds(userMsg);
        return JSON.stringify({
          memories: [
            { scope: "room", content: "群里计划下个月统一迁移到 Node 24", tags: ["Node24"] },
            { scope: "member", speaker: speakerSlot, category: "level:go", content: "后端主力语言是 Go 和 PostgreSQL", tags: ["Go", "PostgreSQL"], sources },
          ],
        });
      },
    });

    // 1. Failed LLM call does NOT advance cursor
    const failedResult = await distiller.distillNow({ force: true });
    assert.equal(failedResult, null);
    assert.equal(genCalls, 1);
    assert.equal(existsSync(join(dir, MEMORY_DISTILL_CURSOR_FILE)), false);

    // 2. Retry succeeds and persists cursor + member profile while dropping auto-generated room entries
    shouldFail = false;
    now += 5000;
    const okResult = await distiller.distillNow({ force: true });
    assert.ok(okResult);
    assert.equal(okResult.scanned, 4);
    assert.equal(okResult.savedRoom, 0);
    assert.equal(okResult.savedMember, 1);
    assert.equal(okResult.skipped, 0);
    assert.equal(existsSync(join(dir, MEMORY_DISTILL_CURSOR_FILE)), true);
    const savedCursor = JSON.parse(readFileSync(join(dir, MEMORY_DISTILL_CURSOR_FILE), "utf8")) as { lastMessageId: number };
    assert.equal(savedCursor.lastMessageId, okResult.lastMessageId);

    // Pinned owner fact + distilled member profile coexist; LLM-emitted room entry is dropped
    const all = memoryStore.list({ now });
    assert.equal(all.length, 2);
    assert.equal(all.some(e => e.pinned && e.content.includes("群主手动置顶")), true);
    assert.deepEqual(all.find(e => e.scope === "member")?.sources, [2], "the profile records the rows it came from");

    // Select memories for user 20001 includes manual room fact and 20001's member profile, never dropped Node 24 noise
    const selectedForA = selectRelevantMemories({
      entries: all,
      queryText: "群主手动置顶 后端 数据库选型",
      senderKey: actorA,
      now,
    });
    assert.equal(selectedForA.some(e => e.content.includes("Node 24")), false);
    assert.ok(selectedForA.some(e => e.scope === "room" && e.content.includes("群主手动置顶")));
    assert.ok(selectedForA.some(e => e.scope === "member" && e.senderKey === actorA && e.content.includes("Go")));

    // Select memories for user 20002 must isolate 20001's member profile
    const actorB = store.actor("20002");
    const selectedForB = selectRelevantMemories({
      entries: all,
      queryText: "后端 Go 数据库选型",
      senderKey: actorB,
      now,
    });
    assert.equal(selectedForB.some(e => e.senderKey === actorA), false);

    // 3. Subsequent distillNow without new messages returns null without calling LLM
    assert.equal(await distiller.distillNow({ force: true }), null);
    assert.equal(genCalls, 2);

    // 4. Forgetting the profile keeps its rows blocked: the same conversation cannot
    //    bring the fact back, and the forgotten row is never offered as an update target.
    const profile = memoryStore.list({ now }).find(e => e.scope === "member");
    assert.ok(profile);
    assert.equal(memoryStore.forget(profile.id, { now }).removed.length, 1);

    store.appendUser(makeRoomInput("d5", "我平时后端只用 Go 和 PostgreSQL", [], "20001"), baseTs + 5000);
    let replayPrompt = "";
    const replay = new RoomMemoryDistiller({
      dataDir: join(dir, "replay"),
      store,
      memoryStore,
      permitsText: text => !text.includes("SECRET_DO_NOT_SAVE"),
      now: () => now,
      minMessages: 1,
      cooldownMs: 0,
      generate: async (_sys, userMsg) => {
        replayPrompt = userMsg;
        return JSON.stringify({
          memories: [
            { scope: "member", speaker: "M1", category: "level:go", content: "后端主力语言是 Go 和 PostgreSQL", sources: citedRowIds(userMsg) },
          ],
        });
      },
    });
    const replayed = await replay.distillNow({ force: true });
    assert.ok(replayed);
    assert.equal(replayed.savedMember, 0, "the forgotten fact is not distilled again from the same rows");
    assert.equal(replayed.skipped, 0, "it is dropped as blocked, not written and skipped");
    assert.equal(replayPrompt.includes(profile.id), false, "a forgotten row is never offered for update");
    assert.equal(memoryStore.list({ now }).some(e => e.content.includes("Go")), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VoiceRoom lifecycle idle activity triggers distillation and stops cleanly on close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qq-distill-runtime-"));
  mkdirSync(dir, { recursive: true });

  const cfg = checkRoomConfig(makeRoomConfig());
  const memoryStore = new RoomMemoryStore(dir);
  const capturedSystems: string[] = [];
  const distilledEvents: MemoryDistillResult[] = [];
  let seq = 0;

  const room = new VoiceRoom(join(dir, "room.sqlite"), cfg, {
    persona: c => `# ${c.name}\n测试公开人设`,
    synthesize: async () => new Uint8Array([1, 2, 3]),
    permitsText: () => true,
    permitsPrompt: () => true,
  }, { execution: "lifecycle", memoryStore });

  try {
    const distiller = new RoomMemoryDistiller({
      dataDir: dir,
      store: room.store,
      memoryStore,
      minMessages: 3,
      idleMs: 25,
      cooldownMs: 0,
      generate: async (_sys, userMsg) => {
        const m = /(M\d+)：我平时主要写 TypeScript/.exec(userMsg);
        return JSON.stringify({
          memories: [
            { scope: "member", speaker: "M1", category: "goal", content: "错误的跨成员引用", sources: citedRowIds(userMsg) },
            { scope: "member", speaker: m?.[1] ?? "M1", category: "level:typescript", content: "主力开发语言是 TypeScript", sources: citedRowIds(userMsg).slice(0, 1) },
          ],
        });
      },
      onDistilled: r => distilledEvents.push(r),
    });

    for (const c of cfg.characters) room.setOnline(c.accountKey, true);
    await room.startLifecycleProductionWorker({
      memoryStore,
      memoryDistiller: distiller,
      model: {
        generate: async prompt => {
          capturedSystems.push(prompt.systemPrompt);
          return { kind: "reply", segments: ["记住了"] };
        },
      },
      apiTimeoutMs: 100,
      closePolicy: { observationCapacity: 32, perAccountCapacity: 16, drainMs: 100, releaseMs: 100, writeWaitMs: 50 },
      dispatch: async req => {
        const id = String(880000 + ++seq);
        req.beforeSend();
        await req.observe({ kind: "ack", messageId: id });
        req.released();
        return id;
      },
      beginClose: () => {},
      sealObservations: async () => {},
    });

    assert.equal(room.receiveLifecycle(makeRoomInput("91001", "我平时主要写 TypeScript 和 Node", [], "20001"), QUEUE), "observed");
    assert.equal(room.receiveLifecycle(makeRoomInput("91002", "今天天气不错", [], "20002"), QUEUE), "observed");
    assert.equal(room.receiveLifecycle(makeRoomInput("91003", "晚上写完单测早点睡", [], "20001"), QUEUE), "observed");

    // Wait for idle timer (25ms) to run distillation
    const deadline = Date.now() + 2000;
    while (distilledEvents.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(distilledEvents.length, 1);
    assert.equal(distilledEvents[0]!.savedMember, 1);
    assert.equal(distilledEvents[0]!.skipped, 1);

    // Subsequent @ turn from 20001 injects 20001's distilled profile; 20002 does not receive it
    assert.equal(room.receiveLifecycle(makeRoomInput("91004", "@小露 我适合用什么写 TypeScript CLI？", ["10002"], "20001"), QUEUE), "scheduled");
    assert.equal(room.receiveLifecycle(makeRoomInput("91005", "@小露 我适合用什么写 TypeScript CLI？", ["10002"], "20002"), QUEUE), "scheduled");
    await room.whenIdle();

    assert.equal(capturedSystems.length, 2);
    assert.ok(capturedSystems[0]!.includes("主力开发语言是 TypeScript"));
    assert.equal(capturedSystems[1]!.includes("主力开发语言是 TypeScript"), false);
  } finally {
    await room.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the distiller stops at its daily call budget and gets a fresh one the next day", async t => {
  const dir = mkdtempSync(join(tmpdir(), "qq-distill-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = new RoomStore(join(dir, "room.sqlite"), checkRoomConfig(makeRoomConfig()), { lifecycle: "connection" });
  const memoryStore = new RoomMemoryStore(dir, { now: () => now });

  let now = Date.parse("2026-12-06T12:00:00Z");
  const baseTs = now - 60_000;
  store.appendUser(makeRoomInput("b1", "我平时后端只用 Go", [], "20001"), baseTs);
  store.appendUser(makeRoomInput("b2", "数据库用 PostgreSQL", [], "20001"), baseTs + 1000);

  let genCalls = 0;
  const distiller = new RoomMemoryDistiller({
    dataDir: dir,
    store,
    memoryStore,
    now: () => now,
    minMessages: 1,
    cooldownMs: 0,
    maxRunsPerDay: 2,
    generate: async () => {
      genCalls++;
      return JSON.stringify({ memories: [{ scope: "member", speaker: "M1", category: "preference", content: `第 ${genCalls} 次提炼的后端偏好`, tags: ["Go"], sources: [1] }] });
    },
  });

  const first = await distiller.distillNow({ force: true });
  assert.ok(first, "the first run of the day is allowed");
  // New rows so the next run has something to read; the budget, not the input, must stop it.
  store.appendUser(makeRoomInput("b3", "缓存用 Redis", [], "20001"), now + 1000);
  const second = await distiller.distillNow({ force: true });
  assert.ok(second, "the second run is still within budget");
  assert.equal(genCalls, 2);

  store.appendUser(makeRoomInput("b4", "队列用 Kafka", [], "20001"), now + 2000);
  const third = await distiller.distillNow({ force: true });
  assert.equal(third, null, "the daily budget refuses a third run");
  assert.equal(genCalls, 2, "no model call is spent past the budget");

  // The budget is counted per store day, so the next day starts fresh.
  now += 86_400_000;
  const nextDay = await distiller.distillNow({ force: true });
  assert.ok(nextDay, "a new day gets a fresh budget");
  assert.equal(genCalls, 3);
  // Close before the cleanup hook runs: Windows refuses to remove a directory holding an open SQLite handle.
  store.close();
});
