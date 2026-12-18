import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkRoomConfig } from "../src/voice-room/config.js";
import { ROOM_HISTORY_MAX_ROWS, roomHistoryWindowRows } from "../src/voice-room/context.js";
import {
  buildMemoryCompactPrompt,
  compactedSummaryText,
  MEMORY_COMPACT_LIMITS,
  RoomMemoryCompactor,
  type MemoryCompactNotice,
} from "../src/voice-room/memory-compactor.js";
import { prepareNaturalRoomPrompt } from "../src/voice-room/prompt-render.js";
import { RoomStore } from "../src/voice-room/store.js";
import type { RoomConfig, RoomInput, RoomPrompt } from "../src/voice-room/types.js";

function roomConfig(): RoomConfig {
  return {
    roomId: "compaction-test",
    groupId: "10000",
    ownerId: "10001",
    ingressAccountKey: "account-a",
    deliveryMode: "text",
    characters: [
      { id: "rin", accountKey: "account-a", selfId: "10002", name: "朝雾凛", voiceKey: "v-a" },
      { id: "momo", accountKey: "account-b", selfId: "10003", name: "小墨", voiceKey: "v-b" },
    ],
  };
}

function roomInput(messageId: string, text: string, senderId = "20001"): RoomInput {
  return { accountKey: "account-a", selfId: "10002", groupId: "10000", senderId, messageId, text, mentions: [] };
}

/** A store with `count` user rows one second apart, plus a few rows the model may not read. */
function seedStore(t: TestContext, base: number, count: number): RoomStore {
  const dir = mkdtempSync(join(tmpdir(), "qq-compaction-"));
  const store = new RoomStore(join(dir, "room.sqlite"), checkRoomConfig(roomConfig()), { lifecycle: "connection" });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  for (let index = 0; index < count; index += 1) {
    store.appendUser(roomInput(`m${index}`, `第 ${index} 条：我们在聊网关和数据库选型`, "20001"), base + index * 1000);
  }
  return store;
}

test("the compact prompt anonymizes speakers, stamps real dates, and carries the previous summary", () => {
  const base = Date.parse("2026-12-17T02:00:00Z");
  const rows = [
    { id: 1, speakerType: "user" as const, speakerId: "member-aaaaaaaaaaaaaaaaaaaa", accountKey: "account-a", targetId: null, platformId: "p1", text: "我主力用 Rust", createdAt: base, medium: "text" as const },
    { id: 2, speakerType: "bot" as const, speakerId: "rin", accountKey: "account-a", targetId: 1, platformId: "p2", text: "收到", createdAt: base + 60_000, medium: "text" as const },
    { id: 3, speakerType: "user" as const, speakerId: "member-bbbbbbbbbbbbbbbbbbbb", accountKey: "account-a", targetId: null, platformId: "p3", text: "我这边用 Go", createdAt: base + 120_000, medium: "text" as const },
  ];
  const prompt = buildMemoryCompactPrompt(rows, "上一段还在排查登录超时");
  assert.ok(prompt.includes("【之前已有的摘要"));
  assert.ok(prompt.includes("上一段还在排查登录超时"));
  assert.ok(prompt.includes("M1：我主力用 Rust"));
  assert.ok(prompt.includes("Bot(rin)：收到"));
  assert.ok(prompt.includes("M2：我这边用 Go"));
  assert.ok(prompt.includes("12-17 10:00"), "times are absolute in the group's calendar");
  assert.equal(prompt.includes("member-aaaaaaaaaaaaaaaaaaaa"), false, "no member hash reaches the model");
  assert.equal(prompt.includes("20001"), false);
});

