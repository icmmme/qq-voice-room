import assert from "node:assert/strict";
import test from "node:test";
import {
  digestNoticeForReason,
  noticeCodeFor,
  noticeForReason,
  USER_NOTICE_CODES,
  userNotice,
  type UserNoticeCode,
} from "../src/voice-room/user-notice.js";

test("every notice is a fixed string with no interpolation site", () => {
  for (const code of USER_NOTICE_CODES) {
    const text = userNotice(code);
    assert.equal(typeof text, "string");
    assert.ok(text.length > 0, `${code} has text`);
    // A template placeholder would mean the text is assembled from something else.
    assert.ok(!/\$\{|\{\d|%\d|%s/.test(text), `${code} must not interpolate`);
    assert.ok(!/\b(?:https?:\/\/|[A-Za-z]:\\|\/home\/|\/Users\/)/.test(text), `${code} must not carry a path or URL`);
    assert.ok(!/\b\d{5,}\b/.test(text), `${code} must not carry an identifier`);
  }
  assert.equal(new Set(USER_NOTICE_CODES).size, USER_NOTICE_CODES.length, "codes are unique");
});

test("a code outside the closed set never reaches the group", () => {
  for (const reason of [
    "duplicate covered term: 某个模型输出的词条",
    "unexpected domain Rust, expected 分布式",
    "ECONNREFUSED 127.0.0.1:3425",
    "/srv/voiceroom/data/room.sqlite",
    "sk-live-abcdefghijklmnop",
    "",
    "   ",
    "incomplete ", // a trailing space is not the code
    "INCOMPLETE",
    "toString",
    "__proto__",
    "constructor",
  ]) {
    assert.equal(noticeCodeFor(reason), "incomplete", `${JSON.stringify(reason)} maps to the fallback`);
    assert.equal(noticeForReason(reason), userNotice("incomplete"));
    assert.ok(!noticeForReason(reason).includes(reason.trim() || "\u0000"), "the raw reason never appears in the text");
  }
  for (const reason of [undefined, null, 0, 1, true, false, {}, [], Symbol("x"), () => "x"]) {
    assert.equal(noticeCodeFor(reason), "incomplete");
    assert.equal(noticeForReason(reason), userNotice("incomplete"));
  }
});

test("a known code maps to its own text", () => {
  for (const code of USER_NOTICE_CODES) {
    assert.equal(noticeCodeFor(code), code);
    assert.equal(noticeForReason(code), userNotice(code));
  }
  // The digest failure the group used to see with a raw reason.
  assert.equal(noticeForReason("digest_failed"), userNotice("digest_failed"));
});

test("a digest reason only ever shows one of the digest texts", () => {
  for (const code of ["digest_busy", "digest_disabled", "digest_failed", "digest_worker_not_ready"] as UserNoticeCode[]) {
    assert.equal(digestNoticeForReason(code), userNotice(code));
  }
  // Everything else, including a model-output-carrying message, collapses to the generic line.
  for (const reason of ["term failed privacy/safety check", "timeout", "unknown", "", null, undefined, 42]) {
    assert.equal(digestNoticeForReason(reason), userNotice("digest_failed"));
  }
  // A valid notice code that is not a digest code must not leak through this path either.
  assert.equal(digestNoticeForReason("quota"), userNotice("digest_failed"));
});

test("inherited object keys are not treated as notice codes", () => {
  for (const key of ["toString", "valueOf", "hasOwnProperty", "__proto__", "constructor"]) {
    assert.equal(noticeCodeFor(key), "incomplete", `${key} is not a notice code`);
  }
});
