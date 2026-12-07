import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readRoomModelConfig } from "../src/voice-room/qq-config.js";
import { readRoomDigestConfig } from "../src/voice-room/digest-config.js";
import {
  createDailyDigestGenerator,
  sanitizeDigestSvg,
  type DailyDigestPayload,
} from "../src/voice-room/digest-generator.js";
import { formatDigestMessages, renderDailyDigestCards } from "../src/voice-room/digest-render.js";

function samplePayload(): DailyDigestPayload {
  const artSvg = sanitizeDigestSvg(
    `<svg viewBox="0 0 680 260" width="680" height="260">
      <rect x="0" y="0" width="680" height="260" rx="10" fill="#FAF9F6"/>
      <defs>
        <radialGradient id="ballGrad" cx="34%" cy="32%" r="65%">
          <stop offset="0%" stop-color="#FFFFFF"/>
          <stop offset="32%" stop-color="#E7E5E4"/>
          <stop offset="62%" stop-color="#A8A29E"/>
          <stop offset="84%" stop-color="#44403C"/>
          <stop offset="100%" stop-color="#78716C"/>
        </radialGradient>
      </defs>
      <ellipse cx="265" cy="216" rx="110" ry="18" fill="#D6D3D1"/>
      <circle cx="220" cy="130" r="82" fill="url(#ballGrad)" stroke="#78716C" stroke-width="1.5"/>
      <path d="M90 48 L142 82" stroke="#B45309" stroke-width="2.5"/>
      <polygon points="145,84 133,83 139,74" fill="#B45309"/>
      <text x="42" y="42" font-size="13" font-weight="700" fill="#B45309">45° 主光</text>
      <circle cx="192" cy="102" r="10" fill="none" stroke="#B45309" stroke-width="1.5" stroke-dasharray="3 2"/>
      <line x1="202" y1="100" x2="365" y2="54" stroke="#78716C" stroke-width="1.2"/>
      <text x="372" y="58" font-size="13" font-weight="700" fill="#1C1917">1. 高光（镜面反射最强处）</text>
      <line x1="242" y1="120" x2="365" y2="96" stroke="#78716C" stroke-width="1.2"/>
      <text x="372" y="100" font-size="13" font-weight="700" fill="#1C1917">2. 灰面 / 中间调（固有色）</text>
      <line x1="268" y1="154" x2="365" y2="140" stroke="#B45309" stroke-width="1.5"/>
      <text x="372" y="144" font-size="13" font-weight="700" fill="#B45309">3. 明暗交界线（转折最暗带）</text>
      <line x1="258" y1="190" x2="365" y2="184" stroke="#78716C" stroke-width="1.2"/>
      <text x="372" y="188" font-size="13" font-weight="700" fill="#1C1917">4. 反光（桌面反射照亮暗部）</text>
      <line x1="335" y1="216" x2="365" y2="224" stroke="#78716C" stroke-width="1.2"/>
      <text x="372" y="228" font-size="13" font-weight="700" fill="#1C1917">5. 投影（被球体遮挡的桌面暗影）</text>
    </svg>`,
    "明暗五调子",
  ).svg;

  const uiSvg = sanitizeDigestSvg(
    `<svg viewBox="0 0 680 260" width="680" height="260">
      <rect x="0" y="0" width="680" height="260" rx="10" fill="#FAF9F6"/>
      <rect x="28" y="26" width="290" height="208" rx="8" fill="#FFFFFF" stroke="#E7E5E4" stroke-width="1.5"/>
      <text x="44" y="50" font-size="13" font-weight="700" fill="#78716C">反例：所有元素同权重（无扫描路径）</text>
      <rect x="46" y="68" width="254" height="24" rx="4" fill="#F5F5F4" stroke="#D6D3D1"/>
      <rect x="46" y="102" width="254" height="24" rx="4" fill="#F5F5F4" stroke="#D6D3D1"/>
      <rect x="46" y="136" width="254" height="24" rx="4" fill="#F5F5F4" stroke="#D6D3D1"/>
      <rect x="46" y="170" width="254" height="24" rx="4" fill="#F5F5F4" stroke="#D6D3D1"/>
      <text x="173" y="85" text-anchor="middle" font-size="12" fill="#57534E">标题 / 副标题 / 标签 / 按钮全一样大</text>
      <text x="173" y="216" text-anchor="middle" font-size="12" fill="#DC2626">视线被迫逐行从头读到尾，0.5 秒内找不到重点</text>

      <rect x="350" y="26" width="302" height="208" rx="8" fill="#FFFFFF" stroke="#1D4ED8" stroke-width="1.8"/>
      <text x="366" y="50" font-size="13" font-weight="700" fill="#1D4ED8">正例：F 型眼动与三级权重落差</text>
      <circle cx="378" cy="84" r="11" fill="#1D4ED8"/>
      <text x="378" y="89" text-anchor="middle" font-size="12" font-weight="700" fill="#FFFFFF">1</text>
      <rect x="398" y="72" width="228" height="24" rx="4" fill="#DBEAFE"/>
      <text x="408" y="88" font-size="13" font-weight="700" fill="#1E3A8A">强视觉锚点：核心指标 / 主标题</text>
      <circle cx="378" cy="128" r="11" fill="#60A5FA"/>
      <text x="378" y="133" text-anchor="middle" font-size="12" font-weight="700" fill="#FFFFFF">2</text>
      <rect x="398" y="118" width="166" height="18" rx="4" fill="#EFF6FF"/>
      <text x="408" y="131" font-size="12" fill="#1D4ED8">次级说明与关键摘要</text>
      <circle cx="378" cy="172" r="11" fill="#93C5FD"/>
      <text x="378" y="177" text-anchor="middle" font-size="12" font-weight="700" fill="#1E3A8A">3</text>
      <rect x="398" y="162" width="122" height="26" rx="6" fill="#1D4ED8"/>
      <text x="459" y="179" text-anchor="middle" font-size="12" font-weight="700" fill="#FFFFFF">主操作按钮 CTA</text>
      <path d="M378 96 L378 115 M378 140 L378 159" stroke="#1D4ED8" stroke-width="1.5" stroke-dasharray="3 2"/>
      <text x="501" y="216" text-anchor="middle" font-size="12" fill="#0F766E">0.5 秒扫完：标题 → 摘要 → 行动</text>
    </svg>`,
    "视觉层级与眼动扫视",
  ).svg;

  return {
    date: "2026-12-07",
    themeTitle: "明暗立起体积，权重带出视线",
    openingSummary: "今天用两个最底层但最容易被忽略的视觉控制术：美术里的「明暗五调子」管体积感，UI 里的「视觉层级」管第一眼先看哪。两张卡都配了对照示意图。",
    terms: [
      {
        domain: "美术设计",
        termZh: "明暗五调子",
        termEn: "Five Values of Form",
        oneLiner: "把物体受光到背光拆成五块明确明度区间，靠明暗转折而不是描边立出体积。",
        keyMetrics: [
          { value: "5 个调子", label: "高光 / 灰面 / 交界线 / 反光 / 投影" },
          { value: "反光 < 亮部", label: "暗部反光严禁亮过受光灰面" },
          { value: "90° 交界线", label: "交界线落在光线与法线垂直转折带" },
        ],
        whyItExists: "新手画阴影常整块涂黑或乱蹭渐变，物体看起来像脏纸片。五调子强迫你先锁定「明暗交界线」和「反光」，哪怕只涂两层灰也能立刻鼓起来。",
        useCases: [
          "写实素描、游戏原画起稿定光影骨架",
          "评审外包/AI 角色立绘时快速诊断为什么“看着平、像塑料”",
          "给 3D 灯光师描述面光与环境补光的亮度落差",
        ],
        exampleCaption: "正面 45° 主光打在白球上：最暗的不是最边缘，而是紧贴亮暗转折处的「明暗交界线」，边缘反而会被桌面反光微微提亮。",
        svgDiagram: artSvg,
        confusedWith: [
          { term: "环境光遮蔽（AO）", difference: "AO 只管缝隙接触处的死角暗影，不随主光方向移动；五调子强依赖主光角度。" },
          { term: "二分法（赛璐璐阴影）", difference: "二分只切亮/暗两块，五调子在此基础上再拆出高光、交界线与反光。" },
        ],
        commonMistakes: [
          "把反光画得比灰面还亮，导致暗部“跳出来”破坏整体受光面。",
          "只靠死抠轮廓线描边，却漏掉明暗交界线的软硬虚实过渡。",
        ],
        promptTemplate: "“整体光源从左上方 45° 打过来，按明暗五调子拉开黑白灰层次：明暗交界线做实做锐、暗部保留弱反光但绝对压暗于亮部灰面，投影边缘随距离柔和衰减。”",
      },
      {
        domain: "前端 UI/UX 设计",
        termZh: "视觉层级",
        termEn: "Visual Hierarchy",
        oneLiner: "通过字号、字重、对比度与留白差，强制规定用户目光在 1 秒内的第一、二、三落点。",
        keyMetrics: [
          { value: "0.5 秒扫视", label: "第一眼必先落到唯一核心锚点" },
          { value: "最多 1 个主 CTA", label: "相邻高饱和主按钮禁止互相抢戏" },
          { value: "字重 + 灰度差", label: "仅改 2px 字号无法拉开真实层级" },
        ],
        whyItExists: "用户不会从左上到右下逐字读界面，而是快速扫视。没有层级落差的信息墙会让所有元素互相抢戏，看似信息全给了，其实什么都没被看见。",
        useCases: [
          "重构密密麻麻的数据面板或设置页，决定谁该做成大数字、谁该折叠",
          "优化落地页转化率，确保主标题、利益点和主按钮 CTA 顺序清晰",
          "控制 AI 生成前端页面时，避免出现全屏同字号灰色卡片",
        ],
        exampleCaption: "右图通过字号放大、主色填充与留白隔断，把扫视路径锁定为「1 主标题 → 2 副摘要 → 3 主按钮」；左图同权重堆砌则没有视觉落点。",
        svgDiagram: uiSvg,
        confusedWith: [
          { term: "信息架构（IA）", difference: "IA 决定内容归属哪一页/哪一栏，视觉层级决定同一屏里谁先撞进眼睛。" },
          { term: "网格对齐", difference: "对齐保证界面工整有序，但全部对齐却没权重差，依然会没有主次。" },
        ],
        commonMistakes: [
          "什么都想强调，结果给三个相邻按钮全上了高饱和主色，互相抵消权重。",
          "只改字号（如 16px vs 14px）不拉字重和灰度差，层级拉不开，看着依然很平。",
        ],
        promptTemplate: "“重构这个卡片的视觉层级：只保留 1 个视觉锚点（核心数据 28px 加粗）、1 层灰色辅助说明（13px #78716C）、1 个主行动按钮；其余次要操作降为幽灵文字链，用留白代替边框分隔。”",
      },
    ],
  };
}

