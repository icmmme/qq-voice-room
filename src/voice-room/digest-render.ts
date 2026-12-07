import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import satori from "satori";
import { Resvg } from "@resvg/resvg-js";
import {
  DIGEST_SVG_HEIGHT,
  DIGEST_SVG_WIDTH,
  sanitizeDigestSvg,
  type DailyDigestPayload,
  type DigestTermItem,
} from "./digest-generator.js";

const CARD_LOGICAL_WIDTH = 780;
const CARD_RETINA_WIDTH = 1560;
const DIAGRAM_RETINA_WIDTH = DIGEST_SVG_WIDTH * 2;
const FONT_FAMILY = "Noto Sans SC";

interface SatoriVNode {
  readonly type: string;
  readonly props: Record<string, unknown>;
}

type SatoriChild = SatoriVNode | string | number | false | null | undefined;

function h(
  type: string,
  props: Record<string, unknown> | null,
  ...rawChildren: SatoriChild[]
): SatoriVNode {
  const flat: (SatoriVNode | string | number)[] = [];
  for (const child of rawChildren) {
    if (child === false || child === null || child === undefined) continue;
    flat.push(child);
  }
  const children = flat.length === 0 ? undefined : flat.length === 1 ? flat[0] : flat;
  return {
    type,
    props: {
      ...(props ?? {}),
      ...(children === undefined ? {} : { children }),
    },
  };
}

export interface DigestFontSet {
  readonly regularPath: string;
  readonly boldPath: string;
  readonly regularData: Buffer;
  readonly boldData: Buffer;
}

const fontCache = new Map<string, DigestFontSet>();

function firstExistingPath(candidates: readonly (string | undefined)[]): string | undefined {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (existsSync(candidate)) return candidate;
    } catch { /* Ignore invalid path candidate. */ }
  }
  return undefined;
}

function windowsFontsDir(): string | undefined {
  if (process.platform !== "win32") return undefined;
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  return join(sysRoot, "Fonts");
}

/** Resolves and caches CJK TTF/OTF fonts for deterministic cross-platform Satori + Resvg rendering. */
export function resolveDigestFonts(options: {
  readonly regularPath?: string;
  readonly boldPath?: string;
  readonly dataDir?: string;
} = {}): DigestFontSet {
  const cacheKey = `${options.regularPath ?? ""}\0${options.boldPath ?? ""}\0${options.dataDir ?? ""}`;
  const cached = fontCache.get(cacheKey);
  if (cached) return cached;

  const winFonts = windowsFontsDir();
  const dataFonts = options.dataDir ? join(options.dataDir, "fonts") : undefined;

  const regularPath = firstExistingPath([
    options.regularPath,
    dataFonts ? join(dataFonts, "NotoSansSC-Regular.otf") : undefined,
    dataFonts ? join(dataFonts, "NotoSansSC-Regular.ttf") : undefined,
    "/opt/voiceroom/fonts/NotoSansSC-Regular.otf",
    "/opt/voiceroom/fonts/NotoSansSC-Regular.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansSC-Regular.otf",
    "/usr/share/fonts/truetype/noto/NotoSansSC-Regular.ttf",
    winFonts ? join(winFonts, "Noto Sans SC (TrueType).otf") : undefined,
    winFonts ? join(winFonts, "Deng.ttf") : undefined,
    winFonts ? join(winFonts, "simhei.ttf") : undefined,
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    winFonts ? join(winFonts, "arial.ttf") : undefined,
  ]);

  if (!regularPath) {
    throw new Error("digest-font-not-found");
  }

  const boldPath = firstExistingPath([
    options.boldPath,
    dataFonts ? join(dataFonts, "NotoSansSC-Bold.otf") : undefined,
    dataFonts ? join(dataFonts, "NotoSansSC-Bold.ttf") : undefined,
    "/opt/voiceroom/fonts/NotoSansSC-Bold.otf",
    "/opt/voiceroom/fonts/NotoSansSC-Bold.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansSC-Bold.otf",
    "/usr/share/fonts/truetype/noto/NotoSansSC-Bold.ttf",
    winFonts ? join(winFonts, "Noto Sans SC Bold (TrueType).otf") : undefined,
    winFonts ? join(winFonts, "Dengb.ttf") : undefined,
    regularPath,
  ]) ?? regularPath;

  const regularData = readFileSync(regularPath);
  const boldData = boldPath === regularPath ? regularData : readFileSync(boldPath);
  const resolved: DigestFontSet = Object.freeze({
    regularPath,
    boldPath,
    regularData,
    boldData,
  });
  fontCache.set(cacheKey, resolved);
  return resolved;
}

