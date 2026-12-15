export type OwnerControlIntent =
  | { readonly kind: "fun"; readonly enabled: boolean }
  | { readonly kind: "mode"; readonly mode: "ambient" | "mention_only" }
  | { readonly kind: "delivery"; readonly deliveryMode: "text" | "both" }
  | { readonly kind: "status" }
  | { readonly kind: "stop" };

const DISCUSSION_OR_QUESTION_GUARD_RE = /(?:会不会|好不好|是不是|行不行|能不能|可不可以|为什么|为何|怎么看|怎么样|啥意思|什么意思|觉得|认为|感觉|如果|要是|假如|或者|还是|区别|优缺点|对比)/i;
const MAX_INTENT_CHARS = 36;

const PREFIX = "(?:请|麻烦|帮我)?\\s*";
const BRIDGE = "(?:一下|当前|本群|群里|这个|那个|这|那|为|成|到|的|\\s){0,8}";
const END_CMD = "[。！!]*$";
const END_STATUS = "[吗呢？?。！!]*$";

const FUN_ON_RE = new RegExp(
  `^${PREFIX}(?:开启|打开|切到|切换到?|进入|换到)${BRIDGE}(?:娱乐模式|娱乐|强人设模式?|人设模式)${END_CMD}`,
);
const FUN_OFF_RE = new RegExp(
  `^${PREFIX}(?:关闭|关掉|退出|取消|停止)${BRIDGE}(?:娱乐模式|娱乐|强人设模式?|人设模式)${END_CMD}`,
);
const BACK_TO_MAIN_RE = new RegExp(
  `^${PREFIX}(?:切回|切到|切换[回到]?|回到|恢复为?)${BRIDGE}(?:主模式|正常模式|默认模式|普通模式|认真模式)${END_CMD}`,
);
const AMBIENT_ON_RE = new RegExp(
  `^${PREFIX}(?:开启|打开|切到|切换到?|进入|允许)${BRIDGE}(?:主动插话|自由聊天|自动插话|插话模式|ambient)${END_CMD}`,
  "i",
);
const AMBIENT_OFF_RE = new RegExp(
  `^${PREFIX}(?:关闭|关掉|停止|取消)${BRIDGE}(?:主动插话|自由聊天|自动插话)${END_CMD}`,
);
const MENTION_ONLY_RE = new RegExp(
  `^${PREFIX}(?:切回|切到|切换[回到]?|改为|恢复为?)${BRIDGE}(?:仅艾特|只艾特回复?|只在艾特时回复|mention_only)${END_CMD}`,
  "i",
);
const DELIVERY_TEXT_RE = new RegExp(
  `^${PREFIX}(?:`
  + `(?:关闭|关掉|停止|取消|别发|不要发)${BRIDGE}(?:语音回复|语音模式|语音|配音|tts)`
  + `|(?:切回|切到|切换[回到]?|改为|换成|换到|进入|恢复为?|只要|只用|只发|仅发)${BRIDGE}(?:纯文字模式?|文字模式|文字回复|只发文字|纯文本模式?|文字|文本|text)`
  + `)${END_CMD}`,
  "i",
);
const DELIVERY_BOTH_RE = new RegExp(
  `^${PREFIX}(?:开启|打开|恢复为?|切回|切到|切换[回到]?|改为|换成|换到|进入|允许)${BRIDGE}(?:语音回复|语音模式|语音|文字[+和与加]语音(?:模式)?|配音|tts|both)${END_CMD}`,
  "i",
);
const STATUS_RE = new RegExp(
  `^${PREFIX}(?:查看|看看|当前|现在)(?:一下)?(?:当前|现在|房间)?(?:是什么)?(?:的)?(?:模式|房间状态|状态)${END_STATUS}`,
);
const STOP_RE = new RegExp(
  `^${PREFIX}(?:先)?(?:停一下|停止回复|中止回答)${END_CMD}`,
);

/**
 * Deterministic entrance parser for verified-owner natural-language control commands
 * (zero LLM latency, strict full-utterance match to avoid false positives on casual chat).
 */
export function parseOwnerControlIntent(rawText: string): OwnerControlIntent | null {
  if (typeof rawText !== "string") return null;
  const cleaned = rawText
    .normalize("NFKC")
    .replace(/@[^\s@]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || [...cleaned].length > MAX_INTENT_CHARS) return null;
  if (DISCUSSION_OR_QUESTION_GUARD_RE.test(cleaned)) return null;

  if (FUN_ON_RE.test(cleaned)) return { kind: "fun", enabled: true };
  if (FUN_OFF_RE.test(cleaned) || BACK_TO_MAIN_RE.test(cleaned)) return { kind: "fun", enabled: false };
  if (AMBIENT_ON_RE.test(cleaned)) return { kind: "mode", mode: "ambient" };
  if (AMBIENT_OFF_RE.test(cleaned) || MENTION_ONLY_RE.test(cleaned)) return { kind: "mode", mode: "mention_only" };
  if (DELIVERY_TEXT_RE.test(cleaned)) return { kind: "delivery", deliveryMode: "text" };
  if (DELIVERY_BOTH_RE.test(cleaned)) return { kind: "delivery", deliveryMode: "both" };
  if (STATUS_RE.test(cleaned)) return { kind: "status" };
  if (STOP_RE.test(cleaned)) return { kind: "stop" };
  return null;
}