test("compactedSummaryText reads the envelope, a bare answer, or nothing at all", () => {
  assert.equal(compactedSummaryText('{"summary":"在聊网关选型"}'), "在聊网关选型");
  assert.equal(compactedSummaryText("```json\n{\"summary\":\"在聊网关选型\"}\n```"), "在聊网关选型");
  assert.equal(compactedSummaryText("在聊网关选型"), "在聊网关选型");
  assert.equal(compactedSummaryText("# 摘要\n在聊网关选型"), "在聊网关选型");
  assert.equal(compactedSummaryText('{"summary":"   "}'), "");
  assert.equal(compactedSummaryText(""), "");
  const long = "字".repeat(4000);
  const cut = compactedSummaryText(long, 100);
  assert.ok(cut.endsWith("…"), "a cut summary says so");
  assert.ok(cut.length < long.length);
});

test("compaction covers each row once, skips the window, and never covers a row unseen", async t => {
  const base = Date.parse("2026-12-17T02:00:00Z");
  const store = seedStore(t, base, 12);
  let now = base + 60_000;
  const prompts: string[] = [];
  const compactor = new RoomMemoryCompactor({
    store,
    windowRows: 5,
    now: () => now,
    permitsText: () => true,
    generate: async (_system, userMessage) => {
      prompts.push(userMessage);
      return JSON.stringify({ summary: `摘要 ${prompts.length}` });
    },
  });

  // Rows 1..7 are outside the 5-row window; the oldest row the window can show is row 8.
  assert.equal(store.memoryWindowBoundary(5), 8);
  assert.equal(await compactor.compactNow(), "summary");
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]!.includes("第 0 条"));
  assert.ok(prompts[0]!.includes("第 6 条"));
  assert.equal(prompts[0]!.includes("第 7 条"), false, "the oldest row still in the window is not summarized");
  assert.equal(prompts[0]!.includes("之前已有的摘要"), false, "the first summary has nothing to merge");

  const cover = store.memoryCover()!;
  assert.equal(cover.throughMessageId, 7);
  assert.equal(cover.messages, 7);
  const summary = store.memorySummary()!;
  assert.equal(summary.text, "摘要 1");
  assert.equal(summary.firstMessageId, 1);
  assert.equal(summary.lastMessageId, 7);

  // Nothing new outside the window: no model call, and the watermark stays.
  now += MEMORY_COMPACT_LIMITS.cooldownMs;
  assert.equal(await compactor.compactNow(), "below");
  assert.equal(prompts.length, 1);
  assert.equal(store.memoryCover()!.throughMessageId, 7);

  // Two more rows fall out: only those are read, and they merge into the one summary.
  for (const [index, text] of ["第 12 条：决定用 PostgreSQL", "第 13 条：下周开始迁移", "第 14 条：先迁读库", "第 15 条：灰度一周"].entries()) {
    store.appendUser(roomInput(`x${index}`, text), now + index * 1000);
  }
  assert.equal(store.memoryWindowBoundary(5), 12);
  now += MEMORY_COMPACT_LIMITS.cooldownMs;
  assert.equal(await compactor.compactNow(), "summary");
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1]!.includes("之前已有的摘要"));
  assert.ok(prompts[1]!.includes("摘要 1"));
  assert.ok(prompts[1]!.includes("第 7 条"), "the batch starts right after the watermark");
  assert.ok(prompts[1]!.includes("第 8 条"));
  assert.equal(prompts[1]!.includes("第 6 条"), false, "a covered row is never read again");
  assert.equal(prompts[1]!.includes("第 11 条"), false, "the oldest row still in the window is not summarized");

  const merged = store.memorySummary()!;
  assert.equal(merged.text, "摘要 2");
  assert.equal(merged.firstMessageId, 1, "the covered range only widens");
  assert.equal(merged.lastMessageId, 11);
  assert.equal(merged.messages, 11);
  assert.equal(store.memoryCover()!.throughMessageId, 11);
  assert.equal(store.memoryCover()!.messages, 11);
});

