import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DailyDigestPayload } from "./digest-generator.js";

export const DIGEST_HISTORY_FILE = "digest-history.json";
export const DIGEST_HISTORY_VERSION = 1;
export const DIGEST_CARDS_DIR = "digests";

export type DigestStatus = "pending_send" | "sent";

export interface DigestHistoryEntry {
  readonly date: string;
  readonly status: DigestStatus;
  readonly generatedAt: number;
  readonly sentAt: number | null;
  readonly providerUsed: "dedicated" | "fallback";
  readonly modelId: string;
  readonly cardPaths: readonly [string, string];
  readonly payload: DailyDigestPayload;
}

interface PersistedDigestHistory {
  readonly version: number;
  readonly entries: readonly DigestHistoryEntry[];
}

function atomicWriteBuffer(filePath: string, data: Buffer | string, encoding?: BufferEncoding): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, "wx", 0o600);
    if (typeof data === "string") {
      writeFileSync(fd, data, encoding ?? "utf8");
    } else {
      writeFileSync(fd, data);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filePath);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* Best-effort close. */ }
    }
    if (existsSync(tempPath)) {
      try { unlinkSync(tempPath); } catch { /* Best-effort cleanup. */ }
    }
  }
}

function isValidPayload(raw: unknown): raw is DailyDigestPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.date !== "string" || typeof obj.themeTitle !== "string" || typeof obj.openingSummary !== "string") {
    return false;
  }
  if (!Array.isArray(obj.terms) || obj.terms.length !== 2) return false;
  return obj.terms.every(t => Boolean(
    t && typeof t === "object"
    && typeof (t as { domain?: unknown }).domain === "string"
    && typeof (t as { termZh?: unknown }).termZh === "string"
    && typeof (t as { termEn?: unknown }).termEn === "string",
  ));
}

/** Extracts deduplicated Zh/En terms across persisted digest history entries. */
export function extractCoveredTermsFromEntries(entries: readonly DigestHistoryEntry[]): readonly string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const entry of entries) {
    for (const t of entry.payload.terms) {
      if (t.termZh && !seen.has(t.termZh)) {
        seen.add(t.termZh);
        terms.push(t.termZh);
      }
      if (t.termEn && !seen.has(t.termEn)) {
        seen.add(t.termEn);
        terms.push(t.termEn);
      }
    }
  }
  return terms;
}

/** Picks 2 distinct domains via least-recently-used scoring across persisted history entries. */
export function pickNextDomainsFromEntries(
  entries: readonly DigestHistoryEntry[],
  configuredDomains: readonly string[],
): readonly [string, string] {
  if (configuredDomains.length < 2) {
    throw new Error("digest-domains-insufficient");
  }
  const lastUsedAge = new Map<string, number>();
  for (let i = 0; i < configuredDomains.length; i += 1) {
    lastUsedAge.set(configuredDomains[i]!, Number.POSITIVE_INFINITY);
  }
  for (let age = 0; age < entries.length; age += 1) {
    const entry = entries[entries.length - 1 - age]!;
    for (const t of entry.payload.terms) {
      if (lastUsedAge.has(t.domain) && lastUsedAge.get(t.domain) === Number.POSITIVE_INFINITY) {
        lastUsedAge.set(t.domain, age);
      }
    }
  }

  const offset = entries.length % configuredDomains.length;
  const ranked = configuredDomains.map((domain, idx) => ({
    domain,
    age: lastUsedAge.get(domain) ?? Number.POSITIVE_INFINITY,
    order: (idx - offset + configuredDomains.length) % configuredDomains.length,
  }));
  ranked.sort((a, b) => {
    if (b.age !== a.age) return b.age - a.age;
    return a.order - b.order;
  });

  return [ranked[0]!.domain, ranked[1]!.domain];
}

/** Persistent JSON + PNG sidecar store for daily digest deduplication, domain rotation, and offline replay. */
export class DigestStore {
  readonly dataDir: string;
  readonly historyPath: string;
  readonly cardsDir: string;
  private entries: DigestHistoryEntry[] = [];

  constructor(dataDir: string) {
    if (typeof dataDir !== "string" || !dataDir.trim()) {
      throw new Error("digest-store-datadir-invalid");
    }
    this.dataDir = resolve(dataDir);
    this.historyPath = join(this.dataDir, DIGEST_HISTORY_FILE);
    this.cardsDir = join(this.dataDir, DIGEST_CARDS_DIR);
    this.reload();
  }

