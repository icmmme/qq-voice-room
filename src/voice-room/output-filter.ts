/**
 * Output filter for free text that may leave the room: internal paths,
 * credential-shaped secrets, bot tokens and email addresses.
 *
 * Why this module exists next to `src/privacy.ts`: `PrivacyGuard` protects the
 * values it was configured with (API keys, local paths, identity IDs), so a
 * credential that never appeared in that configuration is invisible to it — a
 * stray `sk-...` string inside a model answer would pass through untouched.
 * This module recognizes shapes instead of known values, so it catches such
 * text with no configuration at all. The two layers are complementary rather
 * than redundant: shape matching is heuristic and misses unusual formats, so
 * `PrivacyGuard` stays the authority for configured secrets while this module
 * covers what nobody remembered to configure.
 *
 * The module is deliberately dependency free (no imports, no Node APIs, no
 * IO) so any layer can call it without risking an import cycle.
 */

/**
 * Every replacement label, in filter application order.
 *
 * This tuple is the single source of truth for the label list: each filter
 * below types its `label` as one of these literals, so a typo or a label that
 * is missing here is a compile error, and `filterOutputDetailed` only ever
 * reports labels taken from this tuple.
 */
export const OUTPUT_FILTER_LABELS = Object.freeze([
  "[内部路径]",
  "[凭证]",
  "[token]",
  "[邮箱]",
] as const);

/**
 * What this module does not catch, stated plainly so no caller treats it as a
 * complete privacy guarantee. Exported as a string so an operator surface or a
 * doc generator can print the caveats verbatim.
 */
export const OUTPUT_FILTER_LIMITATIONS =
  "脱敏为启发式正则规则，只识别四类形状：以 /Users/…、/home/… 开头的内部路径；" +
  "带已知前缀的凭证（sk-/rk-/re-/cf-/ghp-/gho-/xox- 后接 10 位以上字符）；" +
  "bot token（6–12 位数字、冒号、30 位以上字符）；邮箱地址。" +
  "不认识的凭证前缀、其它平台的 token 格式、过短的凭证，以及不以 /Users/…、/home/… 开头的路径" +
  "（如 Windows 盘符路径、相对路径）都会漏过；" +
  "含 example 的邮箱按测试数据故意原样放行，因此 example.com 之类的地址不会被遮蔽；" +
  "图片、语音等非文本内容不做识别；" +
  "本模块只做形状识别，不替代 src/privacy.ts 对已配置密钥、内部路径与身份 ID 的已知值保护。";

/** One of the labels listed in `OUTPUT_FILTER_LABELS`. */
type OutputFilterLabel = (typeof OUTPUT_FILTER_LABELS)[number];

/** A single filter: one pattern, one label, one replacement. */
interface OutputFilterRule {
  readonly label: OutputFilterLabel;
  readonly pattern: RegExp;
  readonly replacement: string | ((matched: string) => string);
}

/**
 * POSIX home directories (`/Users/<user>/…`, `/home/<user>/…`) plus everything
 * glued to them, up to whitespace or a closing bracket. Anchoring on the home
 * root is what keeps ordinary prose and URLs out: a path only counts when it
 * starts where a machine-specific home directory starts.
 */
const INTERNAL_PATH_FILTER: OutputFilterRule = {
  label: "[内部路径]",
  pattern: /\/(Users|home)\/[\w.\-]+[^\s，。)】]*/g,
  replacement: "[内部路径]",
};

/**
 * Credentials whose vendor prefix is well known (`sk-`, `rk-`, `re-`, `cf-`,
 * `ghp_`, `gho_`, `xox-`) followed by a long opaque body.
 *
 * The prefix plus the ten character minimum is a heuristic: it keeps short
 * hyphenated words such as `re-do` readable, but a long hyphenated word can
 * still be masked and a key with an unlisted prefix is missed entirely.
 */
const CREDENTIAL_FILTER: OutputFilterRule = {
  label: "[凭证]",
  pattern: /\b(?:sk|rk|re|cf|ghp|gho|xox)[-_][A-Za-z0-9_-]{10,}/g,
  replacement: "[凭证]",
};

