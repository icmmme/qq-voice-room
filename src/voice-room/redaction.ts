/**
 * Pure content redaction for text that may leave the room: model prompts,
 * digests, memory rows and operator logs.
 *
 * `src/privacy.ts` protects configured secret values and detects prompt
 * injection; this module is the complementary half — it scrubs
 * identifier-shaped content out of arbitrary message text. It is deliberately
 * dependency free (no imports, no Node APIs, no IO) so any layer can call it
 * without risking an import cycle.
 *
 * Two rules shape everything below:
 * - Detection runs on a normalized copy (NFKC plus Chinese numeral folding) so
 *   "一三八" / "１３８" / "幺" cannot smuggle an identifier past ASCII patterns.
 * - Dates are exempt. A bare date identifies nobody, and masking every date
 *   would destroy the timeline information room digests are built on.
 */

/** Default replacement marker. Callers may pass their own to `maskPrivate`. */
export const REDACTION_HIDDEN = "[已隐藏]";

/** Categories `maskPrivateDetailed` can report. */
export type RedactionKind =
  | "id_card"
  | "bank_card"
  | "street_address"
  | "id_card"
  | "bank_card"
  | "street_address"
  | "phone"
  | "wechat"
  | "wxid"
  | "email"
  | "at_dot"
  | "zh_email"
  | "qq_id"
  | "labeled_id"
  | "digit_run";

/** Result of `maskPrivateDetailed`. */
export interface RedactionResult {
  /** Input with every detected identifier replaced by the caller's marker. */
  text: string;
  /** Distinct categories that fired, deduplicated, in a stable order. */
  kinds: readonly string[];
}

interface TextSpan {
  start: number;
  end: number;
}

interface PrivateSpan extends TextSpan {
  kind: RedactionKind;
}

/**
 * Detection order doubles as masking priority: when two patterns claim
 * overlapping text the earlier entry wins, so the reported kind is always the
 * most specific one and `kinds` keeps a stable order.
 */
const KIND_ORDER: readonly RedactionKind[] = Object.freeze([
  "id_card",
  "bank_card",
  "street_address",
  "phone",
  "wechat",
  "wxid",
  "email",
  "at_dot",
  "zh_email",
  "qq_id",
  "labeled_id",
  "digit_run",
]);

/** Fewer digits than this cannot identify anyone, so short runs stay visible. */
const MIN_PRIVATE_DIGITS = 5;

/*
 * ---------------------------------------------------------------------------
 * Pattern sources (ported from the reference implementation).
 * ---------------------------------------------------------------------------
 */

/** Separator characters people sprinkle inside numbers to dodge scanners. */
const SEPARATORS = /[\s\-.。·・_‐-―−]/g;

const WECHAT = /(?<![a-z])(?:(?:微信号?|威信)[\s:：=是为]*|(?:vx|v信|wx|wechat|weixin)[\s:：=是为]+)[a-z][a-z0-9_-]{5,19}/gi;
const WXID = /(?<![a-z0-9])wxid_[a-z0-9_-]{4,}/gi;
const TLD = '(?:com|net|org|cn|edu|gov|io|co|me|info|cc|top|xyz|app|dev|ai|uk|jp|hk|tw|us)(?![a-z0-9])';
const DOT = '[([{<]?[\\s-]*(?:dot|点|。|\\.)[\\s-]*[)\\]}>]?';
const AT_DOT = new RegExp(`[a-z0-9_%+-]+[\\s-]*[([{<]?[\\s-]*at[\\s-]*[)\\]}>]?[\\s-]*[a-z0-9-]+(?:[\\s-]*${DOT}[\\s-]*[a-z0-9-]+)*?[\\s-]*${DOT}[\\s-]*${TLD}`, 'gi');
const ZH_EMAIL = /[a-z0-9_%+-]*\s*[艾爱阿]特\s*[a-z0-9-]+(?:\s*[([{<]?\s*(?:dot|点|。|\.)\s*[)\]}>]?\s*[a-z0-9-]+)+|[a-z0-9_%+-]+\s*[艾爱阿]特\s*(?:163|126|139|188|yeah|qq|gmail|outlook|hotmail|foxmail|yahoo|icloud|sina|sohu|proton|protonmail)(?![a-z0-9])/gi;

