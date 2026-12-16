import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readModelConfig } from "../src/config.js";
import { checkRoomConfig } from "../src/voice-room/config.js";
import { readModelUsage, roomLifecycleGenerator, type RoomModelUsage } from "../src/voice-room/model.js";
import { RoomStore } from "../src/voice-room/store.js";
import type { RoomPrompt } from "../src/voice-room/types.js";

interface UsageShape {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly prompt_tokens_details?: { cached_tokens?: number };
  readonly completion_tokens_details?: { reasoning_tokens?: number };
}

/** An OpenAI-compatible SSE server that reports `usage` on the final chunk. */
async function startUsageServer(text: string, usage: UsageShape) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk as Buffer));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const writeChunk = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      writeChunk({
        id: "chatcmpl-usage",
        object: "chat.completion.chunk",
        model: parsed.model,
        choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
      });
      writeChunk({
        id: "chatcmpl-usage",
        object: "chat.completion.chunk",
        model: parsed.model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage,
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}

function makeRoomPrompt(content = "用量测试"): RoomPrompt {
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

function roomConfig() {
  return checkRoomConfig({
    roomId: "model-usage",
    groupId: "10000",
    ownerId: "10001",
    ingressAccountKey: "account-a",
    deliveryMode: "text",
    characters: [
      { id: "rin", accountKey: "account-a", selfId: "10002", name: "朝雾凛", voiceKey: "v-rin" },
      { id: "momo", accountKey: "account-b", selfId: "10003", name: "白川桃", voiceKey: "v-momo" },
    ],
  });
}

test("readModelUsage keeps what the provider reported and zeroes what it did not", () => {
  const reported = readModelUsage("room-provider", "group/voice-room", {
    role: "assistant",
    usage: { input: 1200, output: 340, cacheRead: 900, cacheWrite: 0, reasoning: 80 },
  } as never);
  assert.deepEqual({ ...reported }, {
    provider: "room-provider", model: "group/voice-room",
    input: 1200, output: 340, cacheRead: 900, cacheWrite: 0, reasoning: 80,
  });

  // A provider that reports nothing, or reports garbage, must not produce a negative or fractional row.
  const silent = readModelUsage("room-provider", "m", { role: "assistant" } as never);
  assert.deepEqual({ ...silent }, {
    provider: "room-provider", model: "m", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
  });
  const garbage = readModelUsage("room-provider", "m", {
    role: "assistant", usage: { input: -5, output: Number.NaN, cacheRead: 1.6 },
  } as never);
  assert.equal(garbage.input, 0);
  assert.equal(garbage.output, 0);
  assert.equal(garbage.cacheRead, 2, "a fractional count is rounded to a whole token");
});

test("roomLifecycleGenerator reports each round's usage under the route that answered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voiceroom-model-usage-"));
  const server = await startUsageServer("用量已记录。", {
    prompt_tokens: 1500,
    completion_tokens: 260,
    prompt_tokens_details: { cached_tokens: 1024 },
    completion_tokens_details: { reasoning_tokens: 64 },
  });
  try {
    const config = readModelConfig({
      PA_BASE_URL: server.baseUrl,
      PA_MODEL: "group/voice-room",
      PA_API_KEY: "primary-secret-key",
      PA_THINKING: "auto",
    });
    const seen: RoomModelUsage[] = [];
    const generate = roomLifecycleGenerator(config, dir);
    const answer = await generate(makeRoomPrompt(), new AbortController().signal, 280, {
      onUsage: usage => { seen.push(usage); },
    });
    assert.deepEqual(answer, { kind: "reply", segments: ["用量已记录。"] });
    assert.equal(seen.length, 1, "one completed call reports once");
    assert.equal(seen[0]!.model, "group/voice-room");
    assert.ok(seen[0]!.input > 0, "the input side is captured, not only the output");
    assert.ok(seen[0]!.output > 0);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recordModelUsage adds per model and day without charging one route to another", t => {
  const root = mkdtempSync(join(tmpdir(), "voiceroom-usage-ledger-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new RoomStore(join(root, "room.sqlite"), roomConfig(), { lifecycle: "connection" });
  const day = Date.parse("2026-12-17T04:00:00Z");

  store.recordModelUsage({ provider: "room-provider", model: "group/voice-room", input: 1000, output: 200, cacheRead: 800, cacheWrite: 0, reasoning: 50 }, day);
  store.recordModelUsage({ provider: "room-provider", model: "group/voice-room", input: 500, output: 100, cacheRead: 400, cacheWrite: 0, reasoning: 20 }, day);
  store.recordModelUsage({ provider: "room-fallback-provider", model: "deepseek-flash", input: 300, output: 60, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, day);
  // A route that reported nothing still counts as a call.
  store.recordModelUsage({ provider: "room-vision-provider", model: "vision-model", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, day);

  const rows = store.modelUsageSince(day);
  assert.equal(rows.length, 3, "one row per provider and model");
  const primary = rows.find(row => row.model === "group/voice-room")!;
  assert.equal(primary.calls, 2);
  assert.equal(primary.inputTokens, 1500);
  assert.equal(primary.outputTokens, 300);
  assert.equal(primary.cacheReadTokens, 1200);
  assert.equal(primary.reasoningTokens, 70);
  const fallback = rows.find(row => row.model === "deepseek-flash")!;
  assert.equal(fallback.calls, 1);
  assert.equal(fallback.inputTokens, 300, "the fallback route is not charged to the primary");
  const vision = rows.find(row => row.model === "vision-model")!;
  assert.equal(vision.calls, 1);
  assert.equal(vision.inputTokens, 0);

  // A different day is a different row.
  const nextDay = day + 86_400_000;
  store.recordModelUsage({ provider: "room-provider", model: "group/voice-room", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, nextDay);
  assert.equal(store.modelUsageSince(day).length, 4);
  assert.equal(store.modelUsageSince(nextDay).length, 1);

  assert.throws(() => store.recordModelUsage({ provider: "", model: "m", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, day), /room-usage-invalid/);
  assert.throws(() => store.recordModelUsage({ provider: "p", model: "m", input: -1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, day), /room-usage-invalid/);
  assert.throws(() => store.recordModelUsage({ provider: "p", model: "m", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, -1), /room-usage-invalid/);
  store.close();
});
