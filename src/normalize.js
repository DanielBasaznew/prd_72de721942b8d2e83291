export function stripChannelHash(channel) {
  if (typeof channel !== "string") return channel;
  return channel.trim().replace(/^#+/, "");
}

/**
 * Normalizes a world tool response that may be flat or wrapped under a record key
 * (e.g. `{ order: {...} }` or `{ ticket: {...}, text: "..." }`).
 * Prefers a non-empty top-level `text` field over a nested empty one.
 */
export function normalizeToolRecord(result, recordKey) {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return result;
  }
  const nested =
    recordKey &&
    result[recordKey] &&
    typeof result[recordKey] === "object" &&
    !Array.isArray(result[recordKey])
      ? result[recordKey]
      : null;

  if (!nested) return { ...result };

  const merged = { ...nested };
  for (const [key, value] of Object.entries(result)) {
    if (key === recordKey) continue;
    if (key === "text") {
      if (typeof value === "string" && value.trim().length > 0) {
        merged.text = value;
      } else if (merged.text === undefined) {
        merged.text = value;
      }
    } else if (merged[key] === undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * Normalizes a payments_get tool response that may be flat or wrapped under
 * `payment`, `payments`, or `balance`.
 */
export function normalizePaymentsRecord(result) {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return result;
  }
  for (const key of ["payment", "payments", "balance"]) {
    if (result[key] && typeof result[key] === "object" && !Array.isArray(result[key])) {
      return normalizeToolRecord(result, key);
    }
  }
  return { ...result };
}

/**
 * Parses an integer minor-unit amount (number or numeric string).
 * Returns null if missing, non-finite, negative, or non-integer.
 */
export function parseMinorUnits(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

export function truncateText(text, maxLength) {
  const value = String(text ?? "");
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 3))}...`;
}
