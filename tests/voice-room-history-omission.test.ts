import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRoomPromptFromPages,
  ROOM_HISTORY_OMISSION_RESERVE_TOKENS,
} from "../src/voice-room/context.js";
import { prepareNaturalRoomPrompt } from "../src/voice-room/prompt-render.js";
import type { RoomCharacter, RoomLimits, RoomMessage } from "../src/voice-room/types.js";

const CHARACTER: RoomCharacter = {
  id: "character-a",
  accountKey: "account-a",
  selfId: "10002",
  name: "朝雾凛",
  voiceKey: "voice-a",
};

const NOW = Date.parse("2026-12-17T04:00:00Z");

function limits(overrides: Partial<RoomLimits> = {}): RoomLimits {
  return {
    maxTextChars: 1200,
    maxHistory: 25,
    historyPageRows: 20,
    contextTokens: 65_536,
    outputTokens: 4096,
    turnsPerMinute: 6,
    modelAttemptsPerHour: 120,
    ttsAttemptsPerHour: 120,
    requestTimeoutMs: 45_000,
    replyDeadlineMs: 90_000,
    ambientMessages: 3,
    ambientPeople: 2,
    ambientQuietMs: 120_000,
    ambientCooldownMs: 180_000,
    ...overrides,
  };
}

function makeMsg(id: number, minsAgo: number, text: string): RoomMessage {
  return {
    id,
    speakerType: "user",
    speakerId: "20001",
    accountKey: "account-a",
    targetId: null,
    platformId: `omission-${id}`,
    text,
    createdAt: NOW - minsAgo * 60_000,
    medium: "text",
  };
}

function render(prompt: Parameters<typeof prepareNaturalRoomPrompt>[0]): string {
  return prepareNaturalRoomPrompt(prompt, {
    deep: false,
    maxSegments: 2,
    maxChars: 400,
    hasSearchTools: false,
    hasFetchTool: false,
  }).userMessage;
}

test("a window that holds everything carries no omission note", () => {
  const rows = [makeMsg(1, 10, "刚才那个 PR 我修好了"), makeMsg(2, 5, "我看一眼 CI"), makeMsg(3, 0, "@小露 帮我看看合并吗")];
  const prompt = buildRoomPromptFromPages(CHARACTER, "性格随和。", rows[2]!, () => rows, limits(), { now: NOW });
  const payload = JSON.parse(prompt.messages[0].content) as Record<string, unknown>;
  assert.equal(payload.omittedHistory, undefined, "nothing was left out");
  assert.ok(!render(prompt).includes("未带入"));
});

test("rows the row cap leaves out are counted and shown to the model", () => {
  // 40 rows with maxHistory 5: the newest 5 stay, the rest are loaded but not selected.
  const rows = Array.from({ length: 40 }, (_, index) => makeMsg(index + 1, 40 - index, `第 ${index + 1} 条消息`));
  const target = rows.at(-1)!;
  const prompt = buildRoomPromptFromPages(CHARACTER, "性格随和。", target, (limit, beforeId) => {
    const page = beforeId === undefined ? rows : rows.filter(row => row.id < beforeId);
    return page.slice(-limit);
  }, limits({ maxHistory: 5, historyPageRows: 20 }), { now: NOW });

  const payload = JSON.parse(prompt.messages[0].content) as Record<string, unknown>;
  const omitted = payload.omittedHistory;
  assert.equal(typeof omitted, "number", "the selector reports what it left out");
  assert.ok((omitted as number) > 0);
  assert.equal((payload.visibleHistory as unknown[]).length, 5, "the row cap still holds");

  const userMessage = render(prompt);
  assert.ok(userMessage.includes(`[更早的 ${omitted} 条因长度或时间隔断未带入]`),
    "the model is told the window is not the whole chat");
  assert.ok(userMessage.includes("第 40 条消息"), "the newest rows are still there");
});

test("a row cap that hides nothing still reserves room for the note", () => {
  // The reserve is unconditional so the budget outcome never depends on the final count.
  const rows = [makeMsg(1, 3, "在吗"), makeMsg(2, 0, "@小露 看下这个")];
  const prompt = buildRoomPromptFromPages(CHARACTER, "性格随和。", rows[1]!, () => rows, limits(), { now: NOW });
  assert.equal(ROOM_HISTORY_OMISSION_RESERVE_TOKENS > 0, true);
  const payload = JSON.parse(prompt.messages[0].content) as Record<string, unknown>;
  assert.equal(payload.omittedHistory, undefined);
});

test("the omission note survives the wire boundary as a plain number", () => {
  const rows = Array.from({ length: 12 }, (_, index) => makeMsg(index + 1, 12 - index, `消息 ${index + 1}`));
  const prompt = buildRoomPromptFromPages(CHARACTER, "性格随和。", rows.at(-1)!, (limit, beforeId) => {
    const page = beforeId === undefined ? rows : rows.filter(row => row.id < beforeId);
    return page.slice(-limit);
  }, limits({ maxHistory: 3, historyPageRows: 20 }), { now: NOW });

  const payload = JSON.parse(prompt.messages[0].content) as Record<string, unknown>;
  assert.ok(Number.isSafeInteger(payload.omittedHistory), "a count, never a string or a float");
  assert.ok(!prompt.messages[0].content.includes("未带入"), "the marker text belongs to the renderer, not the audit payload");
});
