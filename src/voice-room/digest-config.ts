export const DEFAULT_DIGEST_DOMAINS = Object.freeze([
  "美术设计",
  "电影编导",
  "平面设计",
  "前端 UI/UX 设计",
  "后端架构设计",
] as const);

export const DEFAULT_AI_STUDIO_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
export const DEFAULT_DIGEST_MODEL_ID = "gemini-4-hydrogen";

export type DigestThinkingEffort = "off" | "low" | "medium" | "high";

export interface DedicatedDigestModelConfig {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKey: string;
}

export interface RoomDigestConfig {
  readonly enabled: boolean;
  readonly autoGenerate: boolean;
  readonly hour: number;
  readonly minute: number;
  readonly timeZone: string;
  readonly domains: readonly string[];
  readonly timeoutMs: number;
  readonly thinkingEffort: DigestThinkingEffort;
  readonly dedicated?: DedicatedDigestModelConfig;
  readonly fontRegularPath?: string;
  readonly fontBoldPath?: string;
}

function parseOptionalBoolean(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  throw new Error(`${name} 只能填写 true 或 false。`);
}

function parseIntRange(raw: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} 必须是 ${min}..${max} 之间的整数。`);
  }
  return n;
}

function validateDigestBaseUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("DIGEST_BASE_URL 格式无效。");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash
    || (url.protocol !== "https:" && !(url.protocol === "http:" && local))) {
    throw new Error("DIGEST_BASE_URL 请使用 HTTPS 地址（本机调试可用 HTTP），且不要内嵌凭据或参数。");
  }
  if (/\/(chat\/completions|responses)\/?$/.test(url.pathname)) {
    throw new Error("DIGEST_BASE_URL 应填写 API 基址，不要带 /chat/completions 或 /responses。");
  }
  return rawUrl.replace(/\/$/, "");
}

function validateTimeZone(raw: string | undefined): string {
  const tz = raw?.trim() || "Asia/Shanghai";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date(0));
  } catch {
    throw new Error("DIGEST_TIMEZONE 不是有效的 IANA 时区名称。");
  }
  return tz;
}

function parseDomains(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim() === "") return DEFAULT_DIGEST_DOMAINS;
  const list: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[,，、\r\n]+/)) {
    const item = part.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    list.push(item);
  }
  if (list.length < 2) {
    throw new Error("DIGEST_DOMAINS 至少需要 2 个不重复的非空领域。");
  }
  return Object.freeze(list);
}

function parseThinkingEffort(raw: string | undefined): DigestThinkingEffort {
  if (raw === undefined || raw.trim() === "") return "low";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "off" || normalized === "low" || normalized === "medium" || normalized === "high") {
    return normalized;
  }
  throw new Error("DIGEST_THINKING 仅支持 off、low、medium 或 high。");
}

function readOptionalApiKey(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (/replace|your-|example/i.test(trimmed)) return undefined;
  return trimmed;
}

/** Reads optional daily technical-term digest configuration from environment variables. */
export function readRoomDigestConfig(env: NodeJS.ProcessEnv = process.env): RoomDigestConfig {
  const explicitEnabled = parseOptionalBoolean(env.DIGEST_ENABLED, "DIGEST_ENABLED");
  const apiKey = readOptionalApiKey(env.DIGEST_API_KEY);
  const rawBaseUrl = env.DIGEST_BASE_URL?.trim() || undefined;
  const rawModel = env.DIGEST_MODEL?.trim() || undefined;

  if (rawBaseUrl && !apiKey) {
    throw new Error("配置了 DIGEST_BASE_URL 时必须同时提供有效的 DIGEST_API_KEY。");
  }
  if (rawBaseUrl && /example\.com/i.test(rawBaseUrl)) {
    throw new Error("DIGEST_BASE_URL 仍是示例占位值；暂不使用时请留空。");
  }

  let dedicated: DedicatedDigestModelConfig | undefined;
  if (apiKey) {
    const baseUrl = validateDigestBaseUrl(rawBaseUrl ?? DEFAULT_AI_STUDIO_BASE_URL);
    const modelId = rawModel && !/your-model/i.test(rawModel) ? rawModel : DEFAULT_DIGEST_MODEL_ID;
    dedicated = Object.freeze({ baseUrl, modelId, apiKey });
  }

  const enabled = explicitEnabled ?? Boolean(dedicated);
  const autoGenerate = parseOptionalBoolean(env.DIGEST_AUTO_GENERATE, "DIGEST_AUTO_GENERATE") ?? true;
  const hour = parseIntRange(env.DIGEST_HOUR, 8, 0, 23, "DIGEST_HOUR");
  const minute = parseIntRange(env.DIGEST_MINUTE, 0, 0, 59, "DIGEST_MINUTE");
  const timeZone = validateTimeZone(env.DIGEST_TIMEZONE);
  const domains = parseDomains(env.DIGEST_DOMAINS);
  const timeoutMs = parseIntRange(env.DIGEST_TIMEOUT_MS, 120_000, 10_000, 300_000, "DIGEST_TIMEOUT_MS");
  const thinkingEffort = parseThinkingEffort(env.DIGEST_THINKING);
  const fontRegularPath = env.DIGEST_FONT_REGULAR?.trim() || undefined;
  const fontBoldPath = env.DIGEST_FONT_BOLD?.trim() || undefined;

  return Object.freeze({
    enabled,
    autoGenerate,
    hour,
    minute,
    timeZone,
    domains,
    timeoutMs,
    thinkingEffort,
    ...(dedicated ? { dedicated } : {}),
    ...(fontRegularPath ? { fontRegularPath } : {}),
    ...(fontBoldPath ? { fontBoldPath } : {}),
  });
}
