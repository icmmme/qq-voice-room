import assert from "node:assert/strict";
import test from "node:test";
import {
  DESENSITIZE_LABELS,
  DESENSITIZE_LIMITATIONS,
  desensitizeText,
} from "../src/voice-room/desensitize.js";
import {
  filterOutput,
  filterOutputDetailed,
  looksFiltered,
  OUTPUT_FILTER_LABELS,
  OUTPUT_FILTER_LIMITATIONS,
} from "../src/voice-room/output-filter.js";

const HIDDEN = DESENSITIZE_LABELS.secretParam;

test("prose identifiers get a label that says what was removed", () => {
  assert.equal(desensitizeText("手机 13800138000"), `手机 ${DESENSITIZE_LABELS.phone}`);
  assert.equal(desensitizeText("扣扣 12345678"), DESENSITIZE_LABELS.qq);
  assert.equal(desensitizeText("订单 123456789"), `订单 ${DESENSITIZE_LABELS.digit}`);
  assert.equal(desensitizeText("203.0.113.45"), DESENSITIZE_LABELS.digit, "four dotted groups is an IP, not a version");
  // A handle no digit rule can cut out cleanly goes whole.
  for (const value of ["微信号 myhandle123", "vx myhandle123", "wxid_abc12345"]) {
    assert.equal(desensitizeText(value), HIDDEN, value);
  }
});

test("a link keeps its digits and only loses personal or secret parameter values", () => {
  assert.equal(desensitizeText("https://example.com/order/20261019"), "https://example.com/order/20261019");
  assert.equal(desensitizeText("https://x.com/a?id=13800138000"), "https://x.com/a?id=13800138000",
    "an id is part of the address");
  assert.equal(desensitizeText("https://x.com/a?token=abc123&page=2"), `https://x.com/a?token=${HIDDEN}&page=2`);
  assert.equal(desensitizeText("https://x.com/a?phone=13800138000"), `https://x.com/a?phone=${HIDDEN}`);
});

test("number shapes that are not identifiers survive", () => {
  for (const value of ["Python 3.12.10", "端口 65535", "2020 - 2024 年", "2026.10.19", "第 3 号文件", "今天天气不错"]) {
    assert.equal(desensitizeText(value), value, value);
  }
});

test("an account cue turns a whitelisted shape back into a number", () => {
  assert.ok(desensitizeText("微信 2026-10-19").includes(DESENSITIZE_LABELS.digit));
});

test("the shape filters run last and exempt example addresses", () => {
  assert.equal(desensitizeText("见 /Users/alice/x.ts"), "见 [内部路径]");
  assert.equal(filterOutput("sk-abcdefghijklmnop"), "[凭证]");
  assert.equal(filterOutput("123456789:AAHabcdefghijklmnopqrstuvwxyz012345"), "[token]");
  assert.equal(filterOutput("a@b.com"), "[邮箱]");
  assert.equal(filterOutput("foo@example.com"), "foo@example.com", "test data is left alone");
  assert.equal(looksFiltered("普通文本"), false);
  assert.equal(looksFiltered("/Users/alice/y"), true);
  assert.deepEqual(filterOutputDetailed("sk-abcdefghijklmnop 和 a@b.com"),
    { text: "[凭证] 和 [邮箱]", labels: ["[凭证]", "[邮箱]"] });
  assert.deepEqual(filterOutputDetailed("普通文本"), { text: "普通文本", labels: [] });
});

test("both layers declare their limits", () => {
  assert.ok(DESENSITIZE_LIMITATIONS.length > 0);
  assert.ok(OUTPUT_FILTER_LIMITATIONS.length > 0);
  assert.ok(DESENSITIZE_LIMITATIONS.includes("链接里的数字保留"), "the link rule is stated");
  assert.ok(OUTPUT_FILTER_LIMITATIONS.includes("example"), "the example exemption is stated");
  assert.deepEqual([...OUTPUT_FILTER_LABELS], ["[内部路径]", "[凭证]", "[token]", "[邮箱]"]);
});

test("repeated calls give the same result", () => {
  const value = "微信号 myhandle123 手机 13800138000 Python 3.12.10 见 https://x.com/a?token=abc";
  const first = desensitizeText(value);
  for (let index = 0; index < 3; index++) {
    assert.equal(desensitizeText(value), first, "no regex state leaks between calls");
    assert.equal(filterOutput(value), filterOutput(value));
  }
});
