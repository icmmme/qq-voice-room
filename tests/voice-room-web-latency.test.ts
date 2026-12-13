import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseNaturalLifecycleAnswer,
  ROOM_MAX_TOOL_ROUNDS,
  roomLifecycleGenerator,
  RoomModelError,
} from "../src/voice-room/model.js";
import type { RoomPrompt } from "../src/voice-room/types.js";
import {
  createRoomWebToolkit,
  isDeepRequest,
  searchPublicWebDetailed,
  type RoomWebToolkit,
  WEB_FETCH_CACHE_TTL_MS,
  WEB_SEARCH_CACHE_TTL_MS,
  WEB_SEARCH_HEDGE_DELAY_MS,
  WEB_SEARCH_PROVIDER_TIMEOUT_MS,
} from "../src/voice-room/web.js";

type PlannedResponse =
  | { readonly kind: "tool-calls"; readonly calls: ReadonlyArray<{ id: string; name: string; arguments: string }> }
  | { readonly kind: "text"; readonly text: string };

interface RecordedChatRequest {
  readonly model: string;
  readonly thinking?: unknown;
  readonly tools?: unknown[];
}

async function startMockSseServer(queue: PlannedResponse[]) {
  const requests: RecordedChatRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk as Buffer));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RecordedChatRequest;
      requests.push(body);
      const next = queue.shift() ?? { kind: "text", text: "最后总结完事。" };
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const writeChunk = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      if (next.kind === "tool-calls") {
        writeChunk({
          id: "chatcmpl-tool",
          object: "chat.completion.chunk",
          model: body.model,
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: next.calls.map((c, idx) => ({
                index: idx,
                id: c.id,
                type: "function",
                function: { name: c.name, arguments: c.arguments },
              })),
            },
            finish_reason: null,
          }],
        });
        writeChunk({
          id: "chatcmpl-tool",
          object: "chat.completion.chunk",
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        });
      } else {
        writeChunk({
          id: "chatcmpl-text",
          object: "chat.completion.chunk",
          model: body.model,
          choices: [{
            index: 0,
            delta: { role: "assistant", content: next.text },
            finish_reason: null,
          }],
        });
        writeChunk({
          id: "chatcmpl-text",
          object: "chat.completion.chunk",
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

function makeTestPrompt(text = "分析 Redis 架构原理"): RoomPrompt {
  return {
    systemPrompt: "当前角色：小露\n测试人设",
    messages: [{
      role: "user" as const,
      content: JSON.stringify({
        currentSpeakerId: "10002",
        targetId: 1,
        visibleHistory: [{ id: 1, speakerType: "human", speakerId: "20001", ago: "刚刚", text }],
      }),
    }] as const,
    tools: Object.freeze([]) as readonly [],
    personaHash: "hash",
    characterId: "luna",
    accountKey: "account-a",
    voiceKey: "v-a",
    targetId: 1,
  };
}

test("roomLifecycleGenerator disables thinking on tool-scheduling rounds and restores it on final synthesis", async () => {
  const queue: PlannedResponse[] = [
    { kind: "tool-calls", calls: [{ id: "tc-1", name: "web_search", arguments: JSON.stringify({ query: "Redis cluster architecture" }) }] },
    { kind: "tool-calls", calls: [{ id: "tc-2", name: "web_search", arguments: JSON.stringify({ query: "Redis slot hash" }) }] },
    { kind: "tool-calls", calls: [{ id: "tc-3", name: "web_search", arguments: JSON.stringify({ query: "Redis failoverraft" }) }] },
    { kind: "text", text: "Redis 集群通过 16384 个槽位切分数据，并用 Gossip 维持拓扑一致性。" },
  ];
  const mock = await startMockSseServer(queue);
  const dir = mkdtempSync(join(tmpdir(), "qq-tool-thinking-"));
  try {
    const generate = roomLifecycleGenerator({
      baseUrl: mock.baseUrl,
      modelId: "deepseek-v4-pro",
      apiKey: "test-key",
      contextWindow: 16384,
      maxTokens: 1024,
      requestTimeoutMs: 10000,
      thinkingMode: "auto",
    }, dir);

    const web: RoomWebToolkit = {
      hasSearch: true,
      search: async q => [{ title: q, url: `https://example.com/${encodeURIComponent(q)}`, snippet: "snippet" }],
      fetchUrl: async () => null,
    };

    const answer = await generate(makeTestPrompt(), new AbortController().signal, 500, {
      deep: true,
      web,
    });
    assert.equal(answer.kind, "reply");
    assert.equal(ROOM_MAX_TOOL_ROUNDS, 3);
    assert.equal(mock.requests.length, 4);

    // Rounds 0, 1, 2 allow tool calls -> forced thinking disabled
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(mock.requests[i]!.thinking, { type: "disabled" }, `round ${i} must disable thinking`);
      assert.ok((mock.requests[i]!.tools?.length ?? 0) > 0, `round ${i} must expose tools`);
    }
    // Round 3 hits ROOM_MAX_TOOL_ROUNDS limit -> tools disabled & native deep thinking restored
    assert.equal(mock.requests[3]!.thinking, undefined, "final synthesis round must restore deep thinking");
    assert.equal(mock.requests[3]!.tools?.length ?? 0, 0);

    // Tool-free deep turn must also keep native deep thinking on round 0
    queue.push({ kind: "text", text: "无工具直出深度回答。" });
    const reqStart = mock.requests.length;
    await generate(makeTestPrompt(), new AbortController().signal, 500, { deep: true });
    assert.equal(mock.requests[reqStart]!.thinking, undefined, "tool-free deep turn must keep deep thinking");
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("searchPublicWebDetailed races hedged secondary provider after delay, aborts slow loser, and skips hedge on fast hits", async () => {
  // 1. Slow bocha triggers hedge -> fast exa wins and aborts bocha
  let bochaAborted = false;
  let exaCalls = 0;
  const fetchSlowBochaFastExa = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("bochaai.com")) {
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(new Response(JSON.stringify({
            data: { webPages: { value: [{ name: "Slow Bocha", url: "https://bocha.example.com/1", snippet: "slow" }] } },
          }), { status: 200 }));
        }, 250);
        init?.signal?.addEventListener("abort", () => {
          bochaAborted = true;
          clearTimeout(timer);
          reject(new Error("aborted"));
        }, { once: true });
      });
    }
    exaCalls += 1;
    return new Response(JSON.stringify({
      results: [{ title: "Fast Exa", url: "https://exa.example.com/1", text: "fast hedged result" }],
    }), { status: 200 });
  }) as typeof fetch;

  const hedgedRes = await searchPublicWebDetailed("hedged race", {
    bochaApiKey: "b",
    exaApiKey: "e",
    tavilyApiKey: "t",
    hedgeDelayMs: 25,
    searchTimeoutMs: 600,
    fetchImpl: fetchSlowBochaFastExa,
  });
  assert.equal(hedgedRes.status, "ok");
  assert.equal(hedgedRes.provider, "exa");
  assert.equal(hedgedRes.hits[0]!.title, "Fast Exa");
  assert.equal(exaCalls, 1);
  assert.equal(bochaAborted, true, "slow bocha request must be aborted once hedged exa wins");

  // 2. Fast bocha resolves before hedge delay -> exa is never invoked
  let secondCalled = false;
  const fetchFastBocha = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("bochaai.com")) {
      return new Response(JSON.stringify({
        data: { webPages: { value: [{ name: "Instant Bocha", url: "https://bocha.example.com/fast", snippet: "fast" }] } },
      }), { status: 200 });
    }
    secondCalled = true;
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;

  const fastRes = await searchPublicWebDetailed("fast query", {
    bochaApiKey: "b",
    exaApiKey: "e",
    hedgeDelayMs: 60,
    searchTimeoutMs: 600,
    fetchImpl: fetchFastBocha,
  });
  assert.equal(fastRes.status, "ok");
  assert.equal(fastRes.provider, "bocha");
  assert.equal(secondCalled, false);

  // 3. First two fail/timeout -> falls back sequentially to third provider (tavily)
  const fetchFailoverToThird = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("bochaai.com")) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
      });
    }
    if (url.includes("exa.ai")) {
      return new Response("exa down", { status: 502 });
    }
    return new Response(JSON.stringify({
      results: [{ title: "Tavily Fallback", url: "https://tavily.example.com/3", content: "recovered" }],
    }), { status: 200 });
  }) as typeof fetch;

  const thirdRes = await searchPublicWebDetailed("fallback query", {
    bochaApiKey: "b",
    exaApiKey: "e",
    tavilyApiKey: "t",
    hedgeDelayMs: 20,
    searchTimeoutMs: 60,
    fetchImpl: fetchFailoverToThird,
  });
  assert.equal(thirdRes.status, "ok");
  assert.equal(thirdRes.provider, "tavily");
});

