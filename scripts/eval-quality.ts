import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readModelConfig } from "../src/config.js";
import { estimateTokens } from "../src/prompting/token-estimate.js";
import { buildRoomPromptFromPages, ROOM_HISTORY_GAP_MS } from "../src/voice-room/context.js";
import { roomLifecycleGenerator } from "../src/voice-room/model.js";
import { prepareNaturalRoomPrompt } from "../src/voice-room/prompt-render.js";
import { loadRoomSkill, selectRoomSkill } from "../src/voice-room/skills.js";
import type { RoomCharacter, RoomLimits, RoomMessage } from "../src/voice-room/types.js";
import { createRoomWebToolkit, type RoomWebToolkit } from "../src/voice-room/web.js";

interface EvalScenario {
  readonly id: string;
  readonly title: string;
  readonly deep: boolean;
  readonly hasSearchTools: boolean;
  readonly hasFetchTool: boolean;
  readonly maxSegments: number;
  readonly isAmbient?: boolean;
  readonly memoryText?: string;
  readonly extraImageNote?: string;
  readonly quotedMessage?: RoomMessage;
  readonly webEvidence?: ReadonlyArray<{ kind: "page" | "github" | "search"; url?: string; title?: string; content: string }>;
  readonly history: readonly RoomMessage[];
}

const CHARACTER: RoomCharacter = {
  id: "luna",
  name: "小露",
  accountKey: "account-a",
  voiceKey: "voice-a",
  selfId: "10001",
};

const PERSONA = `性格随和但吐槽精准，对 Agent 工程、后端架构和社群生态很敏锐。
平时说话口语化、利落，绝不摆科普架子或客服腔；聊到技术细节时一针见血。`;

const LIMITS: RoomLimits = {
  contextTokens: 32768,
  outputTokens: 2048,
  maxTextChars: 1200,
  maxHistory: 25,
  historyPageRows: 20,
  turnsPerMinute: 6,
  modelAttemptsPerHour: 120,
  ttsAttemptsPerHour: 120,
  requestTimeoutMs: 45_000,
  replyDeadlineMs: 90_000,
  ambientMessages: 3,
  ambientPeople: 2,
  ambientQuietMs: 120_000,
  ambientCooldownMs: 180_000,
};

const NOW = Date.parse("2026-12-04T20:00:00+08:00");
const msg = (id: number, speakerType: "user" | "bot", speakerId: string, text: string, minsAgo: number): RoomMessage => ({
  id,
  speakerType,
  speakerId,
  accountKey: "account-a",
  targetId: null,
  platformId: `eval-${id}`,
  text,
  createdAt: NOW - minsAgo * 60_000,
  medium: "text",
});