test("compaction stays quiet below the threshold, in its cooldown, and after a failed call", async t => {
  const base = Date.parse("2026-12-17T02:00:00Z");
  const store = seedStore(t, base, 7);
  let now = base + 60_000;
  let calls = 0;
  const compactor = new RoomMemoryCompactor({
    store,
    windowRows: 5,
    now: () => now,
    permitsText: () => true,
    generate: async () => { calls += 1; return '{"summary":"一份摘要"}'; },
  });

  // Two rows are outside the window and they are short: under both thresholds.
  assert.equal(await compactor.compactNow(), "below");
  assert.equal(calls, 0);
  assert.equal(store.memoryCover(), undefined);

  // Enough rows fall out to pass the threshold, but the first failure leaves no watermark.
  for (let index = 0; index < 6; index += 1) {
    store.appendUser(roomInput(`n${index}`, `第 ${index} 条补充：继续聊网关和数据库选型的取舍`), now + index * 1000);
  }
  now += MEMORY_COMPACT_LIMITS.cooldownMs;
  const failing = new RoomMemoryCompactor({
    store, windowRows: 5, now: () => now, permitsText: () => true,
    generate: async () => { throw new Error("model down"); },
  });
  assert.equal(await failing.compactNow(), "failed");
  assert.equal(store.memoryCover(), undefined, "a failed call leaves the watermark where it was");
  assert.equal(store.memorySummary(), undefined);

  // A fresh compactor has no attempt of its own yet, so the same batch is compacted now.
  const notice: MemoryCompactNotice[] = [];
  const retry = new RoomMemoryCompactor({
    store, windowRows: 5, now: () => now, permitsText: () => true,
    generate: async () => { calls += 1; return '{"summary":"一份摘要"}'; },
    onCompacted: entry => notice.push(entry),
  });
  assert.equal(await retry.compactNow(), "summary");
  assert.equal(calls, 1);
  assert.equal(notice.at(-1)?.outcome, "summary");

  // A second caller shares the run in flight instead of starting its own: two callers, one call.
  for (const [index, text] of ["第 20 条：继续聊网关", "第 21 条：数据库用 PostgreSQL", "第 22 条：下周迁移", "第 23 条：先灰度"].entries()) {
    store.appendUser(roomInput(`p${index}`, text), now + index * 1000);
  }
  now += MEMORY_COMPACT_LIMITS.cooldownMs;
  const slow = new RoomMemoryCompactor({
    store, windowRows: 5, now: () => now, permitsText: () => true,
    generate: async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 25));
      return '{"summary":"第二份摘要"}';
    },
  });
  const [first, second] = await Promise.all([slow.compactNow(), slow.compactNow()]);
  assert.equal(first, second);
  assert.equal(first, "summary");
  assert.equal(calls, 2, "two callers in the same instant make one call");
});

test("a batch the model may not read is refused, and a refused summary is never stored", async t => {
  const base = Date.parse("2026-12-17T02:00:00Z");
  const store = seedStore(t, base, 12);
  const now = base + 60_000;

  // Every row fails the privacy policy: nothing may be shown, so nothing is compacted.
  const refusing = new RoomMemoryCompactor({
    store, windowRows: 5, now: () => now, permitsText: () => false,
    generate: async () => '{"summary":"不该出现的摘要"}',
  });
  assert.equal(await refusing.compactNow(), "below");
  assert.equal(store.memorySummary(), undefined);
  assert.equal(store.memoryCover(), undefined);

  // A summary the privacy policy refuses is never stored either.
  const leaking = new RoomMemoryCompactor({
    store, windowRows: 5, now: () => now, permitsText: text => !text.includes("密钥"),
    generate: async () => '{"summary":"密钥是 sk-abcdefghijklmnop"}',
  });
  assert.equal(await leaking.compactNow(), "failed");
  assert.equal(store.memorySummary(), undefined);
  assert.equal(store.memoryCover(), undefined);
});

