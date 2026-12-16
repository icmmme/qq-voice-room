import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type RoomProjectInfoSection = "summary" | "design" | "updates" | "models";

export const ROOM_PROJECT_REPO = "github.com/icmmme/qq-voice-room";
export const ROOM_PROJECT_REPO_URL = `https://${ROOM_PROJECT_REPO}`;

export interface RoomProjectModelSnapshot {
  readonly chatModelId: string;
  readonly thinkingMode: string;
  readonly visionMode: "dedicated" | "primary" | "disabled";
  readonly visionModelId?: string;
  readonly voiceEnabled: boolean;
  readonly voiceEngine?: string;
  readonly webSearchEnabled: boolean;
  readonly digestEnabled: boolean;
  readonly digestSchedule?: string;
  readonly digestPrimary?: string;
  readonly digestFallbackModelId?: string;
}

export interface RoomProjectCommitSummary {
  readonly date: string;
  readonly sha: string;
  readonly subject: string;
}

export interface RoomProjectReleaseManifest {
  readonly releaseId: string;
  readonly commitShort?: string;
  readonly deployedAt?: string;
  readonly recentCommits: readonly RoomProjectCommitSummary[];
}

export interface RoomProjectInfoResult {
  readonly section: RoomProjectInfoSection;
  readonly repository: string;
  readonly release: {
    readonly releaseId: string;
    readonly deployedAt?: string;
    readonly commitShort?: string;
  };
  readonly models?: RoomProjectModelSnapshot;
  readonly design?: string;
  readonly changelog?: string;
  readonly recentCommits?: readonly RoomProjectCommitSummary[];
  readonly summary: string;
}

export interface RoomProjectInfoToolkit {
  compactSummary(): string;
  query(section?: RoomProjectInfoSection): RoomProjectInfoResult;
}

export interface CreateRoomProjectInfoOptions {
  readonly models: RoomProjectModelSnapshot;
  readonly permitsText?: (text: string) => boolean;
  readonly metaDir?: string;
  readonly manifestPath?: string;
}

const MAX_META_FILE_BYTES = 32 * 1024;
const MAX_DOC_CHARS = 3000;
const SUMMARY_CHANGELOG_CHARS = 600;

interface CachedTextFile {
  readonly mtimeMs: number;
  readonly content: string;
}

function resolveProjectRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", ".."),       // src/voice-room -> repo root
    resolve(here, "..", "..", ".."), // dist/src/voice-room -> release root
  ];
  for (const candidate of candidates) {
    if (existsSync(resolve(candidate, "skills", "project-meta"))
      || existsSync(resolve(candidate, "release-manifest.json"))) {
      return candidate;
    }
  }
  return candidates.find(candidate => existsSync(resolve(candidate, "package.json"))) ?? candidates[0]!;
}

function clipText(text: string, maxChars: number): string {
  const chars = [...text.trim()];
  if (chars.length <= maxChars) return text.trim();
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

function isPermitted(text: string, permitsText?: (text: string) => boolean): boolean {
  if (typeof text !== "string" || text.includes("\0")) return false;
  if (!permitsText) return true;
  try {
    return permitsText(text) === true;
  } catch {
    return false;
  }
}

function sanitizeScalar(value: unknown, permitsText?: (text: string) => boolean, maxChars = 120): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = clipText(value.replace(/\r\n?/g, " ").replace(/\s+/g, " "), maxChars);
  if (!cleaned) return undefined;
  return isPermitted(cleaned, permitsText) ? cleaned : undefined;
}

function filterPermittedLines(raw: string, permitsText?: (text: string) => boolean): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (kept.length > 0 && kept[kept.length - 1] !== "") kept.push("");
      continue;
    }
    if (isPermitted(line, permitsText)) kept.push(line.trimEnd());
  }
  while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
  return kept.join("\n");
}

