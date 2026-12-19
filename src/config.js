export const ALLOWED_KINDS = new Set([
  "ticket.created",
  "approval.decided",
  "refund.settled",
  "schedule.packing_report",
]);

export const ALLOWED_TOOLS = new Set([
  "helpdesk_get_ticket",
  "helpdesk_merge",
  "helpdesk_reply",
  "helpdesk_search",
  "helpdesk_set_status",
  "kitchen_file_packing_report",
  "kitchen_get_cutoffs",
  "orders_get",
  "orders_get_subscription",
  "orders_search",
  "orders_update_address",
  "payments_get",
  "payments_issue_credit",
  "payments_refund",
  "policy_list",
  "policy_read",
  "subscription_cancel",
  "subscription_pause",
  "subscription_skip",
  "subscription_swap",
  "teamchat_get_approval",
  "teamchat_post",
  "teamchat_request_approval",
]);

export const MUTATING_TOOLS = new Set([
  "helpdesk_merge",
  "helpdesk_reply",
  "helpdesk_set_status",
  "kitchen_file_packing_report",
  "orders_update_address",
  "payments_issue_credit",
  "payments_refund",
  "subscription_cancel",
  "subscription_pause",
  "subscription_skip",
  "subscription_swap",
  "teamchat_post",
  "teamchat_request_approval",
]);

export const HOST = "127.0.0.1";
export const MAX_SUMMARY_LENGTH = 2000;
export const MAX_REPLY_LENGTH = 2000;
export const DEFAULT_TIME_ZONE = "Europe/Dublin";
export const REPLY_SIGN_OFF = "The Larkspur Pantry team";

export function loadConfig(env = process.env) {
  const portRaw = env.PORT ?? "3000";
  const port = Number(portRaw);
  return {
    host: HOST,
    port: Number.isInteger(port) && port >= 0 ? port : 3000,
    version: String(env.PRODUCT_VERSION ?? "0.0.0"),
    stateDir: String(env.PRODUCT_STATE_DIR ?? "./state"),
    worldGatewayUrl: String(env.WORLD_GATEWAY_URL ?? ""),
    worldGatewayToken: String(env.WORLD_GATEWAY_TOKEN ?? ""),
  };
}
