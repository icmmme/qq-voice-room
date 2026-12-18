import assert from "node:assert/strict";
import test from "node:test";
import { auditReply, auditRows, weights } from "../scripts/reply-audit.js";

test("readability counters omit URLs and never invent editorial scores", () => {
  const row = auditReply("用 SDK。🚀\r\n\r\nsdk 和 API https://example.com/path");
  assert.equal(row.paragraphs, 2);
  assert.equal(row.uniqueLatin, 2);
  assert.equal(row.newLatinAtEnd, 1);
  assert.equal(row.total, null);
  assert.equal(auditReply("🚀").chars, 1);
  assert.equal(auditReply("一段 SDK").newLatinAtEnd, 0);
  assert.equal(auditReply(" ").status, "incomplete");
});

test("completion gates quality and short answers can omit synthesis without penalty", () => {
  assert.equal(Object.values(weights).reduce((sum, weight) => sum + weight, 0), 100);
  const scores = { accuracy: 8, intent: 8, selection: 8, depth: 8, usability: 8, readability: 8, synthesis: null, tone: 8 };
  assert.equal(auditReply("完整。", { complete: true, scores }).total, 80);
  assert.equal(auditReply("残段。", { complete: false, scores }).total, 0);
  assert.equal(auditReply("完整。", { complete: true, scores: { ...scores, synthesis: 4 } }).total, 76);
  assert.throws(() => auditReply("完整。", { complete: true, scores: { ...scores, tone: 12 } }));
});

test("review output is metadata only and duplicate trials fail visibly", () => {
  const line = JSON.stringify({ index: 0, version: "test", answer: "私有原文" });
  assert.ok(!JSON.stringify(auditRows(line)).includes("私有原文"));
  assert.throws(() => auditRows(line + "\n" + line), /duplicate/);
});
