/**
 * The output-format layer on top of `redaction.ts` and `output-filter.ts`.
 *
 * `redaction.ts` says what counts as an identifier; this module says how a
 * caller renders the result, and what an identifier in a link is not. Links
 * are cut out first because a status id, an article number or a live room
 * number is part of the address, not a phone number: only secret or personal
 * query values inside a link are hidden, while the digit heuristics apply to
 * the prose around it.
 */

import { cueAttachedAt, maskDigitRuns, maskPrivateByKind, replaceLabeledIds, replaceQqIds } from "./redaction.js";
import { filterOutput } from "./output-filter.js";

/** What each kind of hidden part is called in the output, so a reader knows what was removed. */
export const DESENSITIZE_LABELS = Object.freeze({
  phone: "[手机号]",
  qq: "QQ[QQ号]",
  digit: "[数字]",
  idCard: "[身份证]",
  bankCard: "[银行卡]",
  streetAddress: "[地址]",
  secretParam: "[已隐藏]",
} as const);

/** The rule-layer categories this layer labels itself, before its own digit rules run. */
const STRUCTURED_LABELS = Object.freeze({
  id_card: DESENSITIZE_LABELS.idCard,
  bank_card: DESENSITIZE_LABELS.bankCard,
  street_address: DESENSITIZE_LABELS.streetAddress,
} as const);

/** Honest limits of this layer, for an operator or a reviewer. */
export const DESENSITIZE_LIMITATIONS =
  "脱敏为启发式正则规则：手机号仅覆盖中国大陆 1[3-9] 开头的 11 位号码，国际号码与座机不识别；"
  + "QQ 号与长数字串按「5 位以上数字」统一屏蔽，会误伤订单号、价格等正常数字，也可能有遗漏；"
  + "链接里的数字保留，只隐藏 token、secret、phone、qq 这类查询参数的值；"
  + "邮箱、密钥、内部路径由 output-filter 复用形状规则处理；图片、语音等非文本内容不做识别。";

/** A link is an address, so its digits stay; only these parameter values are personal. */
const PERSONAL_PARAM = /^(?:phone|mobile|tel|qq|uin)$/i;
/** Query parameter names whose values are secrets. */
const SECRET_KEY = /(?:token|secret|password|passwd|signature|credential|authorization|api[-_]?key|access[-_]?key|session|ticket|rkey|invite|reset|^auth$|^code$|^key$|^sig$|^jwt$)/i;