const MONTH = '(?:0?[1-9]|1[0-2])';
const DAY_OF_MONTH = '(?:0?[1-9]|[12]\\d|3[01])';
const ONE_DATE = `(?:(?:19|20)\\d{2}[-/.年]${MONTH}(?:[-/.月]${DAY_OF_MONTH}[日号]?)?|${MONTH}月${DAY_OF_MONTH}[日号]|20\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01]))`;
const DATE_SOURCE = `(?<![\\d\\-/.·_])(?:${ONE_DATE}[-~至到—–]${ONE_DATE}|${ONE_DATE}|(?:19|20)\\d{2}[-~至到](?:(?:19|20)\\d{2}|1[3-9]|[2-9]\\d))(?![\\d]|[-/.·_]\\d)`;
const DATE = new RegExp(DATE_SOURCE, 'g');

const QQ_WORD = '(?<![a-z])(?:q\\s?q|扣扣|企鹅|加q|q号|q群)(?:\\s*(?:群号?|账号|帐号|号+码?))*';
const CUE_SEP = '[\\s:：=＝是为(（#＃\\[【「—–~_./-]*';
const QQ_ID_SOURCE = `${QQ_WORD}${CUE_SEP}(?!\\d{1,2}(?:\\.\\d{1,3}){1,3}(?!\\d)(?![\\d\\-.·_/]\\d|\\s+\\d))\\d[\\d\\s\\-.·_/~]{3,}\\d[)）\\]】」]?`;
const QQ_ID = new RegExp(QQ_ID_SOURCE, 'gi');
const YEAR_RANGE_NIAN = '(?:19|20)\\d{2}\\s*[-~至到–—]\\s*(?:(?:19|20)\\d{2}|\\d{2})\\s*年';
/**
 * The reference excerpt leaves `LABEL_SEP` undefined; it must consume exactly
 * what `CUE_SEP` consumes, otherwise the school-year guard after 手机/电话
 * would not see the same separators the id pattern would.
 */
const LABEL_SEP = CUE_SEP;
const LABEL_WORD = `(?<![a-z])(?:手机号+码?|(?:手机|电话)(?!${LABEL_SEP}${YEAR_RANGE_NIAN})|微信号*|薇信|威信|群号|账号|帐号|uin|q[\u200b-\u200d\u2060\ufeff]+q|vx|v信|wx|wechat|weixin)`;
const LABEL_ID = new RegExp(`${LABEL_WORD}${CUE_SEP}(?!\\d{1,2}(?:\\.\\d{1,3}){1,3}(?!\\d)(?![\\d\\-.·_/]\\d|\\s+\\d))\\d[\\d\\s\\-.·_/~至到—–]{3,}\\d[)）\\]】」]?`, 'gi');

/**
 * An account cue (QQ, 微信, 手机号, 群号, uin …): a version, port or date
 * written right after one is a number, not a version.
 *
 * Deliberately not global. Callers probe it with `.test()`, and a module level
 * `g` regex would hand the `lastIndex` of one probe to the next, so the same
 * text could answer true and then false.
 */
export const ACCOUNT_HINT = new RegExp(`(?:${QQ_WORD}|${LABEL_WORD})`, 'i');

/**
 * The same cue followed by the separators people put before a number
 * ("QQ：", "微信 ", "手机号="). Global on purpose, but it is only ever read
 * through `matchAllFromStart`, which rewinds it before every scan.
 */
const CUE_THEN_SEP = new RegExp(`(?:${ACCOUNT_HINT.source})${LABEL_SEP}`, 'gi');

