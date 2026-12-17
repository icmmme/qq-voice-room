import assert from "node:assert/strict";
import test from "node:test";
import {
  hasDate,
  looksPrivate,
  maskDigitRuns,
  maskPrivate,
  maskPrivateDetailed,
  REDACTION_HIDDEN,
  replaceLabeledIds,
  replaceQqIds,
} from "../src/voice-room/redaction.js";

const H = REDACTION_HIDDEN;

test("identifiers are hidden however they are written", () => {
  for (const value of [
    "手机 13800138000",
    "138-0013-8000",
    "138 0013 8000",
    "138.0013.8000",
    "手机 一三八零零一三八零零零",
    "壹贰叁肆伍陆柒捌",
    "QQ：12345678",
    "扣扣 12345678",
    "群号 12345678",
    "微信号 myhandle123",
    "vx myhandle123",
    "wxid_abc12345",
    "a@b.com",
    "name at host dot com",
    "小明艾特example点com",
    "1234-5678-90",
  ]) {
    const masked = maskPrivate(value, H);
    assert.ok(masked.includes(H), `${value} must be hidden, got ${masked}`);
    assert.equal(looksPrivate(value), true, `${value} looks private`);
  }
});

test("a date, a school year and a version number survive", () => {
  for (const value of ["2026-10-27 的事", "10月27日", "2026-2027 学年", "20261027", "QQ 9.0.8"]) {
    assert.equal(maskPrivate(value, H), value, `${value} is not an identifier`);
    assert.equal(hasDate(value), value !== "QQ 9.0.8", `${value} date check`);
  }
  // A digit run that only looks date-shaped is still a number.
  assert.ok(maskPrivate("1234-5678-90", H).includes(H));
  // An account cue beats the date exemption.
  assert.ok(maskPrivate("手机号 20261027", H).includes(H));
  assert.equal(maskPrivate("手机 2020-2024 年销量", H), "手机 2020-2024 年销量", "a bare year range after 手机 is a sentence");
});

test("ordinary chat is left alone", () => {
  for (const value of ["普通聊天内容", "今天天气不错", "帮我看下这个 PR", "Rust 的所有权模型", "v1.2.3 发布了"]) {
    assert.equal(maskPrivate(value, H), value, `${value} must pass through`);
    assert.equal(looksPrivate(value), false, `${value} is not private`);
  }
});

test("maskPrivateDetailed reports which categories fired", () => {
  const both = maskPrivateDetailed("QQ 12345678 和 a@b.com", H);
  assert.equal(both.text, `${H} 和 ${H}`);
  assert.deepEqual([...both.kinds].sort(), ["email", "qq_id"]);

  const single = maskPrivateDetailed("wxid_abc12345", H);
  assert.deepEqual([...single.kinds], ["wxid"]);

  const none = maskPrivateDetailed("普通聊天内容", H);
  assert.deepEqual([...none.kinds], []);
  assert.equal(none.text, "普通聊天内容");

  // Kinds are unique and stably ordered across calls.
  const repeated = maskPrivateDetailed("QQ 12345678 和 a@b.com", H);
  assert.deepEqual([...repeated.kinds], [...both.kinds]);
});

test("the helpers expose one category at a time", () => {
  assert.equal(replaceQqIds("QQ 12345678", H), H);
  assert.equal(replaceQqIds("手机 13800138000", H), "手机 13800138000", "a phone number is not a QQ id");
  assert.equal(replaceLabeledIds("手机 13800138000", H), H);
  assert.equal(replaceQqIds("QQ 12345678", match => `<${match}>`), "<QQ 12345678>");

  // maskDigitRuns only touches digit runs, leaving a caller's own email handling alone.
  assert.equal(maskDigitRuns("a@b.com 和 12345678", H), `a@b.com 和 ${H}`);
});

test("no state leaks between calls", () => {
  const value = "手机 13800138000 日期 2026-10-27";
  const first = maskPrivate(value, H);
  for (let index = 0; index < 5; index++) {
    assert.equal(maskPrivate(value, H), first, "maskPrivate is repeatable");
    assert.equal(looksPrivate(value), true, "looksPrivate is repeatable");
    assert.equal(hasDate(value), true, "hasDate is repeatable");
    assert.deepEqual([...maskPrivateDetailed(value, H).kinds], ["phone"], "kinds are repeatable");
  }
  // Interleaving different inputs must not shift a later result either.
  assert.equal(maskPrivate("2026-10-27", H), "2026-10-27");
  assert.equal(maskPrivate(value, H), first);
});

test("the output is NFKC-normalized, so it is not byte-identical to the input", () => {
  // Recognizing Chinese digits requires folding them, so full-width letters normalize too.
  const masked = maskPrivate("全角ＡＢＣ 与 13800138000", H);
  assert.equal(masked, `全角ABC 与 ${H}`);
  assert.notEqual(masked, "全角ＡＢＣ 与 13800138000");
  // A caller that must keep the original text should gate on looksPrivate instead.
  assert.equal(looksPrivate("全角ＡＢＣ 与 13800138000"), true);
});

test("a space-separated coordinate list is not mistaken for one identifier", () => {
  // An SVG path lists short numbers; a bare digit run cannot tell that from a phone
  // number, so the shaped phone rule carries the phone case and the run stays out.
  const svg = '<path d="M 10 20 L 120 80 L 160 120 L 200 140 L 240 160 L 280 180"/>';
  assert.equal(maskPrivate(svg, H), svg, "coordinates stay readable");
  assert.equal(looksPrivate(svg), false);
  assert.deepEqual([...maskPrivateDetailed(svg, H).kinds], []);

  // A real number split by spaces is still an identifier.
  assert.equal(maskPrivate("138 0013 8000", H), H);
  assert.deepEqual([...maskPrivateDetailed("138 0013 8000", H).kinds], ["phone"]);
  assert.deepEqual([...maskPrivateDetailed("13800138000", H).kinds], ["phone"]);
});