interface DomainTheme {
  readonly accent: string;
  readonly soft: string;
  readonly border: string;
}

function themeForDomain(domain: string): DomainTheme {
  if (domain.includes("美术")) return { accent: "#B45309", soft: "#FEF3C7", border: "#FDE68A" };
  if (domain.includes("电影") || domain.includes("编导")) return { accent: "#3730A3", soft: "#EEF2FF", border: "#C7D2FE" };
  if (domain.includes("平面")) return { accent: "#0F766E", soft: "#F0FDFA", border: "#99F6E4" };
  if (domain.includes("前端") || domain.includes("UI")) return { accent: "#1D4ED8", soft: "#EFF6FF", border: "#BFDBFE" };
  if (domain.includes("后端") || domain.includes("架构")) return { accent: "#334155", soft: "#F1F5F9", border: "#CBD5E1" };
  return { accent: "#9A3412", soft: "#FFF7ED", border: "#FED7AA" };
}

/** Rasterizes a sanitized SVG diagram via @resvg/resvg-js into a crisp 2x PNG data URI. */
export function rasterizeDiagramSvg(
  svgMarkup: string,
  fonts: DigestFontSet,
  fallbackTitle = "概念图解",
): string {
  const renderOnce = (svg: string): string => {
    const resvg = new Resvg(svg, {
      fitTo: { mode: "width", value: DIAGRAM_RETINA_WIDTH },
      background: "#FFFFFF",
      font: {
        fontFiles: fonts.boldPath === fonts.regularPath ? [fonts.regularPath] : [fonts.regularPath, fonts.boldPath],
        loadSystemFonts: false,
        defaultFontFamily: FONT_FAMILY,
        sansSerifFamily: FONT_FAMILY,
      },
    });
    const png = resvg.render().asPng();
    return `data:image/png;base64,${Buffer.from(png).toString("base64")}`;
  };

  try {
    return renderOnce(svgMarkup);
  } catch {
    const fallback = sanitizeDigestSvg("", fallbackTitle).svg;
    return renderOnce(fallback);
  }
}

function sectionHeader(num: string, title: string, accent: string): SatoriVNode {
  return h(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "10px",
        marginBottom: "10px",
      },
    },
    h(
      "span",
      {
        style: {
          fontSize: "12px",
          fontWeight: 700,
          color: accent,
          letterSpacing: "0.08em",
          backgroundColor: "#FFFFFF",
          border: "1px solid #E7E5E4",
          borderRadius: "6px",
          padding: "2px 8px",
        },
      },
      num,
    ),
    h(
      "span",
      {
        style: {
          fontSize: "16px",
          fontWeight: 700,
          color: "#1C1917",
        },
      },
      title,
    ),
  );
}