const ZH_DIGITS: Readonly<Record<string, string>> = Object.freeze({
  零: '0', 〇: '0', 壹: '1', 贰: '2', 叁: '3', 肆: '4', 伍: '5', 陆: '6', 柒: '7', 捌: '8', 玖: '9',
  一: '1', 幺: '1', 二: '2', 两: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9',
});
const ZH_DIGIT = /[零〇壹贰叁肆伍陆柒捌玖一幺二两三四五六七八九]/g;
/**
 * Plain email spans. The reference uses `*` on both sides; `+` is kept here so
 * a lone "@" or "@ " fragment in prose is not treated as an address.
 */
const EMAIL_PIECE = /[^\s@]+@[^\s@]+/g;
const DIGIT_RUN = /[0-9零〇壹贰叁肆伍陆柒捌玖一幺二两三四五六七八九](?:[\s\-.。·・_‐-―−]*[0-9零〇壹贰叁肆伍陆柒捌玖一幺二两三四五六七八九])+/g;

/*
 * The three structured identifiers `src/privacy.ts` used to own. They moved
 * here so every identifier shape is decided by one rule set: a second copy in
 * privacy.ts meant a new category had to be added in two places, and the two
 * copies could drift on what counts as a match.
 */

/**
 * One optional separator between digits, never a run of them.
 *
 * `privacy.ts` allowed any number of separators, which made a comma-and-space
 * coordinate list (`155,107 155,157 197,132` in an SVG) read as an 18 digit id
 * card. Real identifiers are written with at most one separator per gap.
 */
const ID_SEP = "[\\s\\-_.:/|,·\\\\]?";
const ID_CARD = new RegExp(`(?<!\\d)\\d(?:${ID_SEP}\\d){16}${ID_SEP}[\\dXx](?!\\d)`, 'g');
const BANK_CARD = new RegExp(`(?<!\\d)[3-6](?:${ID_SEP}\\d){15,18}(?!\\d)`, 'g');
/** An address keeps its own separator rule: a door number may be written with spaces. */
const ADDRESS_SEP = "[\\s\\-_.:/|,·\\\\]*";
const STREET_ADDRESS = new RegExp(`[\\u4e00-\\u9fff]{1,12}(?:路|街|道|巷|胡同|里弄|弄|小区|花园|公寓|大厦|大楼)${ADDRESS_SEP}[\\d０-９一二三四五六七八九十百千]{1,6}${ADDRESS_SEP}(?:号|弄|栋|幢|单元|室|楼|层)`, 'g');

/**
 * A mainland mobile number, however its digits are spaced out.
 *
 * The dedicated rule exists because a bare digit run cannot tell a phone number from
 * an SVG coordinate list: `138 0013 8000` and `120 80 160` both hold eleven or five
 * digits, and only the `1[3-9]` shape says which one is an identifier.
 */
const PHONE = new RegExp(`(?<!\\d)1${ID_SEP}[3-9](?:${ID_SEP}\\d){9}(?!\\d)`, 'g');

/**
 * A card number is only hidden when it passes Luhn, so an order number that
 * happens to be 16 digits long stays readable.
 */
function passesLuhn(digits: string): boolean {
  let sum = 0;
  let alternate = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digits.charCodeAt(index) - 48;
    if (digit < 0 || digit > 9) return false;
    if (alternate) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    alternate = !alternate;
  }
  return sum % 10 === 0;
}

/*
 * ---------------------------------------------------------------------------
 * Stateless matching helpers.
 * ---------------------------------------------------------------------------
 */

/**
 * `String.prototype.matchAll` copies `lastIndex` from the source regex before
 * iterating, and `RegExp.prototype.test` / `exec` mutate it in place. Module
 * level regexes are therefore always rewound here, which is what keeps every
 * exported function free of state leakage between calls.
 */
function matchAllFromStart(pattern: RegExp, text: string): RegExpMatchArray[] {
  pattern.lastIndex = 0;
  return [...text.matchAll(pattern)];
}

function toSpan(match: RegExpMatchArray): TextSpan | null {
  const matched = match[0];
  const index = match.index;
  if (matched === undefined || index === undefined) return null;
  return { start: index, end: index + matched.length };
}

