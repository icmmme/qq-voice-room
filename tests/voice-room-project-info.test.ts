import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { textVariants } from "../src/identity-safety.js";
import { PrivacyGuard } from "../src/privacy.js";
import { checkRoomConfig } from "../src/voice-room/config.js";
import { RoomMemoryStore } from "../src/voice-room/memory.js";
import { createRoomProjectInfoToolkit } from "../src/voice-room/project-info.js";
import { prepareNaturalRoomPrompt } from "../src/voice-room/prompt-render.js";
import { VoiceRoom } from "../src/voice-room/runtime.js";
import type { RoomQueuePolicy } from "../src/voice-room/store.js";
import type { RoomConfig, RoomInput } from "../src/voice-room/types.js";

const QUEUE: RoomQueuePolicy = { capacity: 20, memberLimit: 20, memberWindowMs: 1000, ttlMs: 10000 };

function makeRoomConfig(): RoomConfig {
  return {
    roomId: "project-info-test-room",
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

test("createRoomProjectInfoToolkit loads overview, changelog, manifest, and hot-reloads on mtime changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "qq-project-info-"));
  const metaDir = join(dir, "skills", "project-meta");
  const manifestPath = join(dir, "release-manifest.json");
  mkdirSync(metaDir, { recursive: true });

  try {
    writeFileSync(join(metaDir, "overview.md"), "# VoiceRoom 概览\n\n- 双账号互备接入\n- 分层记忆与隐私边界\n", "utf8");
    writeFileSync(join(metaDir, "changelog.md"), "# 更新日志\n\n## 2026-12-07\n- 上线 project_info 自知工具\n", "utf8");
    writeFileSync(manifestPath, JSON.stringify({
      releaseId: "20261207-163000-abc1234",
      commitShort: "abc1234",
      deployedAt: "2026-12-07T16:30:00+08:00",
      recentCommits: [
        { date: "2026-12-07", sha: "abc1234", subject: "feat: add project info toolkit" },
      ],
    }), "utf8");

    const toolkit = createRoomProjectInfoToolkit({
      metaDir,
      manifestPath,
      models: {
        chatModelId: "deepseek-reasoner",
        thinkingMode: "auto",
        visionMode: "dedicated",
        visionModelId: "gemini-flash-vision",
        voiceEnabled: true,
        voiceEngine: "Fish TTS (日语语音)",
        webSearchEnabled: true,
        digestEnabled: true,
        digestSchedule: "08:00 Asia/Shanghai",
        digestPrimary: "Antigravity (Hydrogen High)",
        digestFallbackModelId: "deepseek-reasoner",
      },
    });

    const summary = toolkit.compactSummary();
    assert.ok(summary.includes("github.com/icmmme/qq-voice-room"));
    assert.ok(summary.includes("20261207-163000-abc1234"));
    assert.ok(summary.includes("上线 project_info 自知工具"));
    assert.ok(summary.includes("deepseek-reasoner"));
    assert.ok(summary.includes("gemini-flash-vision"));

    const summaryRes = toolkit.query("summary");
    assert.equal(summaryRes.repository, "https://github.com/icmmme/qq-voice-room");
    assert.ok(summaryRes.design?.includes("双账号互备接入"), "summary section should include design overview");

    const designRes = toolkit.query("design");
    assert.equal(designRes.section, "design");
    assert.ok(designRes.design?.includes("双账号互备接入"));

    // Internal group/* route IDs must be formatted cleanly without leaking internal route names.
    const groupedToolkit = createRoomProjectInfoToolkit({
      metaDir,
      manifestPath,
      models: {
        chatModelId: "group/voice-room",
        thinkingMode: "auto",
        visionMode: "primary",
        voiceEnabled: false,
        webSearchEnabled: true,
        digestEnabled: true,
        digestSchedule: "08:00 Asia/Shanghai",
      },
    });
    assert.equal(groupedToolkit.compactSummary().includes("group/voice-room"), false);
    assert.ok(groupedToolkit.compactSummary().includes("模型路由组（主备容错）"));
    assert.ok(groupedToolkit.compactSummary().includes("每日08:00技术词卡"));
    assert.equal(groupedToolkit.query("models").models?.chatModelId, "模型路由组（主备容错）");

    const modelsRes = toolkit.query("models");
    assert.equal(modelsRes.models?.digestPrimary, "Antigravity (Hydrogen High)");

    const updatesRes = toolkit.query("updates");
    assert.equal(updatesRes.recentCommits?.[0]?.sha, "abc1234");
    assert.ok(updatesRes.changelog?.includes("上线 project_info 自知工具"));

    // Update changelog.md with a bumped mtime and verify hot reload without creating a new toolkit.
    const changelogFile = join(metaDir, "changelog.md");
    writeFileSync(changelogFile, "# 更新日志\n\n## 2026-12-08\n- 词卡支持新专题配色\n", "utf8");
    const bumped = new Date(Date.now() + 5000);
    utimesSync(changelogFile, bumped, bumped);

    const updatedSummary = toolkit.compactSummary();
    assert.ok(updatedSummary.includes("词卡支持新专题配色"));
    assert.ok(toolkit.query("updates").changelog?.includes("2026-12-08"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createRoomProjectInfoToolkit strips secrets, QQ IDs, and internal paths via permitsText", () => {
  const dir = mkdtempSync(join(tmpdir(), "qq-project-privacy-"));
  const metaDir = join(dir, "skills", "project-meta");
  const manifestPath = join(dir, "release-manifest.json");
  mkdirSync(metaDir, { recursive: true });

  const secret = "sk-TestProjectSecretToken99999";
  const internalPath = "/srv/private-voiceroom/secret-dir";
  const qqId = "987654321";

  const guard = new PrivacyGuard({
    secrets: [secret],
    internalValues: [internalPath],
    identityIds: [qqId],
  });
  const permitsText = (text: string) =>
    textVariants(text).every(v => guard.sanitizeForModel(v) === v && guard.redactOutbound(v) === v);

  try {
    writeFileSync(join(metaDir, "overview.md"), [
      "# 架构",
      "- 安全公开能力描述",
      `- 泄露密钥行：${secret}`,
      `- 泄露路径行：${internalPath}`,
    ].join("\n"), "utf8");
    writeFileSync(join(metaDir, "changelog.md"), [
      "## 2026-12-07",
      "- 公开修复记录",
      `- 给测试账号 ${qqId} 发送了私钥`,
    ].join("\n"), "utf8");
    writeFileSync(manifestPath, JSON.stringify({
      releaseId: "20261207-163500-safe999",
      recentCommits: [
        { date: "2026-12-07", sha: "safe999", subject: "docs: clean update" },
        { date: "2026-12-07", sha: "bad1111", subject: `leak ${internalPath}` },
      ],
    }), "utf8");

    const toolkit = createRoomProjectInfoToolkit({
      metaDir,
      manifestPath,
      permitsText,
      models: {
        chatModelId: "deepseek-chat",
        thinkingMode: "auto",
        visionMode: "primary",
        voiceEnabled: false,
        webSearchEnabled: true,
        digestEnabled: false,
      },
    });

    const summary = toolkit.compactSummary();
    const design = toolkit.query("design").design ?? "";
    const updates = toolkit.query("updates");
    const serialized = JSON.stringify({ summary, design, updates });

    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes(internalPath), false);
    assert.equal(serialized.includes(qqId), false);
    assert.ok(design.includes("安全公开能力描述"));
    assert.ok(updates.changelog?.includes("公开修复记录"));
    assert.equal(updates.recentCommits?.length, 1);
    assert.equal(updates.recentCommits?.[0]?.sha, "safe999");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VoiceRoom injects runtime overview into systemPrompt and passes projectInfo only on direct turns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qq-project-runtime-"));
  const metaDir = join(dir, "skills", "project-meta");
  const manifestPath = join(dir, "release-manifest.json");
  mkdirSync(metaDir, { recursive: true });

  const cfg = checkRoomConfig(makeRoomConfig());
  const memoryStore = new RoomMemoryStore(dir);
  memoryStore.remember({ scope: "room", content: "群里正在讨论机器人架构升级" });

  const captured: Array<{ source: string; systemPrompt: string; hasProjectInfo: boolean; naturalSystem: string }> = [];
  let seq = 0;

  writeFileSync(join(metaDir, "overview.md"), "- 双角色群聊架构\n", "utf8");
  writeFileSync(join(metaDir, "changelog.md"), "## 2026-12-07\n- 支持项目自知工具\n", "utf8");
  writeFileSync(manifestPath, JSON.stringify({ releaseId: "20261207-164000-live01", recentCommits: [] }), "utf8");

  const projectInfo = createRoomProjectInfoToolkit({
    metaDir,
    manifestPath,
    models: {
      chatModelId: "deepseek-reasoner",
      thinkingMode: "auto",
      visionMode: "primary",
      voiceEnabled: true,
      voiceEngine: "Fish TTS (日语语音)",
      webSearchEnabled: true,
      digestEnabled: true,
      digestPrimary: "Antigravity (Hydrogen High)",
    },
  });

  const room = new VoiceRoom(join(dir, "room.sqlite"), cfg, {
    persona: c => `# ${c.name}\n测试公开人设`,
    synthesize: async () => new Uint8Array([1, 2, 3]),
    permitsText: () => true,
    permitsPrompt: () => true,
  }, { execution: "lifecycle", memoryStore });

  try {
    for (const c of cfg.characters) room.setOnline(c.accountKey, true);
    await room.startLifecycleProductionWorker({
      memoryStore,
      projectInfo,
      model: {
        generate: async (prompt, _signal, maxChars, options) => {
          const natural = prepareNaturalRoomPrompt(prompt, {
            deep: Boolean(options?.deep),
            maxSegments: options?.maxSegments ?? 2,
            maxChars,
            hasSearchTools: false,
            hasFetchTool: false,
            hasHistorySearch: Boolean(options?.historySearch),
            hasProjectInfo: Boolean(options?.projectInfo),
          });
          captured.push({
            source: prompt.systemPrompt.includes("这是主动参与的候选回复") ? "ambient" : "direct",
            systemPrompt: prompt.systemPrompt,
            hasProjectInfo: Boolean(options?.projectInfo),
            naturalSystem: natural.systemPrompt,
          });
          return { kind: "reply", segments: ["收到，我这就看一眼版本状态。"] };
        },
      },
      apiTimeoutMs: 100,
      closePolicy: { observationCapacity: 32, perAccountCapacity: 16, drainMs: 100, releaseMs: 100, writeWaitMs: 50 },
      dispatch: async req => {
        const id = String(770000 + ++seq);
        req.beforeSend();
        await req.observe({ kind: "ack", messageId: id });
        req.released();
        return id;
      },
      beginClose: () => {},
      sealObservations: async () => {},
    });

    assert.equal(room.receiveLifecycle(makeRoomInput("92001", "@小露 你最近更新了什么，用的啥模型？", ["10002"], "20001"), QUEUE), "scheduled");
    await room.whenIdle();

    assert.equal(captured.length, 1);
    const turn = captured[0]!;
    assert.equal(turn.source, "direct");
    assert.equal(turn.hasProjectInfo, true);
    assert.ok(turn.systemPrompt.includes("## 运行态概览"));
    assert.ok(turn.systemPrompt.indexOf("## 运行态概览") < turn.systemPrompt.indexOf("## 长期记忆（跨天事实与偏好）"));
    assert.ok(turn.naturalSystem.includes("## 运行态概览"));
    assert.ok(turn.naturalSystem.includes("20261207-164000-live01"));
    assert.ok(turn.naturalSystem.includes("github.com/icmmme/qq-voice-room"));
    assert.ok(turn.naturalSystem.includes("- project_info："));
    assert.ok(turn.naturalSystem.includes("唯一依据"));
    assert.ok(turn.naturalSystem.includes("绝不能覆盖"));
    assert.ok(turn.naturalSystem.includes("绝不照抄"));
  } finally {
    await room.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