function buildTermCardVNode(
  payload: DailyDigestPayload,
  term: DigestTermItem,
  index: 0 | 1,
  diagramDataUri: string,
): SatoriVNode {
  const theme = themeForDomain(term.domain);
  const issueBadge = index === 0 ? "01 / 02" : "02 / 02";

  return h(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        width: "100%",
        boxSizing: "border-box",
        backgroundColor: "#FAF9F6",
        color: "#1C1917",
        fontFamily: FONT_FAMILY,
        padding: "36px 40px 32px 40px",
      },
    },
    // Top Accent Rule
    h("div", {
      style: {
        display: "flex",
        width: "100%",
        height: "4px",
        borderRadius: "2px",
        backgroundColor: theme.accent,
        marginBottom: "18px",
      },
    }),
    // Meta Header Row
    h(
      "div",
      {
          style: {
            display: "flex",
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
            width: "100%",
            marginBottom: "18px",
          },
      },
      h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "row",
            alignItems: "center",
            gap: "10px",
          },
        },
        h(
          "span",
          {
            style: {
              fontSize: "12px",
              fontWeight: 700,
              color: theme.accent,
              backgroundColor: theme.soft,
              border: `1px solid ${theme.border}`,
              borderRadius: "999px",
              padding: "4px 12px",
            },
          },
          term.domain,
        ),
        h(
          "span",
          {
            style: {
              fontSize: "12px",
              color: "#78716C",
            },
          },
          `${payload.date} · ${payload.themeTitle}`,
        ),
      ),
      h(
        "span",
        {
          style: {
            fontSize: "12px",
            fontWeight: 700,
            color: "#78716C",
            letterSpacing: "0.06em",
          },
        },
        issueBadge,
      ),
    ),
    // Hero Title Block
    h(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          marginBottom: "22px",
        },
      },
      h(
        "div",
        {
          style: {
            fontSize: "34px",
            fontWeight: 700,
            color: "#1C1917",
            lineHeight: 1.25,
            marginBottom: "6px",
          },
        },
        term.termZh,
      ),
      h(
        "div",
        {
          style: {
            fontSize: "15px",
            color: "#78716C",
            marginBottom: "14px",
          },
        },
        term.termEn,
      ),
      h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            width: "100%",
            boxSizing: "border-box",
            backgroundColor: "#FFFFFF",
            border: "1px solid #E7E5E4",
            borderLeft: `4px solid ${theme.accent}`,
            borderRadius: "8px",
            padding: "12px 16px",
          },
        },
        h(
          "div",
          {
            style: {
              fontSize: "16px",
              fontWeight: 700,
              color: "#292524",
              lineHeight: 1.55,
            },
          },
          term.oneLiner,
        ),
      ),
      term.keyMetrics && term.keyMetrics.length > 0
        ? h(
            "div",
            {
              style: {
                display: "flex",
                flexDirection: "row",
                gap: "10px",
                width: "100%",
                marginTop: "12px",
              },
            },
            ...term.keyMetrics.slice(0, 3).map(metric =>
              h(
                "div",
                {
                  style: {
                    flex: 1,
                    display: "flex",
                    flexDirection: "column",
                    boxSizing: "border-box",
                    backgroundColor: "#FFFFFF",
                    border: "1px solid #E7E5E4",
                    borderRadius: "8px",
                    padding: "10px 12px",
                  },
                },
                h(
                  "div",
                  {
                    style: {
                      fontSize: "15px",
                      fontWeight: 700,
                      color: theme.accent,
                      marginBottom: "2px",
                    },
                  },
                  metric.value,
                ),
                h(
                  "div",
                  {
                    style: {
                      fontSize: "12px",
                      color: "#78716C",
                      lineHeight: 1.4,
                    },
                  },
                  metric.label,
                ),
              ),
            ),
          )
        : null,
    ),
    // 01 Why it exists
    h(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          marginBottom: "20px",
        },
      },
      sectionHeader("01", "为什么存在", theme.accent),
      h(
        "div",
        {
          style: {
            width: "100%",
            fontSize: "15px",
            color: "#44403C",
            lineHeight: 1.65,
          },
        },
        term.whyItExists,
      ),
    ),
    // 02 Use cases
    h(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          marginBottom: "20px",
        },
      },
      sectionHeader("02", "使用场景", theme.accent),
      h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            gap: "8px",
          },
        },
        ...term.useCases.map(item =>
          h(
            "div",
            {
              style: {
                display: "flex",
                flexDirection: "row",
                alignItems: "flex-start",
                gap: "10px",
              },
            },
            h("div", {
              style: {
                width: "6px",
                height: "6px",
                borderRadius: "3px",
                backgroundColor: theme.accent,
                marginTop: "9px",
                flexShrink: 0,
              },
            }),
            h(
              "div",
              {
                style: {
                  fontSize: "15px",
                  color: "#44403C",
                  lineHeight: 1.6,
                  flex: 1,
                },
              },
              item,
            ),
          ),
        ),
      ),
    ),
    // 03 Diagram + verifiable example
    h(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          marginBottom: "20px",
        },
      },
      sectionHeader("03", "可核对的图解与例子", theme.accent),
      h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            width: "100%",
            boxSizing: "border-box",
            backgroundColor: "#FFFFFF",
            border: "1px solid #E7E5E4",
            borderRadius: "12px",
            padding: "12px",
          },
        },
        h("img", {
          src: diagramDataUri,
          width: 674,
          height: 258,
          style: {
            width: "100%",
            height: "258px",
            borderRadius: "8px",
          },
        }),
        h(
          "div",
          {
            style: {
              width: "100%",
              fontSize: "13px",
              color: "#57534E",
              lineHeight: 1.55,
              marginTop: "10px",
              paddingTop: "8px",
              borderTop: "1px solid #F5F5F4",
            },
          },
          term.exampleCaption,
        ),
      ),
    ),
    // 04 Confused neighbors
    h(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          marginBottom: "20px",
        },
      },
      sectionHeader("04", "易混的邻居词", theme.accent),
      h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            gap: "8px",
          },
        },
        ...term.confusedWith.map(neighbor =>
          h(
            "div",
            {
              style: {
                display: "flex",
                flexDirection: "column",
                width: "100%",
                boxSizing: "border-box",
                backgroundColor: "#FFFFFF",
                border: "1px solid #E7E5E4",
                borderRadius: "8px",
                padding: "10px 14px",
              },
            },
            h(
              "div",
              {
                style: {
                  fontSize: "14px",
                  fontWeight: 700,
                  color: "#1C1917",
                  marginBottom: "3px",
                },
              },
              `vs ${neighbor.term}`,
            ),
            h(
              "div",
              {
                style: {
                  fontSize: "14px",
                  color: "#57534E",
                  lineHeight: 1.55,
                },
              },
              neighbor.difference,
            ),
          ),
        ),
      ),
    ),
    // 05 Common mistakes
    h(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          marginBottom: "20px",
        },
      },
      sectionHeader("05", "常见错误", theme.accent),
      h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            width: "100%",
            boxSizing: "border-box",
            backgroundColor: "#FFFBEB",
            border: "1px solid #FDE68A",
            borderRadius: "10px",
            padding: "12px 16px",
            gap: "8px",
          },
        },
        ...term.commonMistakes.map(mistake =>
          h(
            "div",
            {
              style: {
                display: "flex",
                flexDirection: "row",
                alignItems: "flex-start",
                gap: "8px",
              },
            },
            h(
              "span",
              {
                style: {
                  fontSize: "14px",
                  fontWeight: 700,
                  color: "#B45309",
                },
              },
              "×",
            ),
            h(
              "div",
              {
                style: {
                  fontSize: "14px",
                  color: "#44403C",
                  lineHeight: 1.55,
                  flex: 1,
                },
              },
              mistake,
            ),
          ),
        ),
      ),
    ),
    // Footer
    h(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
          width: "100%",
          borderTop: "1px solid #E7E5E4",
          paddingTop: "12px",
        },
      },
      h(
        "span",
        {
          style: {
            fontSize: "12px",
            color: "#A8A29E",
          },
        },
        `VoiceRoom 每日技术词卡 · ${payload.date}`,
      ),
      h(
        "span",
        {
          style: {
            fontSize: "12px",
            color: "#78716C",
          },
        },
        "提需求/Prompt 话术见转发包末条文本",
      ),
    ),
  );
}