test("createRoomWebToolkit caches sanitized search and fetch results with LRU eviction and TTL expiry", async () => {
  let clock = 10_000;
  let searchNetworkCalls = 0;
  let fetchNetworkCalls = 0;

  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("tavily.com")) {
      searchNetworkCalls += 1;
      return new Response(JSON.stringify({
        results: [{ title: `Hit ${searchNetworkCalls}`, url: `https://example.com/${searchNetworkCalls}`, content: "safe snippet" }],
      }), { status: 200 });
    }
    if (url.startsWith("https://r.jina.ai/")) {
      fetchNetworkCalls += 1;
      return new Response(`Title: Page ${fetchNetworkCalls}\nMarkdown Content:\nClean public documentation content line ${fetchNetworkCalls}.`.repeat(2), {
        status: 200,
        headers: { "content-type": "text/markdown" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const toolkit = createRoomWebToolkit({
    tavilyApiKey: "t",
    searchCacheTtlMs: 3000,
    searchCacheMaxEntries: 2,
    fetchCacheTtlMs: 5000,
    fetchCacheMaxEntries: 2,
    now: () => clock,
    fetchImpl: mockFetch,
    sanitizeText: text => (text.includes("PRIVATE_SECRET") ? null : text),
  });

  // Search cache hit + TTL expiration
  const r1 = await toolkit.searchDetailed!("query alpha");
  assert.equal(r1.status, "ok");
  assert.equal(searchNetworkCalls, 1);

  const r1Cached = await toolkit.search("QUERY   alpha");
  assert.equal(r1Cached.length, 1);
  assert.equal(searchNetworkCalls, 1, "normalized repeat query must hit search LRU cache");

  // LRU eviction order test (capacity=2): insert beta, touch alpha (refreshes recency), insert gamma -> beta evicted
  await toolkit.searchDetailed!("query beta");
  assert.equal(searchNetworkCalls, 2);
  await toolkit.searchDetailed!("query alpha"); // hits cache, refreshes alpha
  assert.equal(searchNetworkCalls, 2);
  await toolkit.searchDetailed!("query gamma"); // evicts beta
  assert.equal(searchNetworkCalls, 3);
  await toolkit.searchDetailed!("query alpha"); // still cached
  assert.equal(searchNetworkCalls, 3);
  await toolkit.searchDetailed!("query beta"); // evicted -> refetch
  assert.equal(searchNetworkCalls, 4);

  // Blocked queries bypass and never pollute cache
  const blocked = await toolkit.searchDetailed!("find PRIVATE_SECRET value");
  assert.equal(blocked.status, "blocked");
  assert.equal(searchNetworkCalls, 4);

  // Advance clock past searchCacheTtlMs (3000ms) -> expired
  clock += 3500;
  await toolkit.searchDetailed!("query beta");
  assert.equal(searchNetworkCalls, 5);

  // Fetch cache hit + TTL expiration
  const f1 = await toolkit.fetchUrl("https://example.com/doc", { maxChars: 2000 });
  assert.ok(f1?.content.includes("Clean public documentation content"));
  assert.equal(fetchNetworkCalls, 1);

  const f1Cached = await toolkit.fetchUrl("https://example.com/doc", { maxChars: 2000 });
  assert.equal(f1Cached?.content, f1?.content);
  assert.equal(fetchNetworkCalls, 1, "repeat fetchUrl within TTL must hit fetch LRU cache");

  clock += 6000;
  await toolkit.fetchUrl("https://example.com/doc", { maxChars: 2000 });
  assert.equal(fetchNetworkCalls, 2, "expired fetchUrl entry must refetch");
});

test("web latency constants and conservative isDeepRequest defaults match spec", () => {
  assert.equal(WEB_SEARCH_PROVIDER_TIMEOUT_MS, 5000);
  assert.equal(WEB_SEARCH_HEDGE_DELAY_MS, 1500);
  assert.equal(WEB_SEARCH_CACHE_TTL_MS, 4 * 60 * 1000);
  assert.equal(WEB_FETCH_CACHE_TTL_MS, 15 * 60 * 1000);
  assert.equal(ROOM_MAX_TOOL_ROUNDS, 3);

  assert.equal(isDeepRequest("帮我看下 https://github.com/org/repo", true), true);
  assert.equal(isDeepRequest("分析并对比这两种方案架构原理和源码实现", false), true);
  assert.equal(isDeepRequest("DeepSeek V4 最新版本号是多少", false), false);
  assert.equal(isDeepRequest("查一下今天什么日子", false), false);
});

test("parseNaturalLifecycleAnswer strips mixed DSML/tool markup and rejects pure markup leaks", () => {
  const mixed = parseNaturalLifecycleAnswer("stop", [{
    type: "text",
    text: "moeru-ai/airi 是一个用 TypeScript/Vue 做的开源虚拟主播交互容器。\n< | DSML | calls>\n< | DSML | invoke name=\"web_fetch\">\n< | DSML | parameter name=\"url\" string=\"true\">https://airi.moeru.ai/docs/en/docs/overview/</ | DSML | parameter>\n</ | DSML | invoke>\n</ | DSML | calls>",
  }], { maxSegments: 4, maxChars: 500, deep: true });
  assert.deepEqual(mixed, {
    kind: "reply",
    segments: ["moeru-ai/airi 是一个用 TypeScript/Vue 做的开源虚拟主播交互容器。"],
  });

  for (const pureLeak of [
    "<｜DSML｜calls><｜DSML｜invoke name=\"web_fetch\"><｜DSML｜parameter name=\"url\" string=\"true\">https://airi.moeru.ai/docs/en/docs/overview/</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜calls>",
    "< | DSML | calls>\n< | DSML | invoke name=\"web_fetch\">\n</ | DSML | invoke>\n</ | DSML | calls>",
    "<tool_call>{\"name\":\"web_fetch\",\"arguments\":{\"url\":\"https://example.com\"}}</tool_call>",
  ]) {
    assert.throws(
      () => parseNaturalLifecycleAnswer("stop", [{ type: "text", text: pureLeak }], {
        maxSegments: 4,
        maxChars: 500,
        deep: true,
      }),
      error => error instanceof RoomModelError && error.code === "invalid-schema",
    );
  }
});

test("roomLifecycleGenerator recovers with one clean prose retry when final round leaks pure DSML", async () => {
  const leakedDsml = "< | DSML | calls>\n< | DSML | invoke name=\"web_fetch\">\n< | DSML | parameter name=\"url\" string=\"true\">https://airi.moeru.ai/docs/en/docs/overview/</ | DSML | parameter>\n</ | DSML | invoke>\n</ | DSML | calls>";
  const queue: PlannedResponse[] = [
    { kind: "tool-calls", calls: [{ id: "tc-1", name: "web_search", arguments: JSON.stringify({ query: "moeru-ai/airi github" }) }] },
    { kind: "tool-calls", calls: [{ id: "tc-2", name: "web_fetch", arguments: JSON.stringify({ url: "https://github.com/moeru-ai/airi" }) }] },
    { kind: "tool-calls", calls: [{ id: "tc-3", name: "web_fetch", arguments: JSON.stringify({ url: "https://github.com/moeru-ai/airi/blob/main/README.md" }) }] },
    { kind: "text", text: leakedDsml },
    { kind: "text", text: "moeru-ai/airi 是开源的 AI 虚拟伙伴项目，支持跨平台桌面端与 Web 端实时语音交互。" },
  ];
  const mock = await startMockSseServer(queue);
  const dir = mkdtempSync(join(tmpdir(), "qq-dsml-recover-"));
  try {
    const generate = roomLifecycleGenerator({
      baseUrl: mock.baseUrl,
      modelId: "deepseek-v4-pro",
      apiKey: "test-key",
      contextWindow: 16384,
      maxTokens: 1024,
      requestTimeoutMs: 10000,
      thinkingMode: "auto",
    }, dir);

    const web: RoomWebToolkit = {
      hasSearch: true,
      search: async q => [{ title: q, url: "https://github.com/moeru-ai/airi", snippet: "airi overview" }],
      fetchUrl: async url => ({ kind: "github", url, title: "moeru-ai/airi", content: "README summary", truncated: false }),
    };

    const recovered = await generate(makeTestPrompt("moeru-ai/airi 看一下github这个项目"), new AbortController().signal, 500, {
      deep: true,
      web,
    });
    assert.deepEqual(recovered, {
      kind: "reply",
      segments: ["moeru-ai/airi 是开源的 AI 虚拟伙伴项目，支持跨平台桌面端与 Web 端实时语音交互。"],
    });
    assert.equal(mock.requests.length, 5);
    assert.equal(mock.requests[4]!.tools?.length ?? 0, 0);

    // If recovery round STILL leaks pure DSML, fail closed with invalid-schema instead of sending raw markup
    queue.push({ kind: "text", text: leakedDsml }, { kind: "text", text: leakedDsml });
    await assert.rejects(
      () => generate(makeTestPrompt("测试二次泄漏拦截"), new AbortController().signal, 500, { deep: true, web }),
      error => error instanceof RoomModelError && error.code === "invalid-schema",
    );
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
