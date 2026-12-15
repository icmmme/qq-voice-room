import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { checkRoomConfig } from "../src/voice-room/config.js";
import { parseOwnerControlIntent } from "../src/voice-room/control-intent.js";
import { checkedWorkerQueue } from "../src/voice-room/qq-config.js";
import { startRoomQq } from "../src/voice-room/qq-server.js";
import { VoiceRoom } from "../src/voice-room/runtime.js";
import type { RoomConfig, RoomDependencies, RoomInput } from "../src/voice-room/types.js";

const TEST_QUEUE_POLICY = checkedWorkerQueue({
  capacity: 16,
  memberLimit: null,
  memberWindowMs: 60_000,
  ttlMs: 60_000,
});

function makeRoomConfig(deliveryMode: RoomConfig["deliveryMode"] = "text"): RoomConfig {
  return {
    roomId: "room-control-intent",
    groupId: "10000",
    ownerId: "10001",
    ingressAccountKey: "account-a",
    deliveryMode,
    characters: [
      { id: "rin", accountKey: "account-a", selfId: "10002", name: "朝雾凛", voiceKey: "v-rin" },
      { id: "momo", accountKey: "account-b", selfId: "10003", name: "白川桃", voiceKey: "v-momo" },
    ],
  };
}

function makeRoomInput(
  messageId: string,
  text: string,
  mentions: readonly string[] = [],
  senderId = "10001",
  images?: readonly string[],
): RoomInput {
  return {
    accountKey: "account-a",
    selfId: "10002",
    groupId: "10000",
    senderId,
    messageId,
    text,
    mentions,
    ...(images ? { images } : {}),
  };
}

function makeRoomDeps(onGenerate?: () => void): RoomDependencies {
  return {
    persona: character => `persona:${character.id}`,
    permitsText: () => true,
    voiceAvailable: false,
    synthesize: async () => new Uint8Array([1, 2, 3]),
    sendText: async () => "sent-1",
    generate: async () => {
      onGenerate?.();
      return { kind: "reply", text: "ok" };
    },
  };
}

