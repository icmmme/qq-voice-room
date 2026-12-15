import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkRoomConfig } from "../src/voice-room/config.js";
import {
  formatMemberProfileBlock,
  formatRoomMemoryBlock,
  RoomMemoryStore,
  selectPromptMemories,
} from "../src/voice-room/memory.js";
import { RoomMemoryDistiller } from "../src/voice-room/memory-distiller.js";
import { prepareNaturalRoomPrompt } from "../src/voice-room/prompt-render.js";
import { RoomStore } from "../src/voice-room/store.js";
import type { RoomConfig, RoomInput, RoomPrompt } from "../src/voice-room/types.js";

function makeRoomConfig(): RoomConfig {
  return {
    roomId: "prompt-assembly-test",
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

function makeRoomInput(
  messageId: string,
  text: string,
  mentions: readonly string[] = [],
  senderId = "20001",
): RoomInput {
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

test("selectPromptMemories preserves asker cold-start profile even when daily digests are newer", () => {
  const dir = mkdtempSync(join(tmpdir(), "qq-profile-recall-"));
  const baseNow = Date.parse("2026-12-15T04:00:00Z");
  const store = new RoomMemoryStore(dir, { now: () => baseNow });

  try {
    // Older member facts (zero lexical overlap with "看看skydive")
    store.remember({
      scope: "member",
      senderKey: "u-asker",
      content: "关注 AI agent 基础设施、OpenAI Codex 与 macOS 桌面工具",
      tags: ["AI agent", "macOS"],
      now: baseNow - 3 * 86_400_000,
    });
    store.remember({
      scope: "member",
      senderKey: "u-asker",
      content: "正在开发视觉小说与 Live2D/VRM 相关项目",
      tags: ["Live2D", "VRM"],
      now: baseNow - 2 * 86_400_000,
    });
    store.remember({
      scope: "member",
      senderKey: "u-other",
      content: "其他人记忆不应混入当前提问者画像",
      now: baseNow - 1000,
    });

    // Much newer daily digest cards and unrelated room memories
    for (let i = 1; i <= 5; i++) {
      store.remember({
        scope: "room",
        content: `今日词卡(2026-12-1${i}·词条${i}): Singleflight 请求合并与 180° 轴线规则`,
        tags: ["每日词卡", "Singleflight"],
        now: baseNow - (6 - i) * 3_600_000,
      });
    }
    store.remember({
      scope: "room",
      pinned: true,
      content: "群内固定置顶共识：结论基于代码和一手资料",
      now: baseNow - 10 * 86_400_000,
    });

    // Cold-start query: zero keyword overlap with member profile or daily digest
    const coldSelected = selectPromptMemories({
      entries: store.list({ now: baseNow }),
      queryText: "看看skydive",
      senderKey: "u-asker",
      now: baseNow,
    });
    assert.equal(coldSelected.memberProfile.length, 2);
    assert.ok(coldSelected.memberProfile.every(e => e.senderKey === "u-asker"));
    assert.equal(
      coldSelected.roomContext.some(e => e.content.startsWith("今日词卡")),
      false,
      "unrelated daily digests must not pollute cold-start turns",
    );
    assert.equal(
      coldSelected.roomContext.some(e => e.pinned && e.content.includes("群内固定置顶共识")),
      true,
    );

    // Query mentioning Singleflight brings in matching digest card without displacing member profile
    const warmSelected = selectPromptMemories({
      entries: store.list({ now: baseNow }),
      queryText: "刚才词卡里的 Singleflight 是啥",
      senderKey: "u-asker",
      now: baseNow,
    });
    assert.equal(warmSelected.memberProfile.length, 2);
    assert.ok(warmSelected.roomContext.some(e => e.content.includes("Singleflight")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareNaturalRoomPrompt places asker profile near current message, filters duplicate bot audio lines, and keeps systemPrompt cacheable", () => {
  const dir = mkdtempSync(join(tmpdir(), "qq-prompt-order-"));
  const now = Date.parse("2026-12-15T04:00:00Z");
  const store = new RoomMemoryStore(dir, { now: () => now });

  try {
    store.remember({
      scope: "room",
      pinned: true,
      content: "讨论仓库包括 Joye-Co/qqbot",
      now: now - 5000,
    });
    store.remember({
      scope: "member",
      senderKey: "u-asker",
      content: "正在基于 macOS 开发 AI agent 工具",
      now: now - 3000,
    });

    const selected = store.selectPromptMemories({
      queryText: "看看skydive",
      senderKey: "u-asker",
      now,
    });
    const roomBlock = formatRoomMemoryBlock(selected.roomContext);
    const profileBlock = formatMemberProfileBlock(selected.memberProfile);
    const memorySection = `\n\n## 长期记忆（跨天事实与偏好）\n${roomBlock}\n\n${profileBlock}`;

    const prompt: RoomPrompt = {
      systemPrompt: `当前角色：朝雾凛\n测试人设${memorySection}\n\n规则底线：注意边界。`,
      messages: [{
        role: "user",
        content: JSON.stringify({
          currentSpeakerId: "10002",
          currentTime: "2026-12-15 12:00",
          targetId: 3,
          visibleHistory: [
            { id: 1, speakerType: "bot", speakerId: "朝雾凛", medium: "text", ago: "3分钟前", text: "Live2D 本身没有官方 MCP。" },
            { id: 2, speakerType: "bot", speakerId: "朝雾凛", medium: "audio", ago: "3分钟前", text: "Live2D自体に公式のMCPはないよ。" },
            { id: 3, speakerType: "human", speakerId: "u-asker", ago: "刚刚", text: "@朝雾凛 看看skydive" },
          ],
        }),
      }],
      tools: Object.freeze([]) as readonly [],
      personaHash: "h",
      characterId: "rin",
      accountKey: "account-a",
      voiceKey: "v-a",
      targetId: 3,
    };

    const prepared = prepareNaturalRoomPrompt(prompt, {
      deep: false,
      maxSegments: 2,
      maxChars: 1200,
      hasSearchTools: true,
      hasFetchTool: true,
      hasHistorySearch: true,
    });

    // Dynamic profile/room facts stripped from systemPrompt
    assert.equal(prepared.systemPrompt.includes("macOS 开发"), false);
    assert.equal(prepared.systemPrompt.includes("Joye-Co/qqbot"), false);
    assert.ok(prepared.systemPrompt.includes("【消歧原则】"));
    assert.ok(prepared.systemPrompt.includes("主动搜索是第一直觉"));

    // Duplicate audio translation row filtered from 【近期群聊】 while keeping Chinese text row
    assert.ok(prepared.userMessage.includes("Live2D 本身没有官方 MCP。"));
    assert.equal(prepared.userMessage.includes("Live2D自体に公式のMCPはないよ。"), false);

    // High-attention ordering: roomBlock < recent chat < member profile < current message
    const idxRoom = prepared.userMessage.indexOf("【本群背景记忆");
    const idxChat = prepared.userMessage.indexOf("【近期群聊");
    const idxProfile = prepared.userMessage.indexOf("【关于当前提问者");
    const idxTarget = prepared.userMessage.indexOf("【当前需要你回应的消息】");
    assert.ok(idxRoom >= 0 && idxChat > idxRoom && idxProfile > idxChat && idxTarget > idxProfile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RoomMemoryDistiller incrementally updates and expires non-pinned facts while protecting pinned entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qq-distill-ops-"));
  const cfg = checkRoomConfig(makeRoomConfig());
  const store = new RoomStore(join(dir, "room.sqlite"), cfg);

  try {
    const baseTs = Date.parse("2026-12-15T04:00:00Z");
    const memoryStore = new RoomMemoryStore(dir, { now: () => baseTs });
    const actorA = store.actor("20001");

    const oldFact = memoryStore.remember({
      scope: "member",
      senderKey: actorA,
      content: "正在调研 Live2D MCP 方案",
      tags: ["Live2D"],
      now: baseTs - 86_400_000,
    });
    const staleStatus = memoryStore.remember({
      scope: "member",
      senderKey: actorA,
      content: "近况：准备排查测试脚本报错",
      tags: ["近况"],
      now: baseTs - 86_400_000,
    });
    const pinnedRule = memoryStore.remember({
      scope: "room",
      content: "主人置顶规矩不可修改或过期",
      pinned: true,
      now: baseTs - 86_400_000,
    });
    assert.equal(oldFact.ok && staleStatus.ok && pinnedRule.ok, true);
    if (!oldFact.ok || !staleStatus.ok || !pinnedRule.ok) return;

    store.appendUser(makeRoomInput("u1", "Live2D 和 VRM 管线我都跑通了", [], "20001"), baseTs - 3000);
    store.appendUser(makeRoomInput("u2", "测试脚本问题已经修完了，现在专注做桌面交互", [], "20001"), baseTs - 2000);

    let capturedPrompt = "";
    const distiller = new RoomMemoryDistiller({
      dataDir: dir,
      store,
      memoryStore,
      now: () => baseTs,
      minMessages: 2,
      cooldownMs: 0,
      generate: async (_sys, userMsg) => {
        capturedPrompt = userMsg;
        return JSON.stringify({
          memories: [
            { scope: "member", speaker: "M1", content: "近况：专注桌面交互集成", tags: ["近况"] },
          ],
          updates: [
            { id: oldFact.entry.id, content: "正在开发基于 Live2D 与 VRM 的数字角色项目", tags: ["Live2D", "VRM"] },
            { id: pinnedRule.entry.id, content: "尝试篡改置顶规则" },
          ],
          expires: [staleStatus.entry.id, pinnedRule.entry.id],
        });
      },
    });

    const res = await distiller.distillNow({ force: true });
    assert.ok(res);
    assert.equal(res.savedMember, 1);
    assert.equal(res.updated, 1);
    assert.equal(res.expired, 1);
    assert.ok(capturedPrompt.includes(oldFact.entry.id));
    assert.equal(capturedPrompt.includes(pinnedRule.entry.id), false, "pinned entries must not even be offered as mutable targets");

    const updated = memoryStore.get(oldFact.entry.id, baseTs);
    assert.equal(updated?.content, "正在开发基于 Live2D 与 VRM 的数字角色项目");
    assert.equal(memoryStore.get(staleStatus.entry.id, baseTs), undefined);
    assert.equal(memoryStore.get(pinnedRule.entry.id, baseTs)?.content, "主人置顶规矩不可修改或过期");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