  reload(): void {
    if (!existsSync(this.historyPath)) {
      this.entries = [];
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.historyPath, "utf8"));
    } catch {
      this.entries = [];
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.entries = [];
      return;
    }
    const rawEntries = (parsed as { entries?: unknown }).entries;
    if (!Array.isArray(rawEntries)) {
      this.entries = [];
      return;
    }

    const loaded: DigestHistoryEntry[] = [];
    for (const row of rawEntries) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const obj = row as Record<string, unknown>;
      if (typeof obj.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(obj.date)) continue;
      if (obj.status !== "pending_send" && obj.status !== "sent") continue;
      if (typeof obj.generatedAt !== "number" || !Number.isSafeInteger(obj.generatedAt)) continue;
      if (obj.sentAt !== null && (typeof obj.sentAt !== "number" || !Number.isSafeInteger(obj.sentAt))) continue;
      if (obj.providerUsed !== "dedicated" && obj.providerUsed !== "fallback") continue;
      if (typeof obj.modelId !== "string" || !obj.modelId) continue;
      if (!Array.isArray(obj.cardPaths) || obj.cardPaths.length !== 2
        || typeof obj.cardPaths[0] !== "string" || typeof obj.cardPaths[1] !== "string") continue;
      if (!isValidPayload(obj.payload)) continue;

      loaded.push(Object.freeze({
        date: obj.date,
        status: obj.status,
        generatedAt: obj.generatedAt,
        sentAt: obj.sentAt,
        providerUsed: obj.providerUsed,
        modelId: obj.modelId,
        cardPaths: Object.freeze([obj.cardPaths[0], obj.cardPaths[1]]) as readonly [string, string],
        payload: obj.payload,
      }));
    }
    this.entries = loaded.sort((a, b) => a.date.localeCompare(b.date));
  }

  private persist(): void {
    const file: PersistedDigestHistory = {
      version: DIGEST_HISTORY_VERSION,
      entries: this.entries,
    };
    atomicWriteBuffer(this.historyPath, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  }

  getByDate(date: string): DigestHistoryEntry | undefined {
    return this.entries.find(e => e.date === date);
  }

  recentEntries(limit = 30): readonly DigestHistoryEntry[] {
    if (limit <= 0) return [];
    return this.entries.slice(-limit);
  }

  coveredTerms(): readonly string[] {
    return extractCoveredTermsFromEntries(this.entries);
  }

  /** Picks 2 distinct domains via least-recently-used scoring across persisted history. */
  pickNextDomains(configuredDomains: readonly string[]): readonly [string, string] {
    return pickNextDomainsFromEntries(this.entries, configuredDomains);
  }

  saveGenerated(
    input: {
      readonly payload: DailyDigestPayload;
      readonly providerUsed: "dedicated" | "fallback";
      readonly modelId: string;
      readonly generatedAt: number;
    },
    cards: readonly [Buffer, Buffer],
  ): DigestHistoryEntry {
    const date = input.payload.date;
    const rel1 = `${DIGEST_CARDS_DIR}/${date}-1.png`;
    const rel2 = `${DIGEST_CARDS_DIR}/${date}-2.png`;
    atomicWriteBuffer(join(this.dataDir, rel1), cards[0]);
    atomicWriteBuffer(join(this.dataDir, rel2), cards[1]);

    const nextEntry: DigestHistoryEntry = Object.freeze({
      date,
      status: "pending_send",
      generatedAt: input.generatedAt,
      sentAt: null,
      providerUsed: input.providerUsed,
      modelId: input.modelId,
      cardPaths: Object.freeze([rel1, rel2]) as readonly [string, string],
      payload: input.payload,
    });

    const existingIdx = this.entries.findIndex(e => e.date === date);
    if (existingIdx >= 0) {
      this.entries[existingIdx] = nextEntry;
    } else {
      this.entries.push(nextEntry);
      this.entries.sort((a, b) => a.date.localeCompare(b.date));
    }
    this.persist();
    return nextEntry;
  }

  readCards(entry: DigestHistoryEntry): readonly [Buffer, Buffer] | null {
    const p1 = join(this.dataDir, entry.cardPaths[0]);
    const p2 = join(this.dataDir, entry.cardPaths[1]);
    if (!existsSync(p1) || !existsSync(p2)) return null;
    try {
      return [readFileSync(p1), readFileSync(p2)];
    } catch {
      return null;
    }
  }

  markSent(date: string, sentAt: number): DigestHistoryEntry | undefined {
    const idx = this.entries.findIndex(e => e.date === date);
    if (idx < 0) return undefined;
    const current = this.entries[idx]!;
    const updated: DigestHistoryEntry = Object.freeze({
      ...current,
      status: "sent",
      sentAt,
    });
    this.entries[idx] = updated;
    this.persist();
    return updated;
  }

  stats(): {
    readonly totalSent: number;
    readonly latestDate: string | null;
    readonly latestStatus: DigestStatus | null;
  } {
    const totalSent = this.entries.filter(e => e.status === "sent").length;
    const latest = this.entries.length > 0 ? this.entries[this.entries.length - 1]! : undefined;
    return {
      totalSent,
      latestDate: latest?.date ?? null,
      latestStatus: latest?.status ?? null,
    };
  }
}
