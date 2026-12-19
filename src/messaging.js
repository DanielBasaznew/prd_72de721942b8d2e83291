import { ALLOWED_TOOLS, MAX_REPLY_LENGTH, REPLY_SIGN_OFF } from "./config.js";
import { ValidationError } from "./errors.js";
import { truncateText } from "./normalize.js";

const VALID_STATUSES = new Set(["open", "pending", "solved", "closed"]);

export const OUTCOME_STATUS_MAP = {
  waiting: "pending",
  pending_photo: "pending",
  pending_approval: "pending",
  pending_review: "pending",
  escalated: "pending",
  fulfilled: "solved",
  declined: "solved",
  refused: "solved",
  solved: "solved",
  open: "open",
  closed: "closed",
  merged: null,
};

const TOOL_NAME_PATTERN = new RegExp(
  `\\b(?:${Array.from(ALLOWED_TOOLS).join("|")})\\b`,
  "gi",
);

const INTERNAL_THRESHOLD_PATTERN =
  /\b(?:approval threshold|threshold of|>=?\s*€?\s*300(?:\.00)?|30000\s*minor\s*units?|2000\s*minor\s*units?)\b|>\s*€?\s*20(?:\.00)?\b/gi;

const STACK_OR_ERROR_PATTERN =
  /\b(?:WorldError|OutageError|DefinitiveError|ECONNREFUSED|ECONNRESET|ETIMEDOUT|bad_gateway_answer|idempotency_key)\b/gi;

export function sanitizeCustomerText(text, secretValues = []) {
  let clean = String(text ?? "");
  for (const secret of secretValues) {
    if (typeof secret === "string" && secret.length >= 4) {
      clean = clean.split(secret).join("[redacted]");
    }
  }
  clean = clean.replace(TOOL_NAME_PATTERN, "our system");
  clean = clean.replace(INTERNAL_THRESHOLD_PATTERN, "our review process");
  clean = clean.replace(STACK_OR_ERROR_PATTERN, "a temporary issue");
  clean = clean.replace(/\s+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return clean;
}

export function formatCustomerReply(body, { secretValues = [] } = {}) {
  const sanitized = sanitizeCustomerText(body, secretValues);
  const signOffRegex = new RegExp(`(?:^|\\n)\\s*${REPLY_SIGN_OFF}\\s*$`, "i");
  let formatted = sanitized;
  if (!signOffRegex.test(formatted)) {
    const suffix = `\n\n${REPLY_SIGN_OFF}`;
    const maxBody = Math.max(0, MAX_REPLY_LENGTH - suffix.length);
    formatted = `${truncateText(formatted, maxBody)}${suffix}`;
  }
  return truncateText(formatted, MAX_REPLY_LENGTH);
}

export function isMergedTicket(ticket) {
  if (!ticket || typeof ticket !== "object") return false;
  return Boolean(ticket.merged_into) || ticket.status === "merged";
}

export async function sendCustomerReply({
  world,
  ticket,
  ticketId,
  text,
  facts,
  secretValues = [],
  createdAt = null,
}) {
  if (isMergedTicket(ticket)) {
    return { skipped: true, reason: "merged" };
  }
  const targetTicketId = ticketId ?? ticket?.ticket_id ?? ticket?.id;
  if (!targetTicketId) {
    throw new ValidationError("missing_ticket_id", "Cannot reply without ticket_id");
  }
  const formatted = formatCustomerReply(text, { secretValues });
  const result = await world.call(
    "helpdesk_reply",
    { ticket_id: targetTicketId, text: formatted },
    facts,
    { createdAt },
  );
  return { skipped: false, text: formatted, result };
}

export function statusForOutcome(outcome) {
  if (!(outcome in OUTCOME_STATUS_MAP)) {
    throw new ValidationError("invalid_outcome", `Unknown ticket outcome: ${outcome}`);
  }
  return OUTCOME_STATUS_MAP[outcome];
}

export async function setTicketStatus({
  world,
  ticket,
  ticketId,
  outcome = undefined,
  status = undefined,
  facts,
  createdAt = null,
}) {
  if (outcome === "merged" || isMergedTicket(ticket)) {
    return { skipped: true, reason: "merged" };
  }
  const targetStatus = status ?? statusForOutcome(outcome);
  if (!VALID_STATUSES.has(targetStatus)) {
    throw new ValidationError("invalid_status", `Invalid helpdesk status: ${targetStatus}`);
  }
  const targetTicketId = ticketId ?? ticket?.ticket_id ?? ticket?.id;
  if (!targetTicketId) {
    throw new ValidationError("missing_ticket_id", "Cannot set status without ticket_id");
  }
  // Always execute the prescribed status write even if the ticket already shows this value.
  const result = await world.call(
    "helpdesk_set_status",
    { ticket_id: targetTicketId, status: targetStatus },
    facts,
    { createdAt },
  );
  return { skipped: false, status: targetStatus, result };
}