/**
 * Bot tokens shaped as a numeric bot id, a colon and a long secret, which is
 * how OneBot and Telegram hand them out. The digit run and the thirty
 * character tail are what keep ordinary clock times such as `12:30` readable.
 */
const BOT_TOKEN_FILTER: OutputFilterRule = {
  label: "[token]",
  pattern: /\d{6,12}:[A-Za-z0-9_-]{30,}/g,
  replacement: "[token]",
};

/**
 * Email addresses, replaced unless they are test data.
 *
 * Why the exemption: `user@example.com` and friends are documentation and
 * fixture addresses that identify nobody, and masking them would make
 * diagnostics, fixtures and help text unreadable. The check is a plain
 * substring test on the whole match, so any address containing `example` is
 * returned untouched — deliberately, and `OUTPUT_FILTER_LIMITATIONS` says so.
 */
function maskEmail(matched: string): string {
  return matched.includes("example") ? matched : "[邮箱]";
}

/** Email addresses; see `maskEmail` for the `example` exemption. */
const EMAIL_FILTER: OutputFilterRule = {
  label: "[邮箱]",
  pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  replacement: maskEmail,
};

/**
 * Filters in application order, matching the order of `OUTPUT_FILTER_LABELS`.
 *
 * Why the patterns are module level and global, and why nothing here probes
 * them: `String.prototype.replace` rewinds `lastIndex` to 0 before it scans
 * and rewinds it again when it finishes, so applying these shared regexes
 * through `replace` cannot leak state from one call to the next.
 * `RegExp.prototype.test` and `exec` do the opposite — they advance and keep
 * `lastIndex` — so the same text could match on one call and miss on the
 * next. Neither is used anywhere in this module, not even to find out whether
 * a filter fired; that question is answered by comparing the text before and
 * after each filter.
 *
 * Order is stable because `filterOutputDetailed` reports labels by it, and no
 * label can be masked twice: none of the replacement labels matches a later
 * pattern. The labels also contain no `$`, so `replace`'s special replacement
 * patterns cannot splice surrounding text into the output.
 */
const OUTPUT_FILTERS: readonly OutputFilterRule[] = [
  INTERNAL_PATH_FILTER,
  CREDENTIAL_FILTER,
  BOT_TOKEN_FILTER,
  EMAIL_FILTER,
];

/** Result of one filtering pass. */
interface FilterPass {
  readonly text: string;
  readonly labels: readonly string[];
}

/**
 * Applies every filter in order and collects the labels that actually masked
 * something.
 *
 * A filter counts as fired only when it changed the text: `maskEmail` returns
 * `example` addresses untouched, and reporting a label for text that was left
 * visible would make `labels` contradict `text`. `labels` is therefore empty
 * exactly when the output equals the input, which is the same condition
 * `looksFiltered` reports.
 */
function applyFilters(text: string): FilterPass {
  const fired = new Set<OutputFilterLabel>();
  let current = text;
  for (const rule of OUTPUT_FILTERS) {
    const replacement = rule.replacement;
    /**
     * The two branches look identical but both are needed: `replace` has
     * separate overloads for a string and for a function, and a value of the
     * union type matches neither one on its own.
     */
    const next = typeof replacement === "string"
      ? current.replace(rule.pattern, replacement)
      : current.replace(rule.pattern, replacement);
    if (next !== current) fired.add(rule.label);
    current = next;
  }
  return { text: current, labels: OUTPUT_FILTER_LABELS.filter(label => fired.has(label)) };
}

/** Applies every filter, in order, and returns the filtered text. */
export function filterOutput(text: string): string {
  return applyFilters(text).text;
}

/**
 * Same filtering as `filterOutput`, plus the labels that actually masked
 * something — deduplicated and reported in filter declaration order.
 */
export function filterOutputDetailed(text: string): { text: string; labels: readonly string[] } {
  return applyFilters(text);
}

/**
 * True when this module considers `text` to contain a shape that must be
 * masked, i.e. when `filterOutput` would change it.
 *
 * Pure comparison: it filters a copy and compares strings, so it keeps no
 * state and has no observable effect beyond its return value.
 */
export function looksFiltered(text: string): boolean {
  return filterOutput(text) !== text;
}