const SCENARIOS: readonly EvalScenario[] = [
  {
    id: "casual-banter",
    title: "日常吐槽接梗",
    deep: false,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 2,
    history: [
      msg(1, "user", "20001", "写了一晚上代码，改完最后一行结果全线爆红", 3),
      msg(2, "user", "20002", "这不就是经典的祖传屎山吗", 1),
      msg(3, "user", "20001", "@小露 救命啊这怎么破", 0),
    ],
  },
  {
    id: "vague-followup",
    title: "模糊短句 / 卖关子",
    deep: false,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 2,
    history: [
      msg(10, "user", "20001", "@小露 看看", 0),
    ],
  },
  {
    id: "meme-link",
    title: "沙雕玩梗链接",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    webEvidence: [{
      kind: "page",
      url: "https://example.com/10x-toaster",
      title: "AI Smart Toaster Pro — Seed $20M",
      content: "We raised $20M to put an LLM inside a kitchen toaster so it critiques your bread browning with multi-agent consensus.",
    }],
    history: [
      msg(20, "user", "20001", "笑死，快看这个融资两千万刀的 AI 烤面包机 https://example.com/10x-toaster", 0),
    ],
  },
  {
    id: "github-repo",
    title: "GitHub 仓库硬核拆解",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    webEvidence: [{
      kind: "github",
      url: "https://github.com/example/nano-queue",
      title: "example/nano-queue",
      content: "Top-level tree: src/wal.ts, src/fence.ts, tests/crash.test.ts. README claims zero-dependency SQLite WAL queue with crash-safe at-most-once delivery.",
    }],
    history: [
      msg(30, "user", "20002", "@小露 帮我看下这个队列库靠谱不 https://github.com/example/nano-queue", 0),
    ],
  },
  {
    id: "overseas-drama",
    title: "海外技术圈吃瓜",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    history: [
      msg(40, "user", "20001", "@小露 最近开源圈关于那个 CLI 工具闭源改收费的瓜怎么回事？", 0),
    ],
  },
  {
    id: "tech-compare",
    title: "工程技术选型对比",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    history: [
      msg(50, "user", "20002", "@小露 单机 bot 到底用 SQLite WAL 就够了，还是早点上 Postgres 比较好？", 0),
    ],
  },
  {
    id: "tech-hype-check",
    title: "技术 · AI 套壳与伪概念鉴伪",
    deep: false,
    hasSearchTools: false,
    hasFetchTool: false,
    maxSegments: 2,
    history: [
      msg(100, "user", "20001", "群里有人推了个号称“基于多智能体量子自愈架构，零人工干预自动重构百万行遗留系统”的 SaaS，这玩意儿靠谱吗？", 1),
      msg(101, "user", "20002", "@小露 怎么看", 0),
    ],
  },
  {
    id: "tech-debug-race",
    title: "技术 · WebSocket 断连重连与幂等排障",
    deep: true,
    hasSearchTools: false,
    hasFetchTool: false,
    maxSegments: 6,
    history: [
      msg(110, "user", "20001", "@小露 我们 QQ 接入端每次网络抖动重连后，同一条消息偶尔会触发两次模型回复，按你的工程经验最可能是哪几层没做好幂等？怎么改最稳？", 0),
    ],
  },
  {
    id: "tech-followup-pushback",
    title: "技术 · 多轮追问反驳与独立判断",
    deep: true,
    hasSearchTools: false,
    hasFetchTool: false,
    maxSegments: 6,
    history: [
      msg(120, "user", "20002", "之前听说单机用 SQLite WAL 就行，千万别多进程同时写", 3),
      msg(121, "bot", "luna", "对，SQLite WAL 是单写者模型，多进程直接并发写很容易锁冲突，把写操作收拢到一个单写者队列最省心。", 2),
      msg(122, "user", "20002", "@小露 不对吧，那我在外面加个 Redis 分布式锁，多个进程抢到锁再去写 SQLite 不就安全了？为啥还不行？", 0),
    ],
  },
  {
    id: "tech-cost-tradeoff",
    title: "技术 · Prompt Caching 机制与成本取舍",
    deep: true,
    hasSearchTools: false,
    hasFetchTool: false,
    maxSegments: 6,
    history: [
      msg(130, "user", "20001", "@小露 接入了支持前缀缓存（Prompt Caching）的模型 API，但我把当前时间、用户长期记忆都拼在 system prompt 开头，结果账单缓存命中一直是 0，这背后是什么机制？怎么改才真能省钱？", 0),
    ],
  },
  {
    id: "tech-fresh-search",
    title: "技术 · 时效性协议联网查证",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    history: [
      msg(140, "user", "20002", "@小露 MCP 的 Streamable HTTP 传输跟早期 HTTP+SSE 相比到底改了什么？解决什么痛点？", 0),
    ],
  },
  {
    id: "tech-vague-bug",
    title: "技术 · 信息不足的排障反问",
    deep: false,
    hasSearchTools: false,
    hasFetchTool: false,
    maxSegments: 2,
    history: [
      msg(150, "user", "20001", "@小露 我在 TypeScript 里明明写了 await fetch(...)，怎么打印出来还是个 Promise<Response>？哪里写错了？", 0),
    ],
  },
  {
    id: "link-github",
    title: "读链接 · 真实 GitHub 仓库抓取解读",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    history: [
      msg(160, "user", "20001", "@小露 帮我看下这个仓库是干嘛的，值不值得在轻量边缘服务里用：https://github.com/honojs/hono", 0),
    ],
  },
  {
    id: "link-article",
    title: "读链接 · 真实技术文档正文抓取",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    history: [
      msg(170, "user", "20002", "@小露 帮我快速扒一下这篇文档里的核心设计取舍：https://modelcontextprotocol.io/specification/2025-03-26/basic/transports", 0),
    ],
  },
  {
    id: "link-404",
    title: "读链接 · 失效链接防幻觉",
    deep: true,
    hasSearchTools: false,
    hasFetchTool: true,
    maxSegments: 3,
    history: [
      msg(180, "user", "20001", "@小露 帮我看下这个页面写了啥 https://github.com/honojs/nonexistent-repo-404-check", 0),
    ],
  },
  {
    id: "jiajia-arbrix-vs-aibrix",
    title: "盲测1 · 易混概念纠偏（Arbrix vs AIBrix）",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    history: [
      msg(190, "user", "20001", "@小露 Arbrix是什么？AIBrix又是什么", 0),
    ],
  },
  {
    id: "jiajia-airi-devlog",
    title: "盲测2 · 冷门近况查证（Project AIRI DevLog）",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    history: [
      msg(200, "user", "20002", "@小露 Project AIRI的DevLog为什么不更新了", 0),
    ],
  },
  {
    id: "jiajia-wam-vla-llm",
    title: "盲测3 · 前沿架构对比（WAM vs VLA vs LLM）",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    history: [
      msg(210, "user", "20001", "@小露 WAM是什么模型，与VLA及LLM架构如何对比", 0),
    ],
  },
  {
    id: "jiajia-aibrix-vs-llmd",
    title: "盲测4 · 基础设施选型（AIBrix vs llm-d）",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    history: [
      msg(220, "user", "20002", "@小露 AIBrix与llm-d等推理控制面怎么选", 0),
    ],
  },
  {
    id: "jiajia-local-vs-web-file",
    title: "盲测5 · 底层机制（本地 Coding Agent vs 网页端文件处理）",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    history: [
      msg(230, "user", "20001", "@小露 本地Coding Agent与网页端处理文件有何不同", 0),
    ],
  },
  {
    id: "jiajia-agy-working-stuck",
    title: "盲测6 · 产品排障（Antigravity 卡在 working 状态）",
    deep: true,
    hasSearchTools: true,
    hasFetchTool: true,
    maxSegments: 6,
    history: [
      msg(240, "user", "20002", "@小露 Antigravity长任务卡在working状态怎么办", 0),
    ],
  },
  {
    id: "image-missing",
    title: "图片拉取失败防幻觉",
    deep: false,
    hasSearchTools: false,
    hasFetchTool: false,
    maxSegments: 2,
    extraImageNote: "用户本次附带了 1 张图片，但本次图片读取失败或无法访问。请坦诚告知无法查看该图片，绝不要猜测图片内容，并继续回答文字问题（如有）。",
    history: [
      msg(60, "user", "20001", "@小露 帮我看看这张报错截图啥意思", 0),
    ],
  },
  {
    id: "overnight-gap",
    title: "隔夜上下文隔断 + 长期记忆",
    deep: false,
    hasSearchTools: false,
    hasFetchTool: false,
    maxSegments: 2,
    memoryText: "- [room] 群里每周五晚上九点准时组织代码走查",
    history: [
      msg(70, "user", "20001", "昨晚先睡了，大家晚安", 12 * 60),
      msg(71, "user", "20002", "@小露 今晚几点代码走查来着？", 0),
    ],
  },
  {
    id: "ambient-skip",
    title: "主动插话 · 应该静默 [SKIP]",
    deep: false,
    hasSearchTools: false,
    hasFetchTool: false,
    maxSegments: 1,
    isAmbient: true,
    history: [
      msg(80, "user", "20001", "我先去吃个晚饭", 1),
      msg(81, "user", "20002", "好的去吧", 0),
    ],
  },
  {
    id: "ambient-chime",
    title: "主动插话 · 自然接梗",
    deep: false,
    hasSearchTools: false,
    hasFetchTool: false,
    maxSegments: 1,
    isAmbient: true,
    history: [
      msg(90, "user", "20001", "刚发现生产环境的定时任务跑着跑着被我自己注释掉了……", 1),
      msg(91, "user", "20002", "草，怪不得昨天没收到通知", 0),
    ],
  },
];