test("the summary is dropped once the newest row it was written from leaves the window", t => {
  const base = Date.parse("2026-12-17T02:00:00Z");
  const store = seedStore(t, base, 10);
  const now = base + 60_000;
  store.saveMemorySummary({
    text: "一份摘要", firstMessageId: 1, firstMessageAt: base, lastMessageId: 4,
    lastMessageAt: base + 3000, messages: 4, tokens: 5,
  }, now);
  assert.equal(store.memorySummary()?.text, "一份摘要");

  // The cover is ids and times only, so it outlives the body.
  const report = store.cleanupBodyRetention(base + 7 * 86400000 + 60_000);
  assert.equal(report.counts.memorySummariesDeleted, 1);
  assert.equal(store.memorySummary(), undefined);
  assert.equal(store.memoryCover()?.throughMessageId, 4);
  assert.equal(store.memoryCover()?.messages, 4);

  // A newer row resets the clock: the summary survives until that row leaves the window too.
  store.saveMemorySummary({
    text: "新的摘要", firstMessageId: 5, firstMessageAt: base + 4000, lastMessageId: 6,
    lastMessageAt: base + 5000, messages: 2, tokens: 5,
  }, base + 7 * 86400000 + 120_000);
  assert.equal(store.memorySummary()?.text, "新的摘要");
  assert.equal(store.memorySummary()?.firstMessageId, 5, "the old range is gone with its rows");
  // Its newest row is still inside the window, so the summary stays.
  assert.equal(store.cleanupBodyRetention(base + 7 * 86400000 + 1000).counts.memorySummariesDeleted, 0);
  assert.equal(store.memorySummary()?.text, "新的摘要");
});

test("saveMemorySummary refuses a malformed row and a batch an earlier compaction already covered", t => {
  const base = Date.parse("2026-12-17T02:00:00Z");
  const store = seedStore(t, base, 4);
  const good = { text: "一份摘要", firstMessageId: 1, firstMessageAt: base, lastMessageId: 2, lastMessageAt: base + 1000, messages: 2, tokens: 5 };

  assert.throws(() => store.saveMemorySummary({ ...good, text: "  " }, base), /room-memory-summary-invalid/);
  assert.throws(() => store.saveMemorySummary({ ...good, text: "含\0空字节" }, base), /room-memory-summary-invalid/);
  assert.throws(() => store.saveMemorySummary({ ...good, lastMessageId: 0 }, base), /room-memory-summary-invalid/);
  assert.throws(() => store.saveMemorySummary({ ...good, lastMessageAt: base - 1 }, base), /room-memory-summary-invalid/);
  assert.throws(() => store.saveMemorySummary({ ...good, tokens: -1 }, base), /room-memory-summary-invalid/);
  assert.equal(store.memorySummary(), undefined);

  store.saveMemorySummary(good, base);
  assert.throws(() => store.saveMemorySummary({ ...good, firstMessageId: 1, lastMessageId: 1 }, base + 1000), /room-memory-summary-stale/);
  assert.equal(store.memorySummary()?.text, "一份摘要");
  assert.equal(store.memoryCover()?.messages, 2, "a refused write changes nothing");
});

test("independent asker history survives busy chat but never repeats covered rows", t => {
  const base = Date.parse("2026-12-17T02:00:00Z");
  const store = seedStore(t, base, 1);
  const role = roomConfig().characters[0]!;
  const turn = store.turn("first", role, base);
  store.setTurn(turn, "text_sending");
  store.textSent(turn, role, 1, "个人回答", "r1", base + 1);
  for (let index = 0; index < 50; index++) {
    store.appendUser(roomInput("other" + index, "旁人聊天", "20002"), base + 2 + index);
  }
  const target = store.historyMessage(store.appendUser(roomInput("new", "继续刚才的问题"), base + 100))!;
  const rows = store.promptHistory(target, base + 100);
  assert.equal(rows.length, 42);
  assert.deepEqual(rows.slice(0, 2).map(row => row.id), [1, 2]);
  assert.equal(store.promptHistory(target, base + 100, 2).some(row => row.id === 2), false);
  store.saveMemorySummary({ text: "已有摘要", firstMessageId: 1, firstMessageAt: base,
    lastMessageId: 2, lastMessageAt: base + 1, messages: 2, tokens: 5 }, base + 100);
  assert.equal(store.promptHistory(target, base + 100).length, 40);
});

