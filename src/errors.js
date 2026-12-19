export class OutageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OutageError";
    this.code = code;
  }
}

export class DefinitiveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DefinitiveError";
    this.code = code;
  }
}

export class ValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ValidationError";
    this.code = code;
  }
}

export class DisallowedToolError extends DefinitiveError {
  constructor(tool) {
    super("disallowed_tool", `Tool is not allowed: ${tool}`);
    this.name = "DisallowedToolError";
    this.tool = tool;
  }
}

const DEFINITIVE_CODES = new Set([
  "not_found",
  "invalid",
  "invalid_args",
  "invalid_argument",
  "invalid_request",
  "bad_request",
  "schema_error",
  "validation_error",
  "channel_unknown",
  "ticket_merged",
  "exceeds_remaining",
  "forbidden",
  "cross_account",
  "already_merged",
  "already_settled",
  "already_cancelled",
  "already_canceled",
  "not_eligible",
  "disallowed_tool",
  "unknown_tool",
  "missing_facts",
]);

export function isDefinitiveErrorCode(code) {
  if (!code || typeof code !== "string") return false;
  const normalized = code.toLowerCase();
  if (DEFINITIVE_CODES.has(normalized)) return true;
  if (normalized.endsWith("_not_found")) return true;
  if (normalized.startsWith("invalid_")) return true;
  return false;
}