async function main() {
  const args = process.argv.slice(2);
  let outDir = resolve("local/digest-preview");
  let live = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--out" && args[i + 1]) {
      outDir = resolve(args[i + 1]!);
      i += 1;
    } else if (args[i] === "--live") {
      live = true;
    }
  }

  let payload: DailyDigestPayload;
  if (live) {
    const digestConfig = readRoomDigestConfig(process.env);
    const model = readRoomModelConfig(process.env);
    const generate = createDailyDigestGenerator({ config: digestConfig, fallbackModel: model });
    const today = new Date().toISOString().slice(0, 10);
    const res = await generate(
      {
        date: today,
        targetDomains: [digestConfig.domains[0]!, digestConfig.domains[1]!],
        coveredTerms: [],
      },
      AbortSignal.timeout(digestConfig.timeoutMs),
    );
    payload = res.payload;
    console.log(`Generated live preview using ${res.modelId} (${res.providerUsed}).`);
  } else {
    payload = samplePayload();
  }

  mkdirSync(outDir, { recursive: true });
  const cards = await renderDailyDigestCards(payload);
  const formatted = formatDigestMessages(payload);

  const card1Path = join(outDir, "card-1.png");
  const card2Path = join(outDir, "card-2.png");
  const textPath = join(outDir, "preview-text.txt");
  writeFileSync(card1Path, cards[0]);
  writeFileSync(card2Path, cards[1]);
  writeFileSync(
    textPath,
    [
      "=== 合并转发外：开场摘要 ===",
      formatted.openingText,
      "",
      "=== 转发节点 1：导读与定义 ===",
      formatted.introNodeText,
      "",
      "=== 转发节点 4：实战提需求 / Prompt 话术 ===",
      formatted.promptsNodeText,
      "",
    ].join("\n"),
    "utf8",
  );

  console.log(`Saved card-1 (${cards[0].length} bytes): ${card1Path}`);
  console.log(`Saved card-2 (${cards[1].length} bytes): ${card2Path}`);
  console.log(`Saved text preview: ${textPath}`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
