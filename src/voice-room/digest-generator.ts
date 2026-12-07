import type { ModelConfig } from "../config.js";
import type { RoomDigestConfig } from "./digest-config.js";

export const DIGEST_SVG_WIDTH = 680;
export const DIGEST_SVG_HEIGHT = 260;

export interface DigestConfusedItem {
  readonly term: string;
  readonly difference: string;
}

export interface DigestKeyMetric {
  readonly value: string;
  readonly label: string;
}

export interface DigestTermItem {
  readonly domain: string;
  readonly termZh: string;
  readonly termEn: string;
  readonly oneLiner: string;
  readonly keyMetrics: readonly DigestKeyMetric[];
  readonly whyItExists: string;
  readonly useCases: readonly string[];
  readonly exampleCaption: string;
  readonly svgDiagram: string;
  readonly confusedWith: readonly DigestConfusedItem[];
  readonly commonMistakes: readonly string[];
  readonly promptTemplate: string;
}

export interface DailyDigestPayload {
  readonly date: string;
  readonly themeTitle: string;
  readonly openingSummary: string;
  readonly terms: readonly [DigestTermItem, DigestTermItem];
}

export interface DigestGenerationContext {
  readonly date: string;
  readonly targetDomains: readonly [string, string];
  readonly coveredTerms: readonly string[];
}

export interface DigestGenerateResult {
  readonly payload: DailyDigestPayload;
  readonly providerUsed: "dedicated" | "fallback";
  readonly modelId: string;
}

export class DigestGenerationError extends Error {
  constructor(
    readonly code: "config-invalid" | "request-failed" | "invalid-payload" | "aborted",
    message: string,
  ) {
    super(message);
    this.name = "DigestGenerationError";
  }
}

const SVG_FORBIDDEN_RE = /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|<image\b|javascript:|\son[a-z]+\s*=|https?:\/\/|data:/i;
const STANDARD_SVG_XMLNS_RE = /\bxmlns(?::xlink)?\s*=\s*(?:"http:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink)"|'http:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink)')/gi;
const MAX_SVG_CHARS = 16_384;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildFallbackSvg(title: string): string {
  const safeTitle = escapeXml([...title.trim() || "概念图解"].slice(0, 28).join(""));
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${DIGEST_SVG_WIDTH} ${DIGEST_SVG_HEIGHT}" width="${DIGEST_SVG_WIDTH}" height="${DIGEST_SVG_HEIGHT}">`,
    `<rect x="0" y="0" width="${DIGEST_SVG_WIDTH}" height="${DIGEST_SVG_HEIGHT}" rx="12" fill="#FAF9F6"/>`,
    `<rect x="28" y="28" width="624" height="204" rx="10" fill="#FFFFFF" stroke="#E7E5E4" stroke-width="1.5" stroke-dasharray="6 4"/>`,
    `<circle cx="110" cy="130" r="36" fill="#FEF3C7" stroke="#B45309" stroke-width="2"/>`,
    `<path d="M168 130 L270 130" stroke="#78716C" stroke-width="2" stroke-dasharray="4 4"/>`,
    `<rect x="292" y="76" width="320" height="108" rx="8" fill="#F5F5F4" stroke="#D6D3D1" stroke-width="1.5"/>`,
    `<text x="110" y="135" text-anchor="middle" font-family="Noto Sans SC, sans-serif" font-size="14" font-weight="700" fill="#92400E">结构示意</text>`,
    `<text x="452" y="122" text-anchor="middle" font-family="Noto Sans SC, sans-serif" font-size="18" font-weight="700" fill="#1C1917">${safeTitle}</text>`,
    `<text x="452" y="152" text-anchor="middle" font-family="Noto Sans SC, sans-serif" font-size="13" fill="#57534E">请结合下方说明与场景对照理解核心关系</text>`,
    `</svg>`,
  ].join("");
}