const URL_RE = /https?:\/\/[^\s<>"'`，。！？；：、（）【】「」『』《》]+/gi;
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const BARE_DIGIT_RUN_RE = /\b\d{6,}\b/g;

/** A spelled-out handle after a cue, and the wxid_ form, which no digit rule can cut out cleanly. */
const WECHAT_HANDLE_RE = /(?<![a-z])(?:(?:微信号?|威信)[\s:：=是为]*|(?:vx|v信|wx|wechat|weixin)[\s:：=是为]+)[a-z][a-z0-9_-]{5,19}/gi;
const WXID_RE = /(?<![a-z0-9])wxid_[a-z0-9_-]{4,}/gi;

/**
 * Digit runs that are not identifiers: a dotted version (Python 3.12.10), a
 * 第N号 ordinal, a port, a spaced year range and a dotted date. A dotted
 * version has three groups; four is an IP address or a dotted phone number,
 * never a version, so the negative lookahead keeps those masked.
 *
 * These only stay when no account cue is attached directly before them: after
 * a cue the same shape is a number.
 */
const NOT_AN_ID_RE = new RegExp([
  String.raw`(?<![\d.])\d{1,3}(?:\.\d{1,3}){2}(?![\d.]*\d)`,
  String.raw`第\s*\d{1,6}\s*号`,
  String.raw`(?:端口|port)\s*(?:号\s*)?[:：]?\s*\d{2,5}(?!\d)`,
  String.raw`(?<!\d)(?:19|20)\d{2}\s*[-~至到–—]\s*(?:(?:19|20)\d{2}|\d{2})(?!\d)`,
  String.raw`(?<![\d.])(?:19|20)\d{2}\.(?:0?[1-9]|1[0-2])\.(?:0?[1-9]|[12]\d|3[01])(?![\d.]*\d)`,
].join("|"), "gi");

/** After a cue the piece is an ordinary number: hidden once it holds five or more digits. */
const maskCued = (piece: string): string =>
  piece.replace(/\d+(?:[^\d]+\d+)*/g, run => run.replace(/\D/g, "").length >= 5 ? DESENSITIZE_LABELS.digit : run);

function maskDigits(text: string): string {
  const phoned = text.replace(PHONE_RE, DESENSITIZE_LABELS.phone);
  const masked = replaceLabeledIds(replaceQqIds(phoned, () => DESENSITIZE_LABELS.qq), () => DESENSITIZE_LABELS.digit);
  // Only the handle shapes the digit rules cannot cut out cleanly: 微信号/vx/wxid spans.
  // Running the full maskPrivate here would also hide the version, port and year-range
  // shapes the allowlist below is meant to keep.
  const handles = masked
    .replace(WECHAT_HANDLE_RE, DESENSITIZE_LABELS.secretParam)
    .replace(WXID_RE, DESENSITIZE_LABELS.secretParam);
  let out = "";
  let last = 0;
  let prevCued: boolean = false;
  for (const match of handles.matchAll(NOT_AN_ID_RE)) {
    const index = match.index ?? 0;
    // A piece that follows a cued piece with only spaces between is part of the same list of numbers.
    const cued: boolean = cueAttachedAt(handles, index) || (prevCued && /^\s*$/.test(handles.slice(last, index)));
    prevCued = cued;
    out += maskDigitRuns(handles.slice(last, index), DESENSITIZE_LABELS.digit).replace(BARE_DIGIT_RUN_RE, DESENSITIZE_LABELS.digit);
    out += cued ? maskCued(match[0]) : match[0];
    last = index + match[0].length;
  }
  return out + maskDigitRuns(handles.slice(last), DESENSITIZE_LABELS.digit).replace(BARE_DIGIT_RUN_RE, DESENSITIZE_LABELS.digit);
}

const decoded = (value: string): string => {
  try { return decodeURIComponent(value.replace(/\+/g, " ")); } catch { return value; }
};

function maskUrl(url: string): string {
  const query = url.indexOf("?");
  if (query === -1) return url;
  const hash = url.indexOf("#", query);
  const end = hash === -1 ? url.length : hash;
  const params = url.slice(query + 1, end).split("&").map(pair => {
    const equals = pair.indexOf("=");
    if (equals <= 0) return pair;
    const name = decoded(pair.slice(0, equals));
    return SECRET_KEY.test(name) || PERSONAL_PARAM.test(name)
      ? `${pair.slice(0, equals)}=${DESENSITIZE_LABELS.secretParam}`
      : pair;
  });
  return `${url.slice(0, query + 1)}${params.join("&")}${url.slice(end)}`;
}

/**
 * Redacts display text: links keep their digits, prose loses identifiers, and
 * the shape filters for paths, credentials, tokens and e-mail run last.
 */
export function desensitizeText(raw: string): string {
  // Structured identifiers first, labelled by what the rule layer says they are: the
  // digit rules below would otherwise report an id card or a card number as a plain
  // number, and a street address as prose.
  const text = maskPrivateByKind(raw, STRUCTURED_LABELS, DESENSITIZE_LABELS.digit);
  let out = "";
  let last = 0;
  for (const match of text.matchAll(URL_RE)) {
    const index = match.index ?? 0;
    out += maskDigits(text.slice(last, index)) + maskUrl(match[0]);
    last = index + match[0].length;
  }
  return filterOutput(out + maskDigits(text.slice(last)));
}