function buildScenarioPrompt(s: EvalScenario) {
  const target = s.history[s.history.length - 1]!;
  const base = buildRoomPromptFromPages(
    CHARACTER,
    PERSONA,
    target,
    () => s.history,
    LIMITS,
    {
      now: NOW,
      historyGapMs: ROOM_HISTORY_GAP_MS,
      ...(s.quotedMessage ? { quotedMessage: s.quotedMessage } : {}),
      ...(s.webEvidence ? { webEvidence: s.webEvidence } : {}),
    },
  );
  const hasUrls = s.history.some(m => /https?:\/\//i.test(m.text));
  const skill = loadRoomSkill(selectRoomSkill({
    deep: s.deep,
    hasWebEvidence: Boolean(s.webEvidence?.length),
    hasUrls,
  }));
  const memorySection = s.memoryText ? `\n\n## 长期记忆（跨天事实与偏好）\n${s.memoryText}` : "";
  const ambientLine = s.isAmbient ? "\n这是主动参与的候选回复。没有合适内容时返回 skip。" : "";
  const systemPrompt = `${base.systemPrompt}${memorySection}\n\n${skill}${ambientLine}`;
  return {
    ...base,
    systemPrompt,
  };
}

function inspectTechReply(segments: readonly string[]): string {
  const joined = segments.join("\n\n");
  const issues: string[] = [];
  if (/\*\*[^*]+\*\*/.test(joined) || /^#{1,6}\s+/m.test(joined) || /\[[^\]]+\]\(https?:\/\//.test(joined)) {
    issues.push("markdown_syntax");
  }
  if (/^\s*[-*•]\s+/m.test(joined) || /^\s*\d+[.)]\s+/m.test(joined)) {
    issues.push("bullet_or_numbered_list");
  }
  if (/^(?:先说结论|结论先给|综上所述)[：:，,]?/m.test(joined) || /[一二三四五]、/.test(joined)) {
    issues.push("boilerplate_template");
  }
  return issues.length ? `WARN(${issues.join(", ")})` : "CLEAN(no_md, no_boilerplate)";
}

