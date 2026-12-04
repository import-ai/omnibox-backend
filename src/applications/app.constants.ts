export const WECHAT_OA_APP_ID = 'wechat_oa_bot';

/** Assistants that get an in-app unbind message, keyed by bot push path.
 * `wechat_bot` (WeChat archive assistant) is intentionally absent. */
export const UNBIND_NOTIFICATION_PATHS: Record<string, string> = {
  [WECHAT_OA_APP_ID]: '/api/v1/wechat_oa/unbound',
  qq_bot: '/api/v1/qq/unbound',
  telegram_bot: '/api/v1/telegram/unbound',
  wechat_clawbot: '/api/v1/wechat_clawbot/unbound',
};
