/**
 * The only texts a failed operation may put in the group.
 *
 * Every string here is fixed: a reason is selected from a closed set of host codes, never
 * interpolated from an exception, a model answer, a tool result, a path or a credential.
 * An unexpected reason falls back to `incomplete`, so a new failure can only ever widen
 * what is logged, never what the group is told.
 */

const notices = {
  quota: "主模型额度暂不可用，现在无法继续回答，请稍后再试。",
  authentication: "主模型凭据不可用，请管理员检查登录状态。",
  service: "回答服务暂时连接不上，请稍后再试。",
  overload: "回答服务当前繁忙，请稍后再试。",
  rate_limit: "回答服务当前限流，请稍后再试。",
  no_progress: "这次回答等待太久，已停止，请稍后再试。",
  incomplete: "这次没能完成回答，请稍后再试。",
  invalid_payload: "这次生成的内容没能通过校验，请稍后再试。",
  request_failed: "回答服务请求失败，请稍后再试。",
  aborted: "这次操作已中止。",
  deadline: "这次回答等待太久，已停止，请稍后再试。",
  budget: "本群当前回答额度已用完，请稍后再试。",
  context_budget: "这次资料太多，无法完整处理，请分成几次发送。",
  cancelled: "这次回答已取消。",
  privacy_rejected: "这条内容没能通过隐私校验，未发送。",
  answer_invalid: "这次生成的回答格式无效，请稍后再试。",
  account_offline: "当前账号不在线，请稍后再试。",
  digest_busy: "今日词卡正在生成中，请稍后再试。",
  digest_disabled: "每日词卡当前未启用。",
  digest_failed: "今日词卡生成失败，请稍后再试；详情见服务端日志。",
  digest_worker_not_ready: "今日词卡已生成并暂存，待账号恢复在线后自动发送。",
  send_uncertain: "刚才回复是否送达还没确认，我先不重复发送，请检查聊天记录。",
  unknown: "这次操作没能完成，请稍后再试。",
} as const;

export type UserNoticeCode = keyof typeof notices;

/** The fixed text for one host code. */
export const userNotice = (code: UserNoticeCode): string => notices[code];

/** Every code, for tests that assert a mapping is total. */
export const USER_NOTICE_CODES = Object.freeze(Object.keys(notices) as UserNoticeCode[]);

const isNoticeCode = (value: unknown): value is UserNoticeCode =>
  typeof value === "string" && Object.hasOwn(notices, value);

/**
 * Maps an internal failure code to the code whose text the group may see. A code that is
 * not a notice code, or not a code at all, becomes `incomplete` rather than reaching the group.
 */
export function noticeCodeFor(reason: unknown): UserNoticeCode {
  return isNoticeCode(reason) ? reason : "incomplete";
}

/** The text for an internal failure code, safe to send whatever the code turned out to be. */
export const noticeForReason = (reason: unknown): string => userNotice(noticeCodeFor(reason));

/**
 * A digest failure reason for the group. The scheduler stores the raw error message, which
 * can carry model output, so only the closed set of digest codes is ever shown.
 */
const DIGEST_CODES = new Set<UserNoticeCode>(["digest_busy", "digest_disabled", "digest_failed", "digest_worker_not_ready"]);

export function digestNoticeForReason(reason: unknown): string {
  return isNoticeCode(reason) && DIGEST_CODES.has(reason) ? notices[reason] : notices.digest_failed;
}