test("parseOwnerControlIntent matches strict owner mode, fun, status and stop utterances", () => {
  assert.deepEqual(parseOwnerControlIntent("@朝雾凛 开启娱乐模式"), { kind: "fun", enabled: true });
  assert.deepEqual(parseOwnerControlIntent("切换到娱乐模式！"), { kind: "fun", enabled: true });
  assert.deepEqual(parseOwnerControlIntent("请打开强人设模式"), { kind: "fun", enabled: true });
  assert.deepEqual(parseOwnerControlIntent("@rin 换到人设模式"), { kind: "fun", enabled: true });
  assert.deepEqual(parseOwnerControlIntent("@朝雾凛 进入娱乐"), { kind: "fun", enabled: true });

  assert.deepEqual(parseOwnerControlIntent("关闭娱乐模式"), { kind: "fun", enabled: false });
  assert.deepEqual(parseOwnerControlIntent("退出强人设模式。"), { kind: "fun", enabled: false });
  assert.deepEqual(parseOwnerControlIntent("麻烦切回主模式"), { kind: "fun", enabled: false });
  assert.deepEqual(parseOwnerControlIntent("切换回正常模式"), { kind: "fun", enabled: false });
  assert.deepEqual(parseOwnerControlIntent("恢复为默认模式"), { kind: "fun", enabled: false });
  assert.deepEqual(parseOwnerControlIntent("回到认真模式"), { kind: "fun", enabled: false });

  assert.deepEqual(parseOwnerControlIntent("开启主动插话"), { kind: "mode", mode: "ambient" });
  assert.deepEqual(parseOwnerControlIntent("切换到自由聊天"), { kind: "mode", mode: "ambient" });
  assert.deepEqual(parseOwnerControlIntent("允许插话模式"), { kind: "mode", mode: "ambient" });
  assert.deepEqual(parseOwnerControlIntent("请开启 ambient"), { kind: "mode", mode: "ambient" });

  assert.deepEqual(parseOwnerControlIntent("关闭主动插话"), { kind: "mode", mode: "mention_only" });
  assert.deepEqual(parseOwnerControlIntent("停止自由聊天"), { kind: "mode", mode: "mention_only" });
  assert.deepEqual(parseOwnerControlIntent("切回仅艾特"), { kind: "mode", mode: "mention_only" });
  assert.deepEqual(parseOwnerControlIntent("改为只在艾特时回复"), { kind: "mode", mode: "mention_only" });
  assert.deepEqual(parseOwnerControlIntent("恢复为 mention_only"), { kind: "mode", mode: "mention_only" });

  assert.deepEqual(parseOwnerControlIntent("查看模式"), { kind: "status" });
  assert.deepEqual(parseOwnerControlIntent("当前是什么状态？"), { kind: "status" });
  assert.deepEqual(parseOwnerControlIntent("现在是什么模式吗？"), { kind: "status" });
  assert.deepEqual(parseOwnerControlIntent("看看房间状态"), { kind: "status" });

  assert.deepEqual(parseOwnerControlIntent("停一下"), { kind: "stop" });
  assert.deepEqual(parseOwnerControlIntent("停止回复！"), { kind: "stop" });
  assert.deepEqual(parseOwnerControlIntent("请中止回答"), { kind: "stop" });

  assert.deepEqual(parseOwnerControlIntent("关闭语音"), { kind: "delivery", deliveryMode: "text" });
  assert.deepEqual(parseOwnerControlIntent("@朝雾凛 只发文字"), { kind: "delivery", deliveryMode: "text" });
  assert.deepEqual(parseOwnerControlIntent("切回纯文字模式！"), { kind: "delivery", deliveryMode: "text" });
  assert.deepEqual(parseOwnerControlIntent("请切换为 text"), { kind: "delivery", deliveryMode: "text" });
  assert.deepEqual(parseOwnerControlIntent("不要发语音"), { kind: "delivery", deliveryMode: "text" });

  assert.deepEqual(parseOwnerControlIntent("开启语音"), { kind: "delivery", deliveryMode: "both" });
  assert.deepEqual(parseOwnerControlIntent("恢复语音回复"), { kind: "delivery", deliveryMode: "both" });
  assert.deepEqual(parseOwnerControlIntent("切回文字+语音"), { kind: "delivery", deliveryMode: "both" });
  assert.deepEqual(parseOwnerControlIntent("请切换为 both"), { kind: "delivery", deliveryMode: "both" });
});

test("parseOwnerControlIntent rejects discussion, questions, long text and slash commands", () => {
  const negatives = [
    "",
    "   ",
    "我觉得娱乐模式不错",
    "主动插话会不会太吵",
    "开启娱乐模式？",
    "开启娱乐模式?",
    "为什么要关闭娱乐模式",
    "如果切回主模式会怎样",
    "今天聊聊娱乐模式吧",
    "查一下主模式和娱乐模式的区别",
    "moeru-ai/airi 看一下这个项目",
    "关闭语音会不会太安静",
    "语音模式和纯文字模式有什么区别",
    "请帮我把当前群聊的娱乐模式彻底开启并且保留上下文再检查一下网络搜索功能",
    "/room fun on",
    "/room status",
  ];
  for (const text of negatives) {
    assert.equal(parseOwnerControlIntent(text), null, `expected null for: ${text}`);
  }
});

