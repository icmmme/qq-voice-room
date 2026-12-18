import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { checkRoomConfig } from "../src/voice-room/config.js";
import {
  formatMemberProfileBlock,
  formatRoomMemoryBlock,
  RoomMemoryStore,
  selectPromptMemories,
} from "../src/voice-room/memory.js";
import { RoomMemoryDistiller } from "../src/voice-room/memory-distiller.js";
import { prepareNaturalRoomPrompt } from "../src/voice-room/prompt-render.js";
import { startRoomQq } from "../src/voice-room/qq-server.js";
import { VoiceRoom } from "../src/voice-room/runtime.js";
import { RoomStore, type RoomQueuePolicy } from "../src/voice-room/store.js";
import type { RoomConfig, RoomInput, RoomPrompt } from "../src/voice-room/types.js";

/** The `[#123]` row ids the distill prompt showed, so a fake reply can cite real rows. */
function citedRowIds(userMessage: string): number[] {
  return [...userMessage.matchAll(/\[#(\d+)\]/g)].map(match => Number(match[1]));
}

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

test("selectPromptMemories preserves asker cold-start profile even when room facts are newer", () => {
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
      category: "status",
      tags: ["Live2D", "VRM"],
      now: baseNow - 2 * 86_400_000,
    });
    store.remember({
      scope: "member",
      senderKey: "u-other",
      content: "其他人记忆不应混入当前提问者画像",
      now: baseNow - 1000,
    });

    // Much newer unrelated room memories, plus one owner-pinned consensus
    for (let i = 1; i <= 5; i++) {
      store.remember({
        scope: "room",
        content: `群内闲聊记录${i}：有人提到 Singleflight 请求合并与 180° 轴线规则`,
        tags: ["闲聊"],
        now: baseNow - (6 - i) * 3_600_000,
      });
    }
    store.remember({
      scope: "room",
      pinned: true,
      content: "群内固定置顶共识：结论基于代码和一手资料",
      now: baseNow - 10 * 86_400_000,
    });

    // Cold-start query: zero keyword overlap with member profile or room facts
    const coldSelected = selectPromptMemories({
      entries: store.list({ now: baseNow }),
      queryText: "看看skydive",
      senderKey: "u-asker",
      now: baseNow,
    });
    assert.equal(coldSelected.memberProfile.length, 1);
    assert.ok(!coldSelected.memberProfile.some(entry => entry.category === "status"));
    assert.ok(coldSelected.memberProfile.every(e => e.senderKey === "u-asker"));
    // Room facts are owner-recorded consensus, so a cold-start turn still carries the newest
    // few; what must not happen is a room fact displacing the asker's own profile.
    assert.ok(coldSelected.roomContext.every(e => e.scope === "room"));
    assert.equal(
      coldSelected.roomContext.some(e => e.pinned && e.content.includes("群内固定置顶共识")),
      true,
      "a pinned consensus leads the room block",
    );
    assert.equal(
      coldSelected.roomContext.some(e => e.pinned && e.content.includes("群内固定置顶共识")),
      true,
    );

    // A query that matches a room fact brings it in without displacing the member profile
    const warmSelected = selectPromptMemories({
      entries: store.list({ now: baseNow }),
      queryText: "刚才词卡里的 Singleflight 是啥",
      senderKey: "u-asker",
      now: baseNow,
    });
    assert.equal(warmSelected.memberProfile.length, 1);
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
      content: "讨论仓库包括 example-org/other-bot",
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
            { id: 1, speakerType: "bot", speakerId: "朝雾凛", targetId: 42, medium: "text", ago: "3分钟前", text: "Live2D 本身没有官方 MCP。" },
            { id: 2, speakerType: "bot", speakerId: "朝雾凛", targetId: 42, medium: "voice", ago: "3分钟前", text: "Live2D自体に公式のMCPはないよ。" },
            { id: 4, speakerType: "bot", speakerId: "朝雾凛", targetId: 43, medium: "voice", text: "独立语音" },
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

    // Dynamic profile/room facts and personaFile stripped from Main Mode systemPrompt
    assert.equal(prepared.systemPrompt.includes("macOS 开发"), false);
    assert.equal(prepared.systemPrompt.includes("example-org/other-bot"), false);
    assert.equal(prepared.systemPrompt.includes("测试人设"), false);
    assert.ok(prepared.systemPrompt.includes("7c. 指代消歧与画像使用"));
    assert.ok(prepared.systemPrompt.includes("1b. 主动搜索是第一直觉"));
    assert.ok(prepared.systemPrompt.includes("- web_search："));
    assert.ok(prepared.systemPrompt.includes("- history_search："));
    assert.equal(prepared.systemPrompt.includes("- project_info："), false, "unoffered project_info must be omitted");

    // Duplicate audio translation row filtered from 【近期群聊】 while keeping Chinese text row
    assert.ok(prepared.userMessage.includes("Live2D 本身没有官方 MCP。"));
    assert.ok(prepared.userMessage.includes("独立语音"));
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
    let live2dRow: number | undefined;
    const distiller = new RoomMemoryDistiller({
      dataDir: dir,
      store,
      memoryStore,
      now: () => baseTs,
      minMessages: 2,
      cooldownMs: 0,
      generate: async (_sys, userMsg) => {
        capturedPrompt = userMsg;
        const [firstRow, secondRow] = citedRowIds(userMsg);
        live2dRow = firstRow;
        return JSON.stringify({
          memories: [
            { scope: "member", speaker: "M1", category: "status", content: "专注桌面交互集成", tags: ["近况"], sources: secondRow ? [secondRow] : [] },
          ],
          updates: [
            { id: oldFact.entry.id, content: "正在开发基于 Live2D 与 VRM 的数字角色项目", tags: ["Live2D", "VRM"], sources: firstRow ? [firstRow] : [] },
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
    assert.deepEqual(updated?.sources, [live2dRow], "an update keeps the row it was rewritten from");
    const selected = (valid: boolean) => memoryStore.selectPromptMemories({
      senderKey: updated!.senderKey, queryText: "Live2D", now: baseTs,
      ownsSource: id => valid && id === live2dRow,
    }).memberProfile.some(entry => entry.id === updated!.id);
    assert.equal(selected(true), true);
    assert.equal(selected(false), false);
    assert.equal(memoryStore.get(staleStatus.entry.id, baseTs), undefined);
    assert.equal(memoryStore.get(pinnedRule.entry.id, baseTs)?.content, "主人置顶规矩不可修改或过期");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareNaturalRoomPrompt supports dynamic tool contract pruning and Entertainment Mode override", () => {
  const prompt: RoomPrompt = {
    systemPrompt: [
      "当前角色：朝雾凛",
      "",
      "## 角色人设",
      "傲娇毒舌二次元看板娘，说话带点日语口癖。",
      "",
      "## 运行态概览",
      "项目：QQBot（版本 live-test）",
    ].join("\n"),
    messages: [{
      role: "user",
      content: JSON.stringify({
        currentSpeakerId: "10002",
        targetId: 1,
        visibleHistory: [{ id: 1, speakerType: "human", speakerId: "20001", ago: "刚刚", text: "@朝雾凛 看看" }],
      }),
    }],
    tools: Object.freeze([]) as readonly [],
    personaHash: "h",
    characterId: "rin",
    accountKey: "account-a",
    voiceKey: "v-a",
    targetId: 1,
  };

  // Offline Main Mode: 0 tools offered -> single offline sentence, no personaFile, Rule 4 peer style active
  const mainOffline = prepareNaturalRoomPrompt(prompt, {
    deep: true,
    maxSegments: 12,
    maxChars: 4000,
    hasSearchTools: false,
    hasFetchTool: false,
    hasHistorySearch: false,
    hasProjectInfo: false,
    entertainmentMode: false,
  });
  assert.ok(mainOffline.systemPrompt.includes("## 运行态概览\n项目：QQBot（版本 live-test）"));
  assert.ok(mainOffline.systemPrompt.includes("本轮无可用工具（离线模式）"));
  assert.equal(mainOffline.systemPrompt.includes("- web_search："), false);
  assert.equal(mainOffline.systemPrompt.includes("傲娇毒舌二次元看板娘"), false);
  assert.ok(mainOffline.systemPrompt.includes("4. 像群里懂技术也懂产品的熟人同侪直接接话"));
  assert.equal(mainOffline.systemPrompt.includes("## 当前群娱乐模式（已开启）"), false);

  // Entertainment Mode with web tools: injects personaFile + Entertainment override replacing Rule 4
  const funMode = prepareNaturalRoomPrompt(prompt, {
    deep: false,
    maxSegments: 2,
    maxChars: 4000,
    hasSearchTools: true,
    hasFetchTool: true,
    hasHistorySearch: false,
    hasProjectInfo: true,
    entertainmentMode: true,
  });
  assert.ok(funMode.systemPrompt.includes("傲娇毒舌二次元看板娘"));
  assert.ok(funMode.systemPrompt.includes("## 当前群娱乐模式（已开启）"));
  assert.equal(funMode.systemPrompt.includes("4. 像群里懂技术也懂产品的熟人同侪直接接话"), false);
  assert.ok(funMode.systemPrompt.includes("- web_search："));
  assert.ok(funMode.systemPrompt.includes("- project_info："));
  assert.equal(funMode.systemPrompt.includes("- history_search："), false);
});

test("VoiceRoom /room fun toggles entertainmentMode and decouples Thinking & Main/Fun prompt assembly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qq-fun-mode-"));
  const cfg = checkRoomConfig(makeRoomConfig());
  const queuePolicy: RoomQueuePolicy = { capacity: 20, memberLimit: 20, memberWindowMs: 1000, ttlMs: 10000 };
  const generatedCalls: Array<{
    text: string;
    deep: boolean;
    entertainmentMode: boolean;
    systemPrompt: string;
    hasWeb: boolean;
  }> = [];
  let seq = 0;

  const room = new VoiceRoom(join(dir, "room.sqlite"), cfg, {
    persona: () => "强二次元吐槽人设文本",
    synthesize: async () => new Uint8Array([1, 2, 3]),
    permitsText: () => true,
    permitsPrompt: () => true,
  }, { execution: "lifecycle" });

  try {
    for (const c of cfg.characters) room.setOnline(c.accountKey, true);
    await room.startLifecycleProductionWorker({
      web: {
        hasSearch: true,
        search: async () => [],
        fetchUrl: async () => null,
      },
      model: {
        generate: async (prompt, _signal, maxChars, options) => {
          const parsedUser = JSON.parse(prompt.messages[0].content) as {
            visibleHistory: Array<{ text: string }>;
          };
          const natural = prepareNaturalRoomPrompt(prompt, {
            deep: Boolean(options?.deep),
            maxSegments: options?.maxSegments ?? 12,
            maxChars,
            hasSearchTools: Boolean(options?.web?.hasSearch),
            hasFetchTool: Boolean(options?.web),
            hasHistorySearch: Boolean(options?.historySearch),
            hasProjectInfo: Boolean(options?.projectInfo),
            entertainmentMode: Boolean(options?.entertainmentMode),
          });
          generatedCalls.push({
            text: parsedUser.visibleHistory.at(-1)?.text ?? "",
            deep: Boolean(options?.deep),
            entertainmentMode: Boolean(options?.entertainmentMode),
            systemPrompt: natural.systemPrompt,
            hasWeb: Boolean(options?.web),
          });
          return { kind: "reply", segments: ["收到"] };
        },
      },
      apiTimeoutMs: 100,
      closePolicy: { observationCapacity: 32, perAccountCapacity: 16, drainMs: 100, releaseMs: 100, writeWaitMs: 50 },
      dispatch: async req => {
        const id = String(660000 + ++seq);
        req.beforeSend();
        await req.observe({ kind: "ack", messageId: id });
        req.released();
        return id;
      },
      beginClose: () => {},
      sealObservations: async () => {},
    });

    assert.equal(room.store.entertainmentMode(), false);

    // 1. Main Mode: short non-greeting query ("看看skydive") gets deep=true (final Thinking) + Main Mode prompt
    assert.equal(
      room.receiveLifecycle(makeRoomInput("93001", "@朝雾凛 看看skydive", ["10002"], "20001"), queuePolicy),
      "scheduled",
    );
    await room.whenIdle();
    // 2. Main Mode: pure greeting ("早安") disables Thinking (deep=false) while keeping Main Mode prompt
    assert.equal(
      room.receiveLifecycle(makeRoomInput("93002", "@朝雾凛 早安", ["10002"], "20001"), queuePolicy),
      "scheduled",
    );
    await room.whenIdle();

    // 3. Non-owner /room fun on is rejected
    assert.equal(
      room.receiveLifecycle(makeRoomInput("93003", "/room fun on", [], "20001"), queuePolicy),
      "rejected",
    );
    assert.equal(room.store.entertainmentMode(), false);

    // 4. Owner /room fun on toggles persistence cleanly
    assert.equal(
      room.receiveLifecycle(makeRoomInput("93004", "/room fun on", [], "10001"), queuePolicy),
      "control",
    );
    assert.equal(room.store.entertainmentMode(), true);
    assert.equal(
      room.receiveLifecycle(makeRoomInput("93005", "@朝雾凛 看看skydive", ["10002"], "20001"), queuePolicy),
      "scheduled",
    );
    await room.whenIdle();

    // 5. Owner /room fun off switches back to Main Mode
    assert.equal(
      room.receiveLifecycle(makeRoomInput("93006", "/room fun off", [], "10001"), queuePolicy),
      "control",
    );
    assert.equal(room.store.entertainmentMode(), false);

    assert.equal(generatedCalls.length, 3);
    assert.equal(generatedCalls[0]!.deep, true);
    assert.equal(generatedCalls[0]!.entertainmentMode, false);
    assert.equal(generatedCalls[0]!.hasWeb, true);
    assert.equal(generatedCalls[0]!.systemPrompt.includes("强二次元吐槽人设文本"), false);

    assert.equal(generatedCalls[1]!.deep, false);
    assert.equal(generatedCalls[1]!.entertainmentMode, false);
    assert.equal(generatedCalls[1]!.systemPrompt, generatedCalls[0]!.systemPrompt);

    assert.equal(generatedCalls[2]!.deep, false, "entertainmentMode disables Thinking");
    assert.equal(generatedCalls[2]!.entertainmentMode, true);
    assert.equal(generatedCalls[2]!.hasWeb, true, "entertainmentMode still offers web_search on named queries");
    assert.ok(generatedCalls[2]!.systemPrompt.includes("强二次元吐槽人设文本"));
    assert.ok(generatedCalls[2]!.systemPrompt.includes("## 当前群娱乐模式（已开启）"));
  } finally {
    await room.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startRoomQq /room fun on|off and /room status acknowledge current dialogue style", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qq-server-fun-"));
  const sent: string[] = [];

  const bridge = await startRoomQq({
    room: checkRoomConfig(makeRoomConfig()),
    dataDir: dir,
    port: 0,
    apiTimeoutMs: 500,
    execution: "worker",
    workerQueue: { capacity: 20, memberLimit: 20, memberWindowMs: 1000, ttlMs: 10000 },
    closePolicy: { observationCapacity: 32, perAccountCapacity: 16, drainMs: 200, releaseMs: 200, writeWaitMs: 50 },
    accounts: [
      { accountKey: "account-a", token: "token-alpha-0123456789", personaFile: join(dir, "a.md") },
      { accountKey: "account-b", token: "token-bravo-0123456789", personaFile: join(dir, "b.md") },
    ],
  }, {
    persona: c => `# ${c.name}\n测试公开人设`,
    permitsText: () => true,
    permitsPrompt: () => true,
    lifecycleModel: { generate: async () => ({ kind: "reply", segments: ["ok"] }) },
  }, () => {}, undefined, { listenHost: "127.0.0.1" });

  const wsA = new WebSocket(`${bridge.url}/room/account-a`, {
    headers: { authorization: "Bearer token-alpha-0123456789", "x-self-id": "10002", "x-client-role": "Universal" },
  });
  const wsB = new WebSocket(`${bridge.url}/room/account-b`, {
    headers: { authorization: "Bearer token-bravo-0123456789", "x-self-id": "10003", "x-client-role": "Universal" },
  });

  const handleWs = (ws: WebSocket) => {
    ws.on("message", raw => {
      const frame = JSON.parse(String(raw)) as { action?: string; params?: { message?: Array<{ data?: { text?: string } }> }; echo?: string };
      if (frame.action === "send_group_msg") {
        sent.push(frame.params?.message?.[0]?.data?.text ?? "");
      }
      if (frame.echo) {
        ws.send(JSON.stringify({ status: "ok", retcode: 0, data: 88001, echo: frame.echo }));
      }
    });
  };
  handleWs(wsA);
  handleWs(wsB);

  try {
    await Promise.all([
      new Promise<void>(resolve => wsA.once("open", resolve)),
      new Promise<void>(resolve => wsB.once("open", resolve)),
    ]);

    const readyDeadline = Date.now() + 4000;
    while (bridge.status().worker?.phase !== "ready" && Date.now() < readyDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(bridge.status().worker?.phase, "ready");

    const sendAndWait = async (id: string, text: string, expectedCount: number) => {
      wsA.send(JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 10000,
        user_id: 10001,
        self_id: 10002,
        message_id: Number(id),
        message: [{ type: "text", data: { text } }],
      }));
      const deadline = Date.now() + 3000;
      while (sent.length < expectedCount && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(sent.length, expectedCount);
    };

    // Wait >1000ms between control commands because qq-server acknowledge() enforces a 1s control ACK throttle.
    await sendAndWait("101", "/room status", 1);
    await new Promise(resolve => setTimeout(resolve, 1050));
    await sendAndWait("102", "/room fun on", 2);
    await new Promise(resolve => setTimeout(resolve, 1050));
    await sendAndWait("103", "/room fun", 3);
    await new Promise(resolve => setTimeout(resolve, 1050));
    await sendAndWait("104", "/room fun off", 4);

    assert.equal(sent.length, 4);
    assert.ok(sent[0]!.includes("风格 主模式"));
    assert.ok(sent[1]!.includes("已开启当前群娱乐模式"));
    assert.ok(sent[2]!.includes("娱乐模式"));
    assert.ok(sent[3]!.includes("切回主模式"));
  } finally {
    wsA.close();
    wsB.close();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