function extractTopChangelogSection(changelog: string, maxChars: number): string {
  if (!changelog) return "";
  const lines = changelog.split("\n");
  const firstHeadingIdx = lines.findIndex(line => /^##\s+/.test(line.trim()));
  if (firstHeadingIdx < 0) return clipText(changelog, maxChars);
  const collected: string[] = [lines[firstHeadingIdx]!];
  for (let i = firstHeadingIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^##\s+/.test(line.trim()) && collected.length > 1) break;
    collected.push(line);
  }
  return clipText(collected.join("\n"), maxChars);
}

function extractLatestUpdateHeadline(
  changelog: string,
  commits: readonly RoomProjectCommitSummary[],
): string | undefined {
  for (const rawLine of changelog.split("\n")) {
    const trimmed = rawLine.trim();
    const bullet = /^[-*]\s+(.+)$/.exec(trimmed);
    if (bullet) {
      return clipText(bullet[1]!.replace(/`([^`]+)`/g, "$1").trim(), 52);
    }
  }
  return commits[0]?.subject ? clipText(commits[0].subject, 52) : undefined;
}

function readCachedText(filePath: string, cache: Map<string, CachedTextFile>): string {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_META_FILE_BYTES) return "";
    const cached = cache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.content;
    const content = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    cache.set(filePath, { mtimeMs: stat.mtimeMs, content });
    return content;
  } catch {
    return "";
  }
}

function parseManifest(raw: string, permitsText?: (text: string) => boolean): RoomProjectReleaseManifest {
  if (!raw.trim()) {
    return Object.freeze({ releaseId: "local-dev", recentCommits: Object.freeze([]) });
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const releaseId = sanitizeScalar(parsed.releaseId, permitsText, 64) ?? "local-dev";
    const commitShort = sanitizeScalar(parsed.commitShort, permitsText, 16);
    const deployedAt = sanitizeScalar(parsed.deployedAt, permitsText, 40);
    const rawCommits = Array.isArray(parsed.recentCommits) ? parsed.recentCommits : [];
    const recentCommits: RoomProjectCommitSummary[] = [];
    for (const item of rawCommits.slice(0, 8)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const date = sanitizeScalar(rec.date, permitsText, 20);
      const sha = sanitizeScalar(rec.sha, permitsText, 16);
      const subject = sanitizeScalar(rec.subject, permitsText, 120);
      if (date && sha && subject) recentCommits.push(Object.freeze({ date, sha, subject }));
    }
    return Object.freeze({
      releaseId,
      ...(commitShort ? { commitShort } : {}),
      ...(deployedAt ? { deployedAt } : {}),
      recentCommits: Object.freeze(recentCommits),
    });
  } catch {
    return Object.freeze({ releaseId: "local-dev", recentCommits: Object.freeze([]) });
  }
}

function formatPublicModelLabel(modelId: string): string {
  return modelId.startsWith("group/") ? "模型路由组（主备容错）" : modelId;
}

function sanitizeModels(
  models: RoomProjectModelSnapshot,
  permitsText?: (text: string) => boolean,
): RoomProjectModelSnapshot {
  const rawChatModelId = sanitizeScalar(models.chatModelId, permitsText, 80) ?? "configured-model";
  const chatModelId = formatPublicModelLabel(rawChatModelId);
  const thinkingMode = sanitizeScalar(models.thinkingMode, permitsText, 24) ?? "auto";
  const visionModelId = sanitizeScalar(models.visionModelId, permitsText, 80);
  const voiceEngine = sanitizeScalar(models.voiceEngine, permitsText, 48);
  const digestSchedule = sanitizeScalar(models.digestSchedule, permitsText, 48);
  const digestPrimary = sanitizeScalar(models.digestPrimary, permitsText, 80);
  const digestFallbackModelId = sanitizeScalar(models.digestFallbackModelId, permitsText, 80);

  return Object.freeze({
    chatModelId,
    thinkingMode,
    visionMode: models.visionMode,
    ...(visionModelId ? { visionModelId } : {}),
    voiceEnabled: Boolean(models.voiceEnabled),
    ...(voiceEngine ? { voiceEngine } : {}),
    webSearchEnabled: Boolean(models.webSearchEnabled),
    digestEnabled: Boolean(models.digestEnabled),
    ...(digestSchedule ? { digestSchedule } : {}),
    ...(digestPrimary ? { digestPrimary } : {}),
    ...(digestFallbackModelId ? { digestFallbackModelId } : {}),
  });
}

function formatVisionShort(models: RoomProjectModelSnapshot): string {
  if (models.visionMode === "disabled") return "关闭";
  if (models.visionMode === "dedicated" && models.visionModelId) return `专用 ${models.visionModelId}`;
  return `复用 ${models.chatModelId}`;
}

function formatDigestShort(models: RoomProjectModelSnapshot): string {
  if (!models.digestEnabled) return "关闭";
  const primary = models.digestPrimary ?? "Antigravity";
  const fallback = models.digestFallbackModelId ? `/兜底 ${models.digestFallbackModelId}` : "";
  return `${primary}${fallback}`;
}

/** Creates a zero-secret runtime project introspection toolkit backed by hot-reloaded markdown/manifest files and live model metadata. */
export function createRoomProjectInfoToolkit(options: CreateRoomProjectInfoOptions): RoomProjectInfoToolkit {
  const rootDir = resolveProjectRoot();
  const metaDir = options.metaDir ?? resolve(rootDir, "skills", "project-meta");
  const manifestPath = options.manifestPath ?? resolve(rootDir, "release-manifest.json");
  const cache = new Map<string, CachedTextFile>();
  const models = sanitizeModels(options.models, options.permitsText);

  const loadSnapshot = () => {
    const rawOverview = readCachedText(resolve(metaDir, "overview.md"), cache);
    const rawChangelog = readCachedText(resolve(metaDir, "changelog.md"), cache);
    const rawManifest = readCachedText(manifestPath, cache);

    const design = clipText(filterPermittedLines(rawOverview, options.permitsText), MAX_DOC_CHARS);
    const changelog = clipText(filterPermittedLines(rawChangelog, options.permitsText), MAX_DOC_CHARS);
    const manifest = parseManifest(rawManifest, options.permitsText);

    const latestNote = extractLatestUpdateHeadline(changelog, manifest.recentCommits);
    const line1 = clipText(
      `项目：VoiceRoom（唯一仓库：${ROOM_PROJECT_REPO}；持续实时更新；版本 ${manifest.releaseId}${latestNote ? `；最新更新：${latestNote}` : ""}）`,
      165,
    );
    const line2 = clipText(
      `当前模型：主对话 ${models.chatModelId}（thinking=${models.thinkingMode}）；看图 ${formatVisionShort(models)}；语音 ${models.voiceEnabled ? (models.voiceEngine ?? "已启用") : "未启用"}；每日08:00技术词卡 ${formatDigestShort(models)}`,
      160,
    );
    const lines = [line1, line2].filter(line => isPermitted(line, options.permitsText));
    const summary = lines.join("\n");

    return { design, changelog, manifest, summary };
  };

  return {
    compactSummary(): string {
      return loadSnapshot().summary;
    },
    query(section: RoomProjectInfoSection = "summary"): RoomProjectInfoResult {
      const normalizedSection: RoomProjectInfoSection =
        section === "design" || section === "updates" || section === "models" ? section : "summary";
      const snap = loadSnapshot();
      const release = Object.freeze({
        releaseId: snap.manifest.releaseId,
        ...(snap.manifest.deployedAt ? { deployedAt: snap.manifest.deployedAt } : {}),
        ...(snap.manifest.commitShort ? { commitShort: snap.manifest.commitShort } : {}),
      });

      if (normalizedSection === "design") {
        return Object.freeze({
          section: "design",
          repository: ROOM_PROJECT_REPO_URL,
          release,
          ...(snap.design ? { design: snap.design } : {}),
          summary: snap.summary,
        });
      }
      if (normalizedSection === "updates") {
        return Object.freeze({
          section: "updates",
          repository: ROOM_PROJECT_REPO_URL,
          release,
          ...(snap.changelog ? { changelog: snap.changelog } : {}),
          recentCommits: snap.manifest.recentCommits,
          summary: snap.summary,
        });
      }
      if (normalizedSection === "models") {
        return Object.freeze({
          section: "models",
          repository: ROOM_PROJECT_REPO_URL,
          release,
          models,
          summary: snap.summary,
        });
      }
      const topChangelog = extractTopChangelogSection(snap.changelog, SUMMARY_CHANGELOG_CHARS);
      return Object.freeze({
        section: "summary",
        repository: ROOM_PROJECT_REPO_URL,
        release,
        models,
        ...(snap.design ? { design: snap.design } : {}),
        ...(topChangelog ? { changelog: topChangelog } : {}),
        recentCommits: snap.manifest.recentCommits.slice(0, 5),
        summary: snap.summary,
      });
    },
  };
}