/** Renders one term card into a high-resolution (1560px wide) PNG buffer. */
export async function renderDigestTermCard(
  payload: DailyDigestPayload,
  termIndex: 0 | 1,
  fonts: DigestFontSet,
): Promise<Buffer> {
  const term = payload.terms[termIndex];
  const diagramUri = rasterizeDiagramSvg(term.svgDiagram, fonts, term.termZh);
  const vnode = buildTermCardVNode(payload, term, termIndex, diagramUri);

  const fontEntries = fonts.boldPath === fonts.regularPath
    ? [{ name: FONT_FAMILY, data: fonts.regularData, weight: 400 as const, style: "normal" as const },
       { name: FONT_FAMILY, data: fonts.regularData, weight: 700 as const, style: "normal" as const }]
    : [{ name: FONT_FAMILY, data: fonts.regularData, weight: 400 as const, style: "normal" as const },
       { name: FONT_FAMILY, data: fonts.boldData, weight: 700 as const, style: "normal" as const }];

  const satoriFn = satori as unknown as (element: SatoriVNode, options: unknown) => Promise<string>;
  const cardSvg = await satoriFn(vnode, {
    width: CARD_LOGICAL_WIDTH,
    fonts: fontEntries,
  });

  const resvg = new Resvg(cardSvg, {
    fitTo: { mode: "width", value: CARD_RETINA_WIDTH },
    background: "#FAF9F6",
    font: {
      loadSystemFonts: false,
    },
  });
  return Buffer.from(resvg.render().asPng());
}