function collectSpans(pattern: RegExp, text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  for (const match of matchAllFromStart(pattern, text)) {
    const span = toSpan(match);
    if (span !== null) spans.push(span);
  }
  return spans;
}

function overlaps(left: TextSpan, right: TextSpan): boolean {
  return left.start < right.end && right.start < left.end;
}

function overlapsAny(span: TextSpan, others: readonly TextSpan[]): boolean {
  return others.some(other => overlaps(span, other));
}

/** Parts of `span` that no cover span claims, used to keep dates intact. */
function subtractSpans(span: TextSpan, covers: readonly TextSpan[]): TextSpan[] {
  const relevant = covers
    .filter(cover => overlaps(span, cover))
    .sort((left, right) => left.start - right.start);
  const parts: TextSpan[] = [];
  let cursor = span.start;
  for (const cover of relevant) {
    if (cover.start > cursor) parts.push({ start: cursor, end: Math.min(cover.start, span.end) });
    cursor = Math.max(cursor, cover.end);
    if (cursor >= span.end) break;
  }
  if (cursor < span.end) parts.push({ start: cursor, end: span.end });
  return parts.filter(part => part.end > part.start);
}

/** Digit count after separators are stripped: "138-0013-8000" counts as 11. */
function countDigits(value: string): number {
  SEPARATORS.lastIndex = 0;
  const compact = value.replace(SEPARATORS, "");
  let total = 0;
  for (const character of compact) {
    if (isAsciiDigit(character)) total += 1;
  }
  return total;
}

function isAsciiDigit(character: string): boolean {
  return character >= "0" && character <= "9";
}

/**
 * Narrows a span to its first and last digit. Runs may absorb surrounding
 * separators (" 13800138000"), and those separators must stay in the output
 * so masking does not glue unrelated text together.
 */
function trimToDigits(text: string, span: TextSpan): TextSpan | null {
  let start = span.start;
  let end = span.end;
  while (start < end && !isAsciiDigit(text[start] ?? "")) start += 1;
  while (end > start && !isAsciiDigit(text[end - 1] ?? "")) end -= 1;
  return start < end ? { start, end } : null;
}

/**
 * Folds full-width forms and Chinese numerals into ASCII before matching.
 * Without this, "幺三八" or "１３８" would look like plain prose to every
 * ASCII-only pattern above and leak a real number into a prompt.
 */
function normalizeForMatching(value: string): string {
  const folded = value.normalize("NFKC");
  ZH_DIGIT.lastIndex = 0;
  return folded.replace(ZH_DIGIT, character => ZH_DIGITS[character] ?? character);
}

/*
 * ---------------------------------------------------------------------------
 * Detection.
 * ---------------------------------------------------------------------------
 */

/**
 * Date-shaped runs are exempt from redaction: they carry no identity, and
 * masking them would make room digests unreadable. "2026-10-27", "10月27日",
 * the school year "2026-2027" and the compact "20261027" all qualify, while
 * "1234-5678-90" does not (no 19xx/20xx prefix) and stays redacted.
 */
function collectDateSpans(text: string): TextSpan[] {
  return collectSpans(DATE, text);
}

function collectDigitRunSpans(text: string, dateSpans: readonly TextSpan[], claimed: readonly TextSpan[]): PrivateSpan[] {
  const spans: PrivateSpan[] = [];
  for (const run of collectSpans(DIGIT_RUN, text)) {
    // Dates inside a longer run survive; only the leftover digits are judged.
    for (const segment of subtractSpans(run, dateSpans)) {
      const trimmed = trimToDigits(text, segment);
      if (trimmed === null) continue;
      if (overlapsAny(trimmed, claimed)) continue;
      // A run that separators split into short pieces is a list of numbers ("120 80 160"
      // in an SVG path), not one identifier. The shaped rules above already claimed the
      // spellings that are; only an unbroken run is left for this catch-all.
      if (/\s/.test(text.slice(trimmed.start, trimmed.end).replace(/[\-.。·・_‐-―−]/g, ""))) continue;
      if (countDigits(text.slice(trimmed.start, trimmed.end)) < MIN_PRIVATE_DIGITS) continue;
      spans.push({ ...trimmed, kind: "digit_run" });
    }
  }
  return spans;
}