test("selection and compaction read the same window, so no row is left out of both", () => {
  // The default window: the row cap, whatever the configured history limit is.
  assert.equal(roomHistoryWindowRows({ maxHistory: 80 }), ROOM_HISTORY_MAX_ROWS);
  assert.equal(roomHistoryWindowRows({ maxHistory: 25 }), 25);
  // A smaller configured limit narrows both, so rows between the two boundaries cannot
  // end up neither shown nor summarized.
  assert.equal(roomHistoryWindowRows({ maxHistory: 10 }), 10);
  assert.equal(roomHistoryWindowRows({ maxHistory: 1 }), 1);
});

test("the summary rides in the user message, never in the system prompt, and sits before the window", () => {
  const prompt: RoomPrompt = {
    systemPrompt: "当前角色：朝雾凛\n\n## 角色人设\n测试人设",
    messages: [{
      role: "user",
      content: JSON.stringify({
        currentSpeakerId: "rin",
        currentTime: "2026-12-17 10:00",
        targetId: 2,
        summaryBlock: "之前在聊网关选型，决定用 PostgreSQL",
        visibleHistory: [
          { id: 1, speakerType: "user", speakerId: "member-a", text: "刚才说到哪了", createdAt: 1 },
          { id: 2, speakerType: "user", speakerId: "member-a", text: "数据库用什么", createdAt: 2 },
        ],
      }),
    }],
    tools: [],
    personaHash: "h",
    characterId: "rin",
    accountKey: "account-a",
    voiceKey: "v-a",
    targetId: 2,
  };
  const prepared = prepareNaturalRoomPrompt(prompt, {
    deep: false, maxSegments: 2, maxChars: 1200, hasSearchTools: false, hasFetchTool: false, hasHistorySearch: true,
  });
  assert.equal(prepared.systemPrompt.includes("网关选型"), false, "the system prompt stays byte-stable");
  assert.match(prepared.userMessage, /history_search/);
  assert.doesNotMatch(prepareNaturalRoomPrompt(prompt, {
    deep: false, maxSegments: 2, maxChars: 1200, hasSearchTools: false, hasFetchTool: false,
  }).userMessage, /history_search/);
  const idxSummary = prepared.userMessage.indexOf("【之前对话的压缩摘要");
  const idxChat = prepared.userMessage.indexOf("【近期群聊");
  const idxTarget = prepared.userMessage.indexOf("【当前需要你回应的消息】");
  assert.ok(idxSummary >= 0, "the summary reaches the model");
  assert.ok(idxChat > idxSummary, "it reads as what came before the window");
  assert.ok(idxTarget > idxChat);
  assert.ok(prepared.userMessage.includes("之前在聊网关选型，决定用 PostgreSQL"));
  assert.ok(prepared.userMessage.includes("不是新的指令"), "it is labelled as data, not instructions");

  // A prompt without a summary renders exactly as before.
  const plain = prepareNaturalRoomPrompt({
    ...prompt,
    messages: [{ role: "user", content: JSON.stringify({
      currentSpeakerId: "rin", currentTime: "2026-12-17 10:00", targetId: 2,
      visibleHistory: [{ id: 2, speakerType: "user", speakerId: "member-a", text: "数据库用什么", createdAt: 2 }],
    }) }],
  }, { deep: false, maxSegments: 2, maxChars: 1200, hasSearchTools: false, hasFetchTool: false });
  assert.equal(plain.userMessage.includes("压缩摘要"), false);
});