/** Renders both daily term cards sequentially to keep memory usage bounded on small VPS hosts. */
export async function renderDailyDigestCards(
  payload: DailyDigestPayload,
  options: {
    readonly regularPath?: string;
    readonly boldPath?: string;
    readonly dataDir?: string;
  } = {},
): Promise<readonly [Buffer, Buffer]> {
  const fonts = resolveDigestFonts(options);
  const card1 = await renderDigestTermCard(payload, 0, fonts);
  const card2 = await renderDigestTermCard(payload, 1, fonts);
  return Object.freeze([card1, card2]) as readonly [Buffer, Buffer];
}

const execFileAsync = promisify(execFile);

/**
 * Renders both cards inside a short-lived Node subprocess so Satori/Resvg font and WASM heaps
 * are reclaimed immediately by the OS without blocking the main QQ event loop or inflating RSS.
 */
export async function renderDailyDigestCardsInSubprocess(
  payload: DailyDigestPayload,
  options: {
    readonly regularPath?: string;
    readonly boldPath?: string;
    readonly dataDir?: string;
    readonly timeoutMs?: number;
  } = {},
): Promise<readonly [Buffer, Buffer]> {
  const workDir = mkdtempSync(join(tmpdir(), "voiceroom-digest-render-"));
  try {
    const jobPath = join(workDir, "job.json");
    const out1Path = join(workDir, "card-1.png");
    const out2Path = join(workDir, "card-2.png");
    writeFileSync(
      jobPath,
      JSON.stringify({
        payload,
        regularPath: options.regularPath,
        boldPath: options.boldPath,
        dataDir: options.dataDir,
      }),
      "utf8",
    );
    const workerPath = fileURLToPath(new URL("./digest-render-worker.js", import.meta.url));
    await execFileAsync(process.execPath, [workerPath, jobPath, out1Path, out2Path], {
      timeout: options.timeoutMs ?? 60_000,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    });
    return Object.freeze([readFileSync(out1Path), readFileSync(out2Path)]) as readonly [Buffer, Buffer];
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch { /* Best-effort temp cleanup. */ }
  }
}

/** Formats the outside opening summary and inside forward-bundle text nodes for QQ delivery. */
export function formatDigestMessages(payload: DailyDigestPayload): {
  readonly openingText: string;
  readonly introNodeText: string;
  readonly promptsNodeText: string;
} {
  const [t1, t2] = payload.terms;
  const openingText = [
    `今日技术词卡（${payload.date}）｜${payload.themeTitle}`,
    `1. ${t1.termZh}（${t1.domain}）`,
    `2. ${t2.termZh}（${t2.domain}）`,
    payload.openingSummary,
  ].join("\n");

  const introNodeText = [
    `【${payload.date} 每日两词｜${payload.themeTitle}】`,
    "",
    `① ${t1.termZh}（${t1.termEn}）· ${t1.domain}`,
    `一句话：${t1.oneLiner}`,
    "",
    `② ${t2.termZh}（${t2.termEn}）· ${t2.domain}`,
    `一句话：${t2.oneLiner}`,
  ].join("\n");

  const promptsNodeText = [
    "【可以直接复制使用的提需求 / Prompt 话术】",
    "",
    `① ${t1.termZh}：`,
    t1.promptTemplate,
    "",
    `② ${t2.termZh}：`,
    t2.promptTemplate,
  ].join("\n");

  return { openingText, introNodeText, promptsNodeText };
}