/**
 * Collects every private span in one pass over the original text.
 *
 * A single pass (instead of chained `replace` calls) means overlapping matches
 * are resolved once, by priority, and the reported kinds never depend on how a
 * previous replacement happened to reshape the string.
 *
 * Cue-word identifiers (QQ / 手机号 / 群号 / uin ...) deliberately ignore the
 * date exemption: once someone writes "手机号", whatever digits follow are an
 * identifier, not a calendar entry.
 */
function collectPrivateSpans(text: string): PrivateSpan[] {
  const dateSpans = collectDateSpans(text);
  const claimed: PrivateSpan[] = [];
  const claim = (pattern: RegExp, kind: RedactionKind): void => {
    for (const span of collectSpans(pattern, text)) {
      if (overlapsAny(span, claimed)) continue;
      claimed.push({ ...span, kind });
    }
  };
  // The structured identifiers go first: a card number is also a long digit run,
  // and reporting it as `bank_card` is what lets a caller label it correctly.
  claim(ID_CARD, "id_card");
  for (const span of collectSpans(BANK_CARD, text)) {
    if (overlapsAny(span, claimed)) continue;
    const digits = text.slice(span.start, span.end).replace(/\D/g, "");
    if (digits.length < 16 || digits.length > 19 || !passesLuhn(digits)) continue;
    claimed.push({ ...span, kind: "bank_card" });
  }
  claim(STREET_ADDRESS, "street_address");
  claim(PHONE, "phone");
  claim(WECHAT, "wechat");
  claim(WXID, "wxid");
  claim(EMAIL_PIECE, "email");
  claim(AT_DOT, "at_dot");
  claim(ZH_EMAIL, "zh_email");
  claim(QQ_ID, "qq_id");
  claim(LABEL_ID, "labeled_id");
  for (const span of collectDigitRunSpans(text, dateSpans, claimed)) {
    if (!overlapsAny(span, claimed)) claimed.push(span);
  }
  return claimed;
}

function applySpans(text: string, spans: readonly TextSpan[], hidden: string): string {
  if (spans.length === 0) return text;
  const ordered = [...spans].sort((left, right) => left.start - right.start);
  let output = "";
  let cursor = 0;
  for (const span of ordered) {
    if (span.start < cursor) continue;
    output += text.slice(cursor, span.start) + hidden;
    cursor = span.end;
  }
  return output + text.slice(cursor);
}

function collectKinds(spans: readonly PrivateSpan[]): readonly string[] {
  return KIND_ORDER.filter(kind => spans.some(span => span.kind === kind));
}

/*
 * ---------------------------------------------------------------------------
 * Exports.
 * ---------------------------------------------------------------------------
 */

/**
 * Replaces every identifier-shaped part of `value` with `hidden` and keeps
 * dates as-is.
 *
 * The result is the normalized text (NFKC plus Chinese numeral folding), not
 * the byte-for-byte input: "一三八" is recognized precisely because it is
 * folded to "138" first, so the redacted output is normalized too.
 */
export function maskPrivate(value: string, hidden: string): string {
  const text = normalizeForMatching(value);
  return applySpans(text, collectPrivateSpans(text), hidden);
}

/** Same redaction as `maskPrivate`, plus the categories that actually fired. */
export function maskPrivateDetailed(value: string, hidden: string): RedactionResult {
  const text = normalizeForMatching(value);
  const spans = collectPrivateSpans(text);
  return { text: applySpans(text, spans, hidden), kinds: collectKinds(spans) };
}