/** Sanitizes and normalizes an LLM-generated SVG diagram or substitutes a safe editorial schematic. */
export function sanitizeDigestSvg(
  rawSvg: string,
  fallbackTitle: string,
): { readonly svg: string; readonly usedFallback: boolean } {
  if (typeof rawSvg !== "string") {
    return { svg: buildFallbackSvg(fallbackTitle), usedFallback: true };
  }
  const unfenced = rawSvg
    .trim()
    .replace(/^```(?:svg|xml|html)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const match = /<svg\b([^>]*)>([\s\S]*?)<\/svg>/i.exec(unfenced);
  if (!match) {
    return { svg: buildFallbackSvg(fallbackTitle), usedFallback: true };
  }
  const full = match[0];
  const checkTarget = full.replace(STANDARD_SVG_XMLNS_RE, "");
  if (!full || full.length > MAX_SVG_CHARS || SVG_FORBIDDEN_RE.test(checkTarget)) {
    return { svg: buildFallbackSvg(fallbackTitle), usedFallback: true };
  }

  let openAttrs = match[1] ?? "";
  const inner = match[2] ?? "";

  const viewBoxMatch = /\bviewBox\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(openAttrs);
  const rawViewBox = (viewBoxMatch?.[1] ?? viewBoxMatch?.[2] ?? "").trim();
  const validViewBox = /^\s*-?\d+(?:\.\d+)?[\s,]+-?\d+(?:\.\d+)?[\s,]+\d+(?:\.\d+)?[\s,]+\d+(?:\.\d+)?\s*$/.test(rawViewBox)
    ? rawViewBox.replace(/,/g, " ").replace(/\s+/g, " ")
    : `0 0 ${DIGEST_SVG_WIDTH} ${DIGEST_SVG_HEIGHT}`;

  openAttrs = openAttrs
    .replace(/\s*\b(?:width|height|viewBox|xmlns)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "")
    .trim();

  const normalizedInner = inner
    .replace(/\bfont-family\s*=\s*(?:"[^"]*"|'[^']*')/gi, 'font-family="Noto Sans SC, sans-serif"')
    .replace(/\bfont-family\s*:\s*[^;"'}]+/gi, "font-family: Noto Sans SC, sans-serif");

  const attrSuffix = openAttrs ? ` ${openAttrs}` : "";
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${validViewBox}" width="${DIGEST_SVG_WIDTH}" height="${DIGEST_SVG_HEIGHT}"${attrSuffix}>${normalizedInner}</svg>`,
    usedFallback: false,
  };
}

const SVG_GEOMETRY_ATTR_RE = /\b(points|d)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const SAFE_SVG_GEOMETRY_VALUE_RE = /^[0-9.,\s+\-MmLlHhVvCcSsQqTtAaZz]+$/;

/** Strips pure SVG geometry coordinate attributes before PII regex scanning so polygon/path coordinates never masquerade as phone/card numbers. */
function svgForPrivacyCheck(svg: string): string {
  return svg.replace(SVG_GEOMETRY_ATTR_RE, (full, attr: string, dq?: string, sq?: string) => {
    const value = dq ?? sq ?? "";
    if (value && SAFE_SVG_GEOMETRY_VALUE_RE.test(value) && !/\d{5,}/.test(value)) {
      return `${attr}=""`;
    }
    return full;
  });
}

function normalizeText(value: unknown): string {
  return typeof value === "string" ? value.normalize("NFKC").replace(/\s+/g, " ").trim() : "";
}

