import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseNaturalLifecycleAnswer,
  ROOM_MAX_TOOL_CALLS,
  ROOM_MAX_TOOL_ROUNDS,
  roomLifecycleGenerator,
  RoomModelError,
  settleStoppedTurnAnswer,
  TOOL_LIMIT_FALLBACK_BODY,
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
  readonly reasoning_effort?: unknown;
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

test("roomLifecycleGenerator sends the configured reasoning level on every round and counts the tool budget by call", async () => {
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
      thinkingMode: "off",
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
    assert.equal(mock.requests.length, 4);

    // Three calls are under the budget, so every round still offers tools: the budget is
    // counted in calls, and three calls leave room to spare.
    for (let i = 0; i < 3; i++) {
      assert.equal(mock.requests[i]!.thinking, undefined, `round ${i} sends no thinking field when the level is off`);
      assert.equal(mock.requests[i]!.reasoning_effort, undefined, `round ${i} sends no level when it is off`);
      assert.ok((mock.requests[i]!.tools?.length ?? 0) > 0, `round ${i} must expose tools`);
    }
    // The last round answered without asking for a tool, so it carries no tools either.
    assert.equal(mock.requests[3]!.thinking, undefined);
    assert.equal(mock.requests[3]!.reasoning_effort, undefined);

    // A tool-free deep turn asks for the same level on round 0.
    queue.push({ kind: "text", text: "无工具直出深度回答。" });
    const reqStart = mock.requests.length;
    await generate(makeTestPrompt(), new AbortController().signal, 500, { deep: true });
    assert.equal(mock.requests[reqStart]!.reasoning_effort, undefined);

    // With a level configured, every round carries it.
    const leveled = roomLifecycleGenerator({
      baseUrl: mock.baseUrl,
      modelId: "deepseek-v4-pro",
      apiKey: "test-key",
      contextWindow: 16384,
      maxTokens: 1024,
      requestTimeoutMs: 10000,
      thinkingMode: "high",
    }, dir);
    queue.push({ kind: "tool-calls", calls: [{ id: "tc-9", name: "web_search", arguments: JSON.stringify({ query: "Redis sentinel" }) }] });
    queue.push({ kind: "text", text: "哨兵模式用多数派投票决定主节点失效。" });
    const leveledStart = mock.requests.length;
    await leveled(makeTestPrompt(), new AbortController().signal, 500, { deep: true, web });
    assert.ok(mock.requests.length > leveledStart, "the leveled turn reached the provider");
    for (const request of mock.requests.slice(leveledStart)) {
      assert.equal(request.reasoning_effort, "high", "every round asks for the configured level");
    }
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a turn that spends its whole tool budget answers from what it has, with no raw lookup in the group", async () => {
  const queue: PlannedResponse[] = [];
  // Every round asks for one more lookup, so the call budget is what ends the turn.
  for (let index = 0; index < ROOM_MAX_TOOL_CALLS; index += 1) {
    queue.push({ kind: "tool-calls", calls: [{ id: `tc-${index}`, name: "web_search", arguments: JSON.stringify({ query: `Redis topic ${index}` }) }] });
  }
  const paragraphs = ["Redis 集群把键空间分成 16384 个槽位。", "槽位分配给不同的节点。", "扩容时迁移槽位即可。"];
  queue.push({ kind: "text", text: [...paragraphs, "工具调用已达上限。"].join("\n\n") });
  const mock = await startMockSseServer(queue);
  const dir = mkdtempSync(join(tmpdir(), "qq-tool-budget-"));
  let metrics: Record<string, number> = {};
  try {
    const generate = roomLifecycleGenerator({
      baseUrl: mock.baseUrl,
      modelId: "deepseek-v4-pro",
      apiKey: "test-key",
      contextWindow: 16384,
      maxTokens: 1024,
      requestTimeoutMs: 10000,
      thinkingMode: "off",
    }, dir, undefined, value => { metrics = value; });
    const web: RoomWebToolkit = {
      hasSearch: true,
      search: async q => [{ title: q, url: `https://example.com/${encodeURIComponent(q)}`, snippet: "snippet" }],
      fetchUrl: async () => null,
    };

    const answer = await generate(makeTestPrompt(), new AbortController().signal, 500, { deep: true, web });
    assert.equal(answer.kind, "reply");
    assert.deepEqual(answer, { kind: "reply", segments: paragraphs });
    assert.equal(metrics.toolStopped, 1);
    assert.equal(metrics.rawParagraphs, 4);
    assert.equal(metrics.replySegments, 3);
    // The round after the budget ran out still offered no tools.
    const last = mock.requests.at(-1)!;
    assert.equal(last.tools?.length ?? 0, 0, "the round past the budget offers no tools");
    assert.ok(mock.requests.filter(r => (r.tools?.length ?? 0) > 0).length <= ROOM_MAX_TOOL_CALLS,
      "a round that offers tools never exceeds the call budget");
    if (answer.kind === "reply") {
      const joined = answer.segments.join("\n");
      assert.equal(/"hits"\s*:|"status"\s*:\s*"(?:ok|empty)"/.test(joined), false, "no raw tool output reaches the group");
      assert.equal(/工具调用已达上限|搜索次数或剩余时间已到/.test(joined), false, "no talk about the cap reaches the group");
    }
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stopped answers retain normal paragraphs before delivery splitting", () => {
  const parse = (text: string) => parseNaturalLifecycleAnswer("stop", [{ type: "text", text }],
    { stopped: true, maxSegments: 6, maxChars: 500, deep: true });
  const paragraphs = ["先看这些：", "保留第一行\n保留第二行。", "最后再作判断。"];
  const expected = { kind: "reply", segments: paragraphs };
  assert.deepEqual(parse(paragraphs.join("\n\n")), expected);
  assert.deepEqual(parse(JSON.stringify({ kind: "reply", segments: paragraphs })), expected);
  assert.deepEqual(parse('{"status":"ok","content":"原始抓取内容"}'), { kind: "reply", segments: [TOOL_LIMIT_FALLBACK_BODY] });
  assert.deepEqual(parse('结论。\n\n{"hits":[]}\n\n抓取工具也有局限。'),
    { kind: "reply", segments: ["结论。", "抓取工具也有局限。"] });
  const answer = parse("首段。\n\n" + "完整的长句。".repeat(110) + "\n\n尾段。");
  assert.ok(answer.kind === "reply" && answer.segments.join("").includes("首段。") && answer.segments.at(-1)?.endsWith("尾段。"));
});

test("settleStoppedTurnAnswer keeps the model's answer and drops what a stopped turn must not send", () => {
  // A normal answer passes through untouched.
  assert.deepEqual(settleStoppedTurnAnswer(["Redis 用 16384 个槽位做分片。"]), ["Redis 用 16384 个槽位做分片。"]);
  // Raw lookup output is not an answer.
  assert.deepEqual(settleStoppedTurnAnswer(['{"query":"redis","status":"ok","hits":[{"title":"x"}]}']), [TOOL_LIMIT_FALLBACK_BODY]);
  // Talk about the cap is dropped sentence by sentence; the rest of the answer stays.
  assert.deepEqual(
    settleStoppedTurnAnswer(["Redis 用 16384 个槽位做分片。工具调用已达上限，这次没有执行。"]),
    ["Redis 用 16384 个槽位做分片。"],
  );
  // A supplement with no main answer to attach to is dropped.
  assert.deepEqual(settleStoppedTurnAnswer(["补一句：另外还有哨兵模式。"]), [TOOL_LIMIT_FALLBACK_BODY]);
  // A supplement after a real answer is kept, joined onto it.
  assert.deepEqual(
    settleStoppedTurnAnswer(["Redis 用 16384 个槽位做分片。", "补一句：另外还有哨兵模式。"]),
    ["Redis 用 16384 个槽位做分片。另外还有哨兵模式。"],
  );
  // Nothing usable at all.
  assert.deepEqual(settleStoppedTurnAnswer([]), [TOOL_LIMIT_FALLBACK_BODY]);
  assert.deepEqual(settleStoppedTurnAnswer(["   "]), [TOOL_LIMIT_FALLBACK_BODY]);
  // A sentence cut off mid-thought is not an answer.
  assert.deepEqual(settleStoppedTurnAnswer(["Redis 用 16384 个槽位，"]), [TOOL_LIMIT_FALLBACK_BODY]);
});

test("searchPublicWebDetailed races hedged secondary provider after delay, aborts slow loser, and skips hedge on fast hits", async () => {
  // 1. Slow exa triggers hedge -> fast tavily wins and aborts exa
  let exaAborted = false;
  let tavilyCalls = 0;
  const fetchSlowExaFastTavily = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("exa.ai")) {
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(new Response(JSON.stringify({
            results: [{ title: "Slow Exa", url: "https://exa.example.com/1", text: "slow" }],
          }), { status: 200 }));
        }, 250);
        init?.signal?.addEventListener("abort", () => {
          exaAborted = true;
          clearTimeout(timer);
          reject(new Error("aborted"));
        }, { once: true });
      });
    }
    tavilyCalls += 1;
    return new Response(JSON.stringify({
      results: [{ title: "Fast Tavily", url: "https://tavily.example.com/1", content: "fast hedged result" }],
    }), { status: 200 });
  }) as typeof fetch;

  const hedgedRes = await searchPublicWebDetailed("hedged race", {
    bochaApiKey: "b",
    exaApiKey: "e",
    tavilyApiKey: "t",
    hedgeDelayMs: 25,
    searchTimeoutMs: 600,
    fetchImpl: fetchSlowExaFastTavily,
  });
  assert.equal(hedgedRes.status, "ok");
  assert.equal(hedgedRes.provider, "tavily");
  assert.equal(hedgedRes.hits[0]!.title, "Fast Tavily");
  assert.equal(tavilyCalls, 1);
  assert.equal(exaAborted, true, "slow exa request must be aborted once hedged tavily wins");

  // 2. Fast exa resolves before hedge delay -> tavily is never invoked
  let secondCalled = false;
  const fetchFastExa = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("exa.ai")) {
      return new Response(JSON.stringify({
        results: [{ title: "Instant Exa", url: "https://exa.example.com/fast", text: "fast" }],
      }), { status: 200 });
    }
    secondCalled = true;
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;

  const fastRes = await searchPublicWebDetailed("fast query", {
    exaApiKey: "e",
    tavilyApiKey: "t",
    hedgeDelayMs: 60,
    searchTimeoutMs: 600,
    fetchImpl: fetchFastExa,
  });
  assert.equal(fastRes.status, "ok");
  assert.equal(fastRes.provider, "exa");
  assert.equal(secondCalled, false);

  // 3. First two (Exa + Tavily) fail/timeout -> falls back sequentially to third provider (Bocha)
  const fetchFailoverToThird = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("exa.ai")) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
      });
    }
    if (url.includes("tavily.com")) {
      return new Response("tavily down", { status: 502 });
    }
    return new Response(JSON.stringify({
      data: { webPages: { value: [{ name: "Bocha Fallback", url: "https://bocha.example.com/3", snippet: "recovered" }] } },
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
  assert.equal(thirdRes.provider, "bocha");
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
  assert.equal(ROOM_MAX_TOOL_CALLS, 8, "the tool budget is counted in calls, as the reference runtime does");
  assert.equal(ROOM_MAX_TOOL_ROUNDS, ROOM_MAX_TOOL_CALLS + 2,
    "the round cap follows the call budget, so a round cap can never end a turn that still had calls left");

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
      thinkingMode: "off",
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
