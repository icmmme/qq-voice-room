import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readModelConfig } from "../src/config.js";
import { roomLifecycleGenerator, roomWorkerVoiceTranslator } from "../src/voice-room/model.js";
import { roomPublicPolicy } from "../src/voice-room/public-policy.js";
import { checkRoomConfig } from "../src/voice-room/config.js";
import { checkedWorkerQueue, readRoomModelConfig, type RoomQqSettings } from "../src/voice-room/qq-config.js";
import type { RoomPrompt } from "../src/voice-room/types.js";
import type { RoomWebToolkit } from "../src/voice-room/web.js";

interface RecordedRequest {
  readonly authorization?: string;
  readonly model: string;
  readonly thinking?: unknown;
  readonly reasoning_effort?: unknown;
  readonly tools?: unknown[];
}

async function startMockOpenAiServer(
  handler: (req: RecordedRequest) => { status: number; text?: string; errorBody?: string },
) {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk as Buffer));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model: string;
        thinking?: unknown;
        reasoning_effort?: unknown;
        tools?: unknown[];
      };
      const record: RecordedRequest = {
        authorization: req.headers.authorization,
        model: parsed.model,
        thinking: parsed.thinking,
        reasoning_effort: parsed.reasoning_effort,
        tools: parsed.tools,
      };
      requests.push(record);
      const outcome = handler(record);
      if (outcome.status >= 400) {
        res.writeHead(outcome.status, { "Content-Type": "application/json" });
        res.end(outcome.errorBody ?? JSON.stringify({ error: { message: "upstream unavailable" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const writeChunk = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      writeChunk({
        id: "chatcmpl-fallback",
        object: "chat.completion.chunk",
        model: parsed.model,
        choices: [{
          index: 0,
          delta: { role: "assistant", content: outcome.text ?? "ok" },
          finish_reason: null,
        }],
      });
      writeChunk({
        id: "chatcmpl-fallback",
        object: "chat.completion.chunk",
        model: parsed.model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}

function makeRoomPrompt(content = "现在是什么情况"): RoomPrompt {
  return {
    systemPrompt: "role:rin",
    messages: [{ role: "user", content }],
    tools: [],
    personaHash: "hash-rin",
    characterId: "rin",
    accountKey: "account-a",
    voiceKey: "v-rin",
    targetId: 1,
  };
}

test("readModelConfig and roomPublicPolicy validate and protect PA_FALLBACK_* settings", () => {
  const valid = readRoomModelConfig({
    PA_BASE_URL: "http://127.0.0.1:3425/v1",
    PA_MODEL: "group/voice-room",
    PA_API_KEY: "test-primary-secret-token-value",
    PA_FALLBACK_BASE_URL: "https://fallback-api.invalid/v1",
    PA_FALLBACK_MODEL: "deepseek-flash",
    PA_FALLBACK_API_KEY: "test-fallback-secret-token-value",
  });
  assert.equal(valid.fallbackBaseUrl, "https://fallback-api.invalid/v1");
  assert.equal(valid.fallbackModelId, "deepseek-flash");
  assert.equal(valid.fallbackApiKey, "test-fallback-secret-token-value");

  assert.throws(() => readModelConfig({
    PA_BASE_URL: "http://127.0.0.1:3425/v1",
    PA_MODEL: "group/voice-room",
    PA_API_KEY: "test-primary-secret-token-value",
    PA_FALLBACK_MODEL: "deepseek-flash",
  }), /PA_FALLBACK_BASE_URL/);

  assert.throws(() => readModelConfig({
    PA_BASE_URL: "http://127.0.0.1:3425/v1",
    PA_MODEL: "group/voice-room",
    PA_API_KEY: "test-primary-secret-token-value",
    PA_FALLBACK_BASE_URL: "https://api.example.com/v1",
    PA_FALLBACK_MODEL: "deepseek-flash",
    PA_FALLBACK_API_KEY: "test-fallback-secret-token-value",
  }), /示例占位值/);

  const settings: RoomQqSettings = {
    room: checkRoomConfig({
      roomId: "room-fallback-policy",
      groupId: "10000",
      ownerId: "10001",
      ingressAccountKey: "account-a",
      deliveryMode: "text",
      characters: [
        { id: "rin", accountKey: "account-a", selfId: "10002", name: "朝雾凛", voiceKey: "v-rin" },
        { id: "momo", accountKey: "account-b", selfId: "10003", name: "白川桃", voiceKey: "v-momo" },
      ],
    }),
    dataDir: join(tmpdir(), "voiceroom-policy-fallback"),
    port: 3011,
    apiTimeoutMs: 2000,
    execution: "worker",
    workerQueue: checkedWorkerQueue({ capacity: 16, memberLimit: null, memberWindowMs: 60_000, ttlMs: 60_000 }),
    accounts: [
      { accountKey: "account-a", token: "test-token-account-a-001", personaFile: "personas/rin.md" },
      { accountKey: "account-b", token: "test-token-account-b-002", personaFile: "personas/momo.md" },
    ],
  };
  const policy = roomPublicPolicy(settings, valid, "room.example.json");
  assert.equal(policy.permitsText("test-fallback-secret-token-value"), false);
  assert.equal(policy.permitsText("https://fallback-api.invalid/v1"), false);
  assert.equal(policy.permitsText("普通群聊内容没问题"), true);
});

test("roomLifecycleGenerator and roomWorkerVoiceTranslator fall back from primary to room-fallback-provider", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voiceroom-model-fallback-"));
  const primary = await startMockOpenAiServer(() => ({ status: 502 }));
  const fallback = await startMockOpenAiServer(req => {
    if (req.model === "deepseek-flash" && req.authorization === "Bearer fallback-secret-key" && (req.tools?.length ?? 0) > 0) {
      return { status: 200, text: "已通过备用官方路线完成回复。" };
    }
    return { status: 200, text: JSON.stringify({ kind: "reply", text: "いま予備ルートで返信したよ" }) };
  });

  try {
    const config = readRoomModelConfig({
      PA_BASE_URL: primary.baseUrl,
      PA_MODEL: "group/voice-room",
      PA_API_KEY: "primary-secret-key",
      PA_FALLBACK_BASE_URL: fallback.baseUrl,
      PA_FALLBACK_MODEL: "deepseek-flash",
      PA_FALLBACK_API_KEY: "fallback-secret-key",
      PA_THINKING: "off",
    });

    const mockWeb: RoomWebToolkit = {
      hasSearch: true,
      search: async () => [],
      fetchUrl: async () => null,
    };

    const lifecycle = roomLifecycleGenerator(config, dir);
    const answer = await lifecycle(makeRoomPrompt("帮我查一下今天的天气"), new AbortController().signal, 280, {
      web: mockWeb,
    });
    assert.deepEqual(answer, { kind: "reply", segments: ["已通过备用官方路线完成回复。"] });
    assert.equal(primary.requests.length, 1);
    assert.equal(primary.requests[0]!.model, "group/voice-room");
    assert.equal(fallback.requests.length, 1);
    assert.equal(fallback.requests[0]!.model, "deepseek-flash");
    assert.equal((fallback.requests[0]!.tools?.length ?? 0) > 0, true);
    // With the level off, the fallback route carries neither a level nor a thinking switch:
    // the old per-round disable is gone, so nothing here has to be forced off.
    assert.equal(fallback.requests[0]!.thinking, undefined);
    assert.equal(fallback.requests[0]!.reasoning_effort, undefined);

    const translator = roomWorkerVoiceTranslator(config, dir);
    const ja = await translator(makeRoomPrompt("我现在用备用线路回你了"), new AbortController().signal);
    assert.equal(ja, "いま予備ルートで返信したよ");
    assert.equal(primary.requests.length, 2);
    assert.equal(fallback.requests.length, 2);
  } finally {
    await primary.close();
    await fallback.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