/**
 * Redacts only the listed categories, each with its own marker, and leaves every
 * other identifier untouched.
 *
 * A caller that labels what it hides needs this: `maskPrivate` replaces every
 * category with one marker, so an id card and a plain digit run would read the
 * same. Categories not named in `labels` are skipped entirely, which is what
 * lets an output layer hide the structured identifiers and still run its own
 * digit rules over the rest.
 */
export function maskPrivateByKind(
  value: string,
  labels: Readonly<Partial<Record<RedactionKind, string>>>,
  fallback = "",
): string {
  const text = normalizeForMatching(value);
  const spans = collectPrivateSpans(text).filter(span => span.kind in labels);
  if (spans.length === 0) return text;
  const ordered = [...spans].sort((left, right) => left.start - right.start);
  let output = "";
  let cursor = 0;
  for (const span of ordered) {
    if (span.start < cursor) continue;
    output += text.slice(cursor, span.start) + (labels[span.kind] ?? fallback);
    cursor = span.end;
  }
  return output + text.slice(cursor);
}

/**
 * True when `value` may contain an identifier, i.e. when `maskPrivate` would
 * change anything. A text holding only dates reports false.
 */
export function looksPrivate(value: string): boolean {
  return collectPrivateSpans(normalizeForMatching(value)).length > 0;
}

/** True when `value` contains a date shape that redaction exempts. */
export function hasDate(value: string): boolean {
  return collectDateSpans(normalizeForMatching(value)).length > 0;
}

/**
 * Redacts bare digit runs only, leaving email/handle detection to the caller.
 *
 * Dates and short runs (including version numbers such as "9.0.8") survive;
 * runs of five or more digits after separator removal are replaced.
 */
export function maskDigitRuns(value: string, hidden: string): string {
  const text = normalizeForMatching(value);
  return applySpans(text, collectDigitRunSpans(text, collectDateSpans(text), []), hidden);
}

/**
 * Replaces QQ-cue identifiers ("扣扣 123456", "q群 123456789") with the
 * caller's own format. The returned text is normalized, so callers that need
 * byte-for-byte preservation should use `maskPrivate` instead.
 *
 * `String.prototype.replace` rewinds a global regex itself, so calling this
 * repeatedly cannot inherit a stale `lastIndex` from a previous call.
 */
export function replaceQqIds(value: string, replacement: string | ((match: string) => string)): string {
  const text = normalizeForMatching(value);
  return typeof replacement === "string"
    ? text.replace(QQ_ID, replacement)
    : text.replace(QQ_ID, matched => replacement(matched));
}

/**
 * Replaces label-cue identifiers ("手机号 138-0013-8000", "群号 123456789")
 * with the caller's own format. The returned text is normalized, so callers
 * that need byte-for-byte preservation should use `maskPrivate` instead.
 *
 * `String.prototype.replace` rewinds a global regex itself, so calling this
 * repeatedly cannot inherit a stale `lastIndex` from a previous call.
 */
export function replaceLabeledIds(value: string, replacement: string | ((match: string) => string)): string {
  const text = normalizeForMatching(value);
  return typeof replacement === "string"
    ? text.replace(LABEL_ID, replacement)
    : text.replace(LABEL_ID, matched => replacement(matched));
}

/**
 * True when an account cue ends right at `index` of `text`, with only
 * separators ("QQ：", "微信 ", "手机号=") between it and the digits there.
 *
 * Callers need this to tell a bare number from an identifier: "端口 8080" is
 * just a port, while in "QQ 端口 8080" the cue sits close enough that the same
 * digits are the account itself. Without the check, a port, a version or a
 * date that merely follows a cue word would be treated as a private number.
 *
 * Only the last 24 characters are scanned: a cue further away is not a label
 * for whatever digits follow it.
 */
export function cueAttachedAt(text: string, index: number): boolean {
  const from = Math.max(0, index - 24);
  for (const match of matchAllFromStart(CUE_THEN_SEP, text.slice(from))) {
    const span = toSpan(match);
    if (span !== null && from + span.end === index) return true;
  }
  return false;
}
