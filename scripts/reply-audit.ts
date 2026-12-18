import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const weights = {
  accuracy: 25, intent: 15, selection: 15, depth: 10, usability: 10,
  readability: 10, synthesis: 10, tone: 5,
} as const;

type Dimension = keyof typeof weights;
type Review = {
  complete: boolean;
  scores: Record<Dimension, number | null>;
};

const lengthOf = (text: string) => Array.from(text).length;
const withoutUrls = (body: string) => body.replace(/https?:\/\/[^\s，。]+/gi, "");
const words = (body: string) => withoutUrls(body).toLowerCase().match(/[a-z][\w.+-]*/g) ?? [];

export function auditReply(body: string, review?: Review) {
  const text = body.replace(/\r\n?/g, "\n").trim();
  const paragraphs = text.split(/\n\s*\n/u).filter(Boolean);
  const lengths = paragraphs.map(lengthOf);
  const terms = words(text);
  const earlier = new Set(words(paragraphs.slice(0, -1).join("\n")));
  const ending = new Set(words(paragraphs.at(-1) ?? ""));
  const metrics = {
    chars: lengthOf(text), paragraphs: paragraphs.length,
    meanParagraph: lengths.length ? Math.round(lengths.reduce((sum, size) => sum + size, 0) / lengths.length) : 0,
    longestParagraph: Math.max(0, ...lengths),
    latinPerThousand: Math.round(10000 * terms.length / Math.max(1, lengthOf(withoutUrls(text)))) / 10,
    uniqueLatin: new Set(terms).size,
    newLatinAtEnd: paragraphs.length > 1 ? [...ending].filter(term => !earlier.has(term)).length : 0,
  };
  if (!text || review?.complete === false) return { ...metrics, status: "incomplete", total: 0 };
  if (!review) return { ...metrics, status: "unreviewed", total: null };
  if (review.complete !== true || !review.scores) throw new Error("missing-review-fields");
  let total = 0;
  let possible = 0;
  for (const dimension of Object.keys(weights) as Dimension[]) {
    const value = review.scores[dimension];
    if (dimension === "synthesis" && value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10) {
      throw new Error("invalid-score-" + dimension);
    }
    total += value * weights[dimension];
    possible += weights[dimension];
  }
  return { ...metrics, status: "reviewed", total: Math.round(total * 100 / possible) / 10 };
}

export function auditRows(input: string) {
  const seen = new Set<string>();
  return input.replace(/^\uFEFF/, "").trim().split(/\r?\n/).map((line, index) => {
    const row = JSON.parse(line);
    if (!row || typeof row.answer !== "string" || !Number.isSafeInteger(row.index)
      || row.index < 0 || typeof row.version !== "string" || !row.version.trim()) {
      throw new Error("invalid-row-" + (index + 1));
    }
    const key = row.index + ":" + row.version;
    if (seen.has(key)) throw new Error("duplicate-row-" + (index + 1));
    seen.add(key);
    return { index: row.index, version: row.version, ...auditReply(row.answer, row.review) };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file) throw new Error("usage: node dist/scripts/reply-audit.js <answers.jsonl>");
  const rows = auditRows(readFileSync(file, "utf8"));
  for (const row of rows) console.log(JSON.stringify(row));
}