test("VoiceRoom executes deterministic NL control only for owner explicit text @bot without LLM calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voiceroom-nl-control-"));
  let generateCalls = 0;
  const room = new VoiceRoom(
    join(dir, "room.sqlite"),
    makeRoomConfig(),
    makeRoomDeps(() => { generateCalls += 1; }),
    { execution: "lifecycle" },
  );

  try {
    await room.startLifecycleProductionWorker({
      apiTimeoutMs: 2000,
      dispatch: async () => "sent-1",
      beginClose: async () => {},
      sealObservations: async () => {},
      model: {
        generate: async () => {
          generateCalls += 1;
          return { kind: "reply", segments: ["ok"] };
        },
      },
    });
    room.setOnline("account-a", true);

    // 1. Owner without explicit @bot -> observed, mode unchanged.
    const noMentionInput = makeRoomInput("94001", "切换到娱乐模式", [], "10001");
    assert.equal(room.receiveLifecycle(noMentionInput, TEST_QUEUE_POLICY), "observed");
    assert.equal(room.store.entertainmentMode(), false);
    assert.equal(room.consumeControlFeedback(noMentionInput), undefined);

    // 2. Non-owner with @bot -> scheduled to LLM, mode unchanged.
    const memberInput = makeRoomInput("94002", "@朝雾凛 切换到娱乐模式", ["10002"], "20001");
    assert.equal(room.receiveLifecycle(memberInput, TEST_QUEUE_POLICY), "scheduled");
    assert.equal(room.store.entertainmentMode(), false);
    assert.equal(room.consumeControlFeedback(memberInput), undefined);

    // 3. Owner with @bot + image -> scheduled to LLM, mode unchanged.
    const imageInput = makeRoomInput("94003", "@朝雾凛 切换到娱乐模式", ["10002"], "10001", ["https://example.com/a.png"]);
    assert.equal(room.receiveLifecycle(imageInput, TEST_QUEUE_POLICY), "scheduled");
    assert.equal(room.store.entertainmentMode(), false);

    // 4. Owner with @bot + discussion sentence -> scheduled to LLM, mode unchanged.
    const discussionInput = makeRoomInput("94004", "@朝雾凛 我觉得娱乐模式不错", ["10002"], "10001");
    assert.equal(room.receiveLifecycle(discussionInput, TEST_QUEUE_POLICY), "scheduled");
    assert.equal(room.store.entertainmentMode(), false);

    // 5. Owner with explicit @bot pure-text commands -> control, zero LLM calls, unified ACK.
    const funOn = makeRoomInput("94005", "@朝雾凛 切换到娱乐模式", ["10002"], "10001");
    assert.equal(room.receiveLifecycle(funOn, TEST_QUEUE_POLICY), "control");
    assert.equal(room.store.entertainmentMode(), true);
    assert.ok((room.consumeControlFeedback(funOn) ?? "").includes("娱乐模式"));
    // Consumed once -> second read is undefined.
    assert.equal(room.consumeControlFeedback(funOn), undefined);

    // Status delegates formatting to qq-server workerStatus(), so VoiceRoom feedback stays undefined.
    const statusQuery = makeRoomInput("94006", "@朝雾凛 现在是什么模式？", ["10002"], "10001");
    assert.equal(room.receiveLifecycle(statusQuery, TEST_QUEUE_POLICY), "control");
    assert.equal(room.consumeControlFeedback(statusQuery), undefined);

    const ambientOn = makeRoomInput("94007", "@朝雾凛 开启主动插话", ["10002"], "10001");
    assert.equal(room.receiveLifecycle(ambientOn, TEST_QUEUE_POLICY), "control");
    assert.equal(room.store.lifecycleControlState().mode, "ambient");
    assert.ok((room.consumeControlFeedback(ambientOn) ?? "").length > 0);

    const mentionOnly = makeRoomInput("94008", "@朝雾凛 切回仅艾特", ["10002"], "10001");
    assert.equal(room.receiveLifecycle(mentionOnly, TEST_QUEUE_POLICY), "control");
    assert.equal(room.store.lifecycleControlState().mode, "mention_only");
    assert.ok((room.consumeControlFeedback(mentionOnly) ?? "").length > 0);

    const funOff = makeRoomInput("94009", "@朝雾凛 切回主模式", ["10002"], "10001");
    assert.equal(room.receiveLifecycle(funOff, TEST_QUEUE_POLICY), "control");
    assert.equal(room.store.entertainmentMode(), false);
    assert.ok((room.consumeControlFeedback(funOff) ?? "").includes("主模式"));

    const stopCmd = makeRoomInput("94010", "@朝雾凛 停一下", ["10002"], "10001");
    assert.equal(room.receiveLifecycle(stopCmd, TEST_QUEUE_POLICY), "control");
    assert.ok((room.consumeControlFeedback(stopCmd) ?? "").length > 0);

    // 5b. With voiceAvailable: false, enabling voice is rejected cleanly and keeps text mode.
    const voiceNoTts = makeRoomInput("94012", "@朝雾凛 开启语音", ["10002"], "10001");
    assert.equal(room.receiveLifecycle(voiceNoTts, TEST_QUEUE_POLICY), "control");
    assert.equal(room.store.deliveryMode(), "text");
    assert.ok((room.consumeControlFeedback(voiceNoTts) ?? "").includes("Fish TTS"));

    // 6. Invalid /room slash command never falls through to normal chat or NL control.
    const invalidSlash = makeRoomInput("94011", "/room 切换到娱乐模式", [], "10001");
    assert.notEqual(room.receiveLifecycle(invalidSlash, TEST_QUEUE_POLICY), "scheduled");
    assert.equal(room.store.entertainmentMode(), false);

    assert.equal(generateCalls, 0);
  } finally {
    await room.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VoiceRoom switches delivery mode between text and both when TTS is available", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voiceroom-delivery-control-"));
  let generateCalls = 0;
  const room = new VoiceRoom(
    join(dir, "room.sqlite"),
    makeRoomConfig("both"),
    {
      ...makeRoomDeps(() => { generateCalls += 1; }),
      voiceAvailable: true,
    },
    { execution: "lifecycle" },
  );

  try {
    await room.startLifecycleProductionWorker({
      apiTimeoutMs: 2000,
      dispatch: async () => "sent-1",
      beginClose: async () => {},
      sealObservations: async () => {},
      model: {
        generate: async () => {
          generateCalls += 1;
          return { kind: "reply", segments: ["ok"] };
        },
      },
    });
    room.setOnline("account-a", true);
    assert.equal(room.store.deliveryMode(), "both");

    const nlText = makeRoomInput("95001", "@朝雾凛 关闭语音", ["10002"], "10001");
    assert.equal(room.receiveLifecycle(nlText, TEST_QUEUE_POLICY), "control");
    assert.equal(room.store.deliveryMode(), "text");
    assert.ok((room.consumeControlFeedback(nlText) ?? "").includes("纯文字"));

    const querySlash = makeRoomInput("95002", "/room delivery", [], "10001");
    assert.equal(room.receiveLifecycle(querySlash, TEST_QUEUE_POLICY), "control");
    assert.ok((room.consumeControlFeedback(querySlash) ?? "").includes("纯文字（text"));

    const nlBoth = makeRoomInput("95003", "@朝雾凛 开启语音", ["10002"], "10001");
    assert.equal(room.receiveLifecycle(nlBoth, TEST_QUEUE_POLICY), "control");
    assert.equal(room.store.deliveryMode(), "both");
    assert.ok((room.consumeControlFeedback(nlBoth) ?? "").includes("文字+语音"));

    const slashText = makeRoomInput("95004", "/room text", [], "10001");
    assert.equal(room.receiveLifecycle(slashText, TEST_QUEUE_POLICY), "control");
    assert.equal(room.store.deliveryMode(), "text");

    const slashVoiceOn = makeRoomInput("95005", "/room voice on", [], "10001");
    assert.equal(room.receiveLifecycle(slashVoiceOn, TEST_QUEUE_POLICY), "control");
    assert.equal(room.store.deliveryMode(), "both");

    const slashVoiceOff = makeRoomInput("95006", "/room voice off", [], "10001");
    assert.equal(room.receiveLifecycle(slashVoiceOff, TEST_QUEUE_POLICY), "control");
    assert.equal(room.store.deliveryMode(), "text");

    const slashBoth = makeRoomInput("95007", "/room delivery both", [], "10001");
    assert.equal(room.receiveLifecycle(slashBoth, TEST_QUEUE_POLICY), "control");
    assert.equal(room.store.deliveryMode(), "both");

    assert.equal(generateCalls, 0);
  } finally {
    await room.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startRoomQq dispatches owner @bot natural-language controls end-to-end with zero LLM calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voiceroom-qq-nl-control-"));
  let generateCalls = 0;
  const room = checkRoomConfig(makeRoomConfig("text"));
  const bridge = await startRoomQq(
    {
      room,
      dataDir: dir,
      port: 0,
      apiTimeoutMs: 1000,
      execution: "worker",
      workerQueue: TEST_QUEUE_POLICY,
      accounts: [
        { accountKey: "account-a", token: "test-token-account-a-001", personaFile: "a.md" },
        { accountKey: "account-b", token: "test-token-account-b-002", personaFile: "b.md" },
      ],
    },
    {
      persona: character => `persona:${character.id}`,
      permitsText: () => true,
      lifecycleModel: {
        generate: async () => {
          generateCalls += 1;
          return { kind: "reply", segments: ["ok"] };
        },
      },
    },
  );

  const wsA = new WebSocket(`${bridge.url}/room/account-a`, {
    headers: {
      "x-client-role": "Universal",
      "x-self-id": "10002",
      authorization: "Bearer test-token-account-a-001",
    },
  });
  const wsB = new WebSocket(`${bridge.url}/room/account-b`, {
    headers: {
      "x-client-role": "Universal",
      "x-self-id": "10003",
      authorization: "Bearer test-token-account-b-002",
    },
  });
  const sent: string[] = [];

  try {
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        wsA.once("open", () => resolve());
        wsA.once("error", reject);
      }),
      new Promise<void>((resolve, reject) => {
        wsB.once("open", () => resolve());
        wsB.once("error", reject);
      }),
    ]);

    wsA.on("message", raw => {
      const msg = JSON.parse(raw.toString()) as { echo?: string; action?: string; params?: { message?: unknown } };
      if (msg.action === "send_group_msg") {
        const payload = msg.params?.message;
        const text = typeof payload === "string"
          ? payload
          : Array.isArray(payload)
            ? payload.map(seg => (seg && typeof seg === "object" && "data" in seg
              ? String((seg as { data?: { text?: unknown } }).data?.text ?? "")
              : "")).join("")
            : JSON.stringify(payload ?? "");
        sent.push(text);
        wsA.send(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 700 + sent.length }, echo: msg.echo }));
      }
    });

    const readyDeadline = Date.now() + 3000;
    while (bridge.status().worker?.phase !== "ready" && Date.now() < readyDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(bridge.status().worker?.phase, "ready");

    const sendAtBotAndWait = async (id: number, text: string, expectedCount: number) => {
      wsA.send(JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 10000,
        user_id: 10001,
        self_id: 10002,
        message_id: id,
        message: [
          { type: "at", data: { qq: "10002" } },
          { type: "text", data: { text: ` ${text}` } },
        ],
      }));
      const deadline = Date.now() + 3000;
      while (sent.length < expectedCount && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(sent.length, expectedCount);
    };

    await sendAtBotAndWait(201, "切换到娱乐模式", 1);
    await new Promise(resolve => setTimeout(resolve, 1050));
    await sendAtBotAndWait(202, "现在是什么模式？", 2);
    await new Promise(resolve => setTimeout(resolve, 1050));
    await sendAtBotAndWait(203, "开启主动插话", 3);
    await new Promise(resolve => setTimeout(resolve, 1050));
    await sendAtBotAndWait(204, "切回仅艾特", 4);
    await new Promise(resolve => setTimeout(resolve, 1050));
    await sendAtBotAndWait(205, "切回主模式", 5);

    assert.equal(generateCalls, 0, `expected 0 LLM calls, got ${generateCalls}, sent=${JSON.stringify(sent)}`);
    assert.ok(sent[0]!.includes("娱乐模式"), `sent[0]=${sent[0]}`);
    assert.ok(sent[1]!.includes("娱乐模式"), `sent[1]=${sent[1]}`);
    assert.ok(sent[2]!.includes("主动") || sent[2]!.includes("插话") || sent[2]!.includes("ambient"), `sent[2]=${sent[2]}`);
    assert.ok(sent[3]!.includes("艾特") || sent[3]!.includes("mention"), `sent[3]=${sent[3]}`);
    assert.ok(sent[4]!.includes("主模式"), `sent[4]=${sent[4]}`);
  } finally {
    wsA.close();
    wsB.close();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startRoomQq reflects runtime delivery switching between text and both in /room status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voiceroom-qq-delivery-"));
  let generateCalls = 0;
  const room = checkRoomConfig(makeRoomConfig("both"));
  const bridge = await startRoomQq(
    {
      room,
      dataDir: dir,
      port: 0,
      apiTimeoutMs: 1000,
      execution: "worker",
      workerQueue: TEST_QUEUE_POLICY,
      accounts: [
        { accountKey: "account-a", token: "test-token-account-a-001", personaFile: "a.md" },
        { accountKey: "account-b", token: "test-token-account-b-002", personaFile: "b.md" },
      ],
    },
    {
      persona: character => `persona:${character.id}`,
      permitsText: () => true,
      lifecycleModel: {
        generate: async () => {
          generateCalls += 1;
          return { kind: "reply", segments: ["ok"] };
        },
      },
    },
    () => {},
    { synthesize: async () => new Uint8Array([1, 2, 3]) },
  );

  const wsA = new WebSocket(`${bridge.url}/room/account-a`, {
    headers: {
      "x-client-role": "Universal",
      "x-self-id": "10002",
      authorization: "Bearer test-token-account-a-001",
    },
  });
  const wsB = new WebSocket(`${bridge.url}/room/account-b`, {
    headers: {
      "x-client-role": "Universal",
      "x-self-id": "10003",
      authorization: "Bearer test-token-account-b-002",
    },
  });
  const sent: string[] = [];

  try {
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        wsA.once("open", () => resolve());
        wsA.once("error", reject);
      }),
      new Promise<void>((resolve, reject) => {
        wsB.once("open", () => resolve());
        wsB.once("error", reject);
      }),
    ]);

    wsA.on("message", raw => {
      const msg = JSON.parse(raw.toString()) as { echo?: string; action?: string; params?: { message?: unknown } };
      if (msg.action === "send_group_msg") {
        const payload = msg.params?.message;
        const text = typeof payload === "string"
          ? payload
          : Array.isArray(payload)
            ? payload.map(seg => (seg && typeof seg === "object" && "data" in seg
              ? String((seg as { data?: { text?: unknown } }).data?.text ?? "")
              : "")).join("")
            : JSON.stringify(payload ?? "");
        sent.push(text);
        wsA.send(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 800 + sent.length }, echo: msg.echo }));
      }
    });

    const readyDeadline = Date.now() + 3000;
    while (bridge.status().worker?.phase !== "ready" && Date.now() < readyDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(bridge.status().worker?.phase, "ready");

    const sendMsg = async (id: number, message: unknown[], expectedCount: number) => {
      wsA.send(JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 10000,
        user_id: 10001,
        self_id: 10002,
        message_id: id,
        message,
      }));
      const deadline = Date.now() + 3000;
      while (sent.length < expectedCount && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(sent.length, expectedCount);
    };

    await sendMsg(301, [{ type: "at", data: { qq: "10002" } }, { type: "text", data: { text: " 只发文字" } }], 1);
    await new Promise(resolve => setTimeout(resolve, 1050));
    await sendMsg(302, [{ type: "text", data: { text: "/room status" } }], 2);
    await new Promise(resolve => setTimeout(resolve, 1050));
    await sendMsg(303, [{ type: "at", data: { qq: "10002" } }, { type: "text", data: { text: " 开启语音" } }], 3);
    await new Promise(resolve => setTimeout(resolve, 1050));
    await sendMsg(304, [{ type: "text", data: { text: "/room status" } }], 4);

    assert.equal(generateCalls, 0);
    assert.ok(sent[0]!.includes("纯文字"), `sent[0]=${sent[0]}`);
    assert.ok(sent[1]!.includes("投递 text") && sent[1]!.includes("text_mode"), `sent[1]=${sent[1]}`);
    assert.ok(sent[2]!.includes("文字+语音"), `sent[2]=${sent[2]}`);
    assert.ok(sent[3]!.includes("投递 both") && sent[3]!.includes("语音正常"), `sent[3]=${sent[3]}`);
  } finally {
    wsA.close();
    wsB.close();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