function clipText(value: string, maxChars: number): string {
  const chars = [...value];
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

function normalizeTermKey(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

function isPermitted(text: string, permitsText?: (text: string) => boolean): boolean {
  if (!text || text.includes("\0")) return false;
  if (!permitsText) return true;
  try {
    return permitsText(text) === true;
  } catch {
    return false;
  }
}

/** Builds system and user prompts for daily two-term digest generation. */
export function buildDigestPrompts(ctx: DigestGenerationContext): {
  readonly systemPrompt: string;
  readonly userPrompt: string;
} {
  const coveredList = ctx.coveredTerms.length > 0
    ? ctx.coveredTerms.slice(-80).join("、")
    : "（暂无已推送词汇）";

  const systemPrompt = `你是一位兼通美术设计、电影编导、平面排版、前端 UI/UX 与后端架构的资深总编。
每天从两个指定专业领域各严选 1 个**高含金量、能直接改变判断力和提需求精准度**的专业词汇，生成严格 JSON。

写作原则（在精不在多）：
1. 讲人话、直击本质：禁止空洞百科腔（不要写“随着科技发展……”“它在现代设计中至关重要”）。
2. 选题颗粒度护栏：
   - 禁止选择宽泛的教科书大词（如“色彩搭配”“用户体验”“微服务”“镜头语言”“响应式设计”“面向对象”“构图原理”等一本书都讲不完的笼统词）。
   - 必须选择颗粒度精确、可用 1 张示意图讲清、可直接拿去评审或写 AI 提示词的实战专业术语（如“切线避让”“光学对齐”“180° 轴线规则”“J-Cut / L-Cut”“乐观更新”“Singleflight 请求合并”“幂等键”“背压”等）。
3. 每个词必须让读者知道「它解决什么痛点」「在真实工作中怎么用」「怎么用这个词跟设计师/工程师/AI 精准下需求」。
4. 每个词配一张**原生 SVG 示意图**（<svg viewBox="0 0 680 260" width="680" height="260">）：
   - 只用基础矢量标签（rect, circle, ellipse, line, polyline, polygon, path, g, text, tspan, defs, marker, linearGradient, stop）。
   - 禁止 <script>, <foreignObject>, <image>, 外链 URL 或事件属性。
   - 用几何布局、对比框、箭头、高亮标尺直观展示核心原理（例如构图线、明暗区、机位轴线、眼动路径、数据流向）。
   - 所有文字保持在 x=24..656, y=24..242 ปลอดภัย边距内，字号 >= 12px，行距留足，**绝对不要让文字彼此重叠或贴边裁切**。
   - 配色克制温润（底色 #FAF9F6 或 #FFFFFF，主文字 #1C1917，辅助灰 #78716C，强调色 #B45309 / #1D4ED8 / #0F766E）。

输出格式（仅输出合法 JSON，不要附带任何解释或 Markdown 代码块）：
{
  "themeTitle": "8~22字，用一句话把两个词的底层思路串起来，如：光线怎么分块，页面怎么对齐",
  "openingSummary": "2~3句自然克制的开场导读（35~130字），点出今天两个词的名字与核心价值",
  "terms": [
    {
      "domain": "必须严格等于指定领域1",
      "termZh": "中文专业词汇名",
      "termEn": "English Technical Term",
      "oneLiner": "一句话人话定义（<=48字）",
      "keyMetrics": [
        {"value": "简短硬指标(<=12字)", "label": "一句话核对说明(<=20字)"},
        {"value": "简短硬指标2", "label": "一句话核对说明2"},
        {"value": "简短硬指标3", "label": "一句话核对说明3"}
      ],
      "whyItExists": "为什么需要这个概念，解决什么问题（<=130字）",
      "useCases": ["具体使用场景1（<=65字）", "具体使用场景2（<=65字）"],
      "exampleCaption": "结合下方SVG图的可核对具体例子说明（<=80字）",
      "svgDiagram": "<svg viewBox=\\"0 0 680 260\\" width=\\"680\\" height=\\"260\\">...</svg>",
      "confusedWith": [
        {"term": "易混邻居词1", "difference": "一句话讲清本质区别（<=55字）"},
        {"term": "易混邻居词2", "difference": "一句话讲清本质区别（<=55字）"}
      ],
      "commonMistakes": ["新手常见误区1（<=60字）", "新手常见误区2（<=60字）"],
      "promptTemplate": "向同事或 AI 提需求时如何直接用上这个词（<=140字）"
    }
  ]
}`;

  const userPrompt = [
    `日期：${ctx.date}`,
    `今日必须覆盖的两个领域（请严格按顺序生成 terms[0] 和 terms[1]）：`,
    `1. ${ctx.targetDomains[0]}`,
    `2. ${ctx.targetDomains[1]}`,
    `以下历史已推送词汇严禁重复（包括同词中英文变体）：`,
    coveredList,
  ].join("\n");

  return { systemPrompt, userPrompt };
}

function parseTermItem(
  raw: unknown,
  expectedDomain: string,
  coveredSet: ReadonlySet<string>,
  permitsText?: (text: string) => boolean,
): DigestTermItem {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DigestGenerationError("invalid-payload", "term item must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const termZh = clipText(normalizeText(obj.termZh), 40);
  const termEn = clipText(normalizeText(obj.termEn), 70);
  const oneLiner = clipText(normalizeText(obj.oneLiner), 80);
  const whyItExists = clipText(normalizeText(obj.whyItExists), 220);
  const exampleCaption = clipText(normalizeText(obj.exampleCaption), 130);
  const promptTemplate = clipText(normalizeText(obj.promptTemplate), 220);

  if (!termZh || !termEn || !oneLiner || !whyItExists || !exampleCaption || !promptTemplate) {
    throw new DigestGenerationError("invalid-payload", "missing required term text field");
  }
  if (coveredSet.has(normalizeTermKey(termZh)) || coveredSet.has(normalizeTermKey(termEn))) {
    throw new DigestGenerationError("invalid-payload", `duplicate covered term: ${termZh}`);
  }

  const rawDomain = normalizeText(obj.domain);
  const domain = rawDomain || expectedDomain;
  if (rawDomain && normalizeTermKey(rawDomain) !== normalizeTermKey(expectedDomain)) {
    throw new DigestGenerationError("invalid-payload", `unexpected domain ${rawDomain}, expected ${expectedDomain}`);
  }

  if (!Array.isArray(obj.useCases) || obj.useCases.length === 0) {
    throw new DigestGenerationError("invalid-payload", "useCases must be non-empty array");
  }
  const useCases = obj.useCases
    .map(v => clipText(normalizeText(v), 100))
    .filter(Boolean)
    .slice(0, 3);
  if (useCases.length === 0) {
    throw new DigestGenerationError("invalid-payload", "useCases empty after normalization");
  }

  if (!Array.isArray(obj.confusedWith) || obj.confusedWith.length === 0) {
    throw new DigestGenerationError("invalid-payload", "confusedWith must be non-empty array");
  }
  const confusedWith: DigestConfusedItem[] = [];
  for (const entry of obj.confusedWith.slice(0, 2)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const term = clipText(normalizeText(rec.term), 40);
    const difference = clipText(normalizeText(rec.difference), 100);
    if (term && difference) confusedWith.push({ term, difference });
  }
  if (confusedWith.length === 0) {
    throw new DigestGenerationError("invalid-payload", "confusedWith entries invalid");
  }

  if (!Array.isArray(obj.commonMistakes) || obj.commonMistakes.length === 0) {
    throw new DigestGenerationError("invalid-payload", "commonMistakes must be non-empty array");
  }
  const commonMistakes = obj.commonMistakes
    .map(v => clipText(normalizeText(v), 100))
    .filter(Boolean)
    .slice(0, 2);
  if (commonMistakes.length === 0) {
    throw new DigestGenerationError("invalid-payload", "commonMistakes empty after normalization");
  }

  const rawSvg = typeof obj.svgDiagram === "string" ? obj.svgDiagram : "";
  const sanitizedSvg = sanitizeDigestSvg(rawSvg, termZh);

  const keyMetrics: DigestKeyMetric[] = [];
  if (Array.isArray(obj.keyMetrics)) {
    for (const metric of obj.keyMetrics.slice(0, 3)) {
      if (!metric || typeof metric !== "object" || Array.isArray(metric)) continue;
      const rec = metric as Record<string, unknown>;
      const value = clipText(normalizeText(rec.value), 18);
      const label = clipText(normalizeText(rec.label), 28);
      if (value && label) keyMetrics.push(Object.freeze({ value, label }));
    }
  }

  const textsToCheck = [
    expectedDomain,
    termZh,
    termEn,
    oneLiner,
    whyItExists,
    exampleCaption,
    promptTemplate,
    svgForPrivacyCheck(sanitizedSvg.svg),
    ...keyMetrics.flatMap(m => [m.value, m.label]),
    ...useCases,
    ...confusedWith.flatMap(item => [item.term, item.difference]),
    ...commonMistakes,
  ];
  if (textsToCheck.some(t => !isPermitted(t, permitsText))) {
    throw new DigestGenerationError("invalid-payload", "term failed privacy/safety check");
  }

  return Object.freeze({
    domain: expectedDomain || domain,
    termZh,
    termEn,
    oneLiner,
    keyMetrics: Object.freeze(keyMetrics),
    whyItExists,
    useCases: Object.freeze(useCases),
    exampleCaption,
    svgDiagram: sanitizedSvg.svg,
    confusedWith: Object.freeze(confusedWith),
    commonMistakes: Object.freeze(commonMistakes),
    promptTemplate,
  });
}

/** Parses and validates the LLM JSON payload against schema, deduplication, SVG safety, and privacy bounds. */
export function parseDailyDigestPayload(
  rawText: string,
  ctx: DigestGenerationContext,
  permitsText?: (text: string) => boolean,
): DailyDigestPayload {
  if (typeof rawText !== "string" || !rawText.trim()) {
    throw new DigestGenerationError("invalid-payload", "empty model output");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonFence(rawText));
  } catch {
    throw new DigestGenerationError("invalid-payload", "model output is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DigestGenerationError("invalid-payload", "root payload must be an object");
  }
  const obj = parsed as Record<string, unknown>;
  const themeTitle = clipText(normalizeText(obj.themeTitle), 44);
  const openingSummary = clipText(normalizeText(obj.openingSummary), 220);
  if (!themeTitle || !openingSummary) {
    throw new DigestGenerationError("invalid-payload", "missing themeTitle or openingSummary");
  }
  if (!isPermitted(themeTitle, permitsText) || !isPermitted(openingSummary, permitsText)) {
    throw new DigestGenerationError("invalid-payload", "summary failed privacy/safety check");
  }
  if (!Array.isArray(obj.terms) || obj.terms.length !== 2) {
    throw new DigestGenerationError("invalid-payload", "terms must contain exactly 2 items");
  }

  const coveredSet = new Set(ctx.coveredTerms.map(normalizeTermKey));
  const term0 = parseTermItem(obj.terms[0], ctx.targetDomains[0], coveredSet, permitsText);
  const term1 = parseTermItem(obj.terms[1], ctx.targetDomains[1], coveredSet, permitsText);
  if (normalizeTermKey(term0.termZh) === normalizeTermKey(term1.termZh)
    || normalizeTermKey(term0.termEn) === normalizeTermKey(term1.termEn)) {
    throw new DigestGenerationError("invalid-payload", "two daily terms must be distinct");
  }

  return Object.freeze({
    date: ctx.date,
    themeTitle,
    openingSummary,
    terms: Object.freeze([term0, term1]) as readonly [DigestTermItem, DigestTermItem],
  });
}

function extractChatCompletionMeta(data: unknown): { readonly text: string; readonly finishReason: string } {
  if (!data || typeof data !== "object" || Array.isArray(data)) return { text: "", finishReason: "" };
  const choices = (data as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return { text: "", finishReason: "" };
  const first = choices[0] as { message?: unknown; finish_reason?: unknown } | undefined;
  const finishReason = typeof first?.finish_reason === "string" ? first.finish_reason : "";
  const message = first?.message as { content?: unknown } | undefined;
  const content = message?.content;
  if (typeof content === "string") return { text: content, finishReason };
  if (Array.isArray(content)) {
    const text = content
      .map(part => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : ""))
      .join("");
    return { text, finishReason };
  }
  return { text: "", finishReason };
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DigestGenerationError("aborted", "digest generation aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DigestGenerationError("aborted", "digest generation aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface EndpointSpec {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKey: string;
  readonly isAiStudio: boolean;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 503 || status === 502 || status === 504;
}

class EndpointHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

function summarizeAttemptFailure(error: unknown, attemptTimedOut: boolean): string {
  if (attemptTimedOut) return "timeout";
  if (error instanceof EndpointHttpError) return `http-${error.status}`;
  if (error instanceof DigestGenerationError) return error.message;
  return "network";
}

/** Creates an async digest generator with 429/503 retries, per-attempt timeout, and fallback to primary model. */
export function createDailyDigestGenerator(options: {
  readonly config: RoomDigestConfig;
  readonly fallbackModel: Pick<ModelConfig, "baseUrl" | "modelId" | "apiKey">;
  readonly permitsText?: (text: string) => boolean;
  readonly fetchImpl?: typeof fetch;
  readonly retryDelayMs?: number;
}): (ctx: DigestGenerationContext, signal: AbortSignal) => Promise<DigestGenerateResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const retryDelayMs = options.retryDelayMs ?? 3000;

  const callEndpointOnce = async (
    endpoint: EndpointSpec,
    systemPrompt: string,
    userPrompt: string,
    parentSignal: AbortSignal,
  ): Promise<string> => {
    if (parentSignal.aborted) {
      throw new DigestGenerationError("aborted", "digest generation aborted");
    }
    const controller = new AbortController();
    let timedOut = false;
    const attemptTimeoutMs = endpoint.isAiStudio
      ? Math.min(options.config.timeoutMs, 75_000)
      : options.config.timeoutMs;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("digest-attempt-timeout"));
    }, attemptTimeoutMs);
    const onParentAbort = () => controller.abort(parentSignal.reason);
    parentSignal.addEventListener("abort", onParentAbort, { once: true });

    try {
      const body: Record<string, unknown> = {
        model: endpoint.modelId,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        temperature: 0.7,
        max_tokens: endpoint.isAiStudio ? 16384 : 8192,
        response_format: { type: "json_object" },
      };
      if (endpoint.isAiStudio && options.config.thinkingEffort !== "off") {
        body.reasoning_effort = options.config.thinkingEffort;
      } else if (!endpoint.isAiStudio && /^(?:deepseek-flash|deepseek-v4-pro|deepseek-(?:chat|v3|v4))/i.test(endpoint.modelId)) {
        body.thinking = { type: "disabled" };
      }

      const res = await fetchFn(`${endpoint.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${endpoint.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new EndpointHttpError(res.status);
      }
      const json = await res.json();
      const { text, finishReason } = extractChatCompletionMeta(json);
      if (!text.trim()) {
        throw new DigestGenerationError("invalid-payload", `empty-content(${finishReason || "unknown"})`);
      }
      return text;
    } catch (error) {
      if (parentSignal.aborted) {
        throw new DigestGenerationError("aborted", "digest generation aborted");
      }
      if (timedOut) {
        throw new DigestGenerationError("request-failed", "timeout");
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  };

  return async (ctx: DigestGenerationContext, signal: AbortSignal): Promise<DigestGenerateResult> => {
    if (signal.aborted) {
      throw new DigestGenerationError("aborted", "digest generation aborted");
    }
    const { systemPrompt, userPrompt } = buildDigestPrompts(ctx);
    const dedicated = options.config.dedicated;
    let dedicatedFailureTag: string | undefined;

    if (dedicated) {
      const spec: EndpointSpec = {
        ...dedicated,
        isAiStudio: new URL(dedicated.baseUrl).hostname === "generativelanguage.googleapis.com",
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const raw = await callEndpointOnce(spec, systemPrompt, userPrompt, signal);
          const payload = parseDailyDigestPayload(raw, ctx, options.permitsText);
          return { payload, providerUsed: "dedicated", modelId: spec.modelId };
        } catch (error) {
          if (signal.aborted) {
            throw new DigestGenerationError("aborted", "digest generation aborted");
          }
          const timedOut = error instanceof DigestGenerationError && error.message === "timeout";
          dedicatedFailureTag = summarizeAttemptFailure(error, timedOut);
          const shouldRetry = attempt === 0 && (
            timedOut
            || (error instanceof EndpointHttpError && isRetryableStatus(error.status))
            || (!(error instanceof EndpointHttpError) && !(error instanceof DigestGenerationError))
          );
          if (shouldRetry) {
            await abortableDelay(retryDelayMs, signal);
            continue;
          }
          break;
        }
      }
    }

    const fallbackSpec: EndpointSpec = {
      baseUrl: options.fallbackModel.baseUrl.replace(/\/$/, ""),
      modelId: options.fallbackModel.modelId,
      apiKey: options.fallbackModel.apiKey,
      isAiStudio: false,
    };
    try {
      const raw = await callEndpointOnce(fallbackSpec, systemPrompt, userPrompt, signal);
      const payload = parseDailyDigestPayload(raw, ctx, options.permitsText);
      return { payload, providerUsed: "fallback", modelId: fallbackSpec.modelId };
    } catch (error) {
      if (signal.aborted) {
        throw new DigestGenerationError("aborted", "digest generation aborted");
      }
      const timedOut = error instanceof DigestGenerationError && error.message === "timeout";
      const fallbackTag = summarizeAttemptFailure(error, timedOut);
      const reason = dedicatedFailureTag
        ? `dedicated=${dedicatedFailureTag}; fallback=${fallbackTag}`
        : fallbackTag;
      if (error instanceof DigestGenerationError) {
        throw new DigestGenerationError(error.code, reason);
      }
      throw new DigestGenerationError("request-failed", reason);
    }
  };
}