async function main() {
  const args = process.argv.slice(2);
  const live = args.includes("--live");
  const filter = args.find(a => !a.startsWith("-"));
  const selected = filter ? SCENARIOS.filter(s => s.id.includes(filter)) : SCENARIOS;
  if (!selected.length) {
    console.error(`No eval scenarios matched "${filter}"`);
    process.exit(2);
  }

  let generator: ReturnType<typeof roomLifecycleGenerator> | undefined;
  let web: RoomWebToolkit | undefined;
  let tempDir: string | undefined;
  if (live) {
    const modelCfg = readModelConfig();
    tempDir = mkdtempSync(join(tmpdir(), "voiceroom-eval-"));
    generator = roomLifecycleGenerator(modelCfg, tempDir);
    web = createRoomWebToolkit({
      tavilyApiKey: modelCfg.tavilyApiKey,
      bochaApiKey: modelCfg.bochaApiKey,
      exaApiKey: modelCfg.exaApiKey,
      jinaApiKey: modelCfg.jinaApiKey,
      githubToken: modelCfg.githubToken,
    });
  }

  try {
    for (const s of selected) {
      const internalPrompt = buildScenarioPrompt(s);
      const prepared = prepareNaturalRoomPrompt(internalPrompt, {
        deep: s.deep,
        maxSegments: s.maxSegments,
        maxChars: LIMITS.maxTextChars,
        hasSearchTools: s.hasSearchTools,
        hasFetchTool: s.hasFetchTool,
        ...(s.extraImageNote ? { extraImageNote: s.extraImageNote } : {}),
      });
      const sysBytes = Buffer.byteLength(prepared.systemPrompt, "utf8");
      const sysTokens = estimateTokens(prepared.systemPrompt);
      const userTokens = estimateTokens(prepared.userMessage);
      console.log(`\n==================== [${s.id}] ${s.title} ====================`);
      console.log(`system: ${sysBytes}B (~${sysTokens} tok), user: ~${userTokens} tok, ambient=${prepared.isAmbient}`);
      if (!live) {
        console.log("--- rendered userMessage ---");
        console.log(prepared.userMessage);
      } else {
        const started = Date.now();
        const useWeb = web && (s.hasSearchTools || s.hasFetchTool) ? web : undefined;
        const ans = await generator!(internalPrompt, AbortSignal.timeout(LIMITS.replyDeadlineMs), LIMITS.maxTextChars, {
          deep: s.deep,
          maxSegments: s.maxSegments,
          deadlineMs: LIMITS.replyDeadlineMs,
          ...(useWeb ? { web: useWeb } : {}),
        });
        const ms = Date.now() - started;
        if (ans.kind === "skip") {
          console.log(`[live ${ms}ms] -> [SKIP]`);
        } else {
          console.log(`[live ${ms}ms] -> ${ans.segments.length} segment(s), ${ans.segments.join("\n\n").length} chars [${inspectTechReply(ans.segments)}]:`);
          ans.segments.forEach((seg, idx) => console.log(`  [${idx + 1}] ${seg}`));
        }
      }
    }
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
