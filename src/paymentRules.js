import { normalizeText } from "./classifier.js";
import { parseMinorUnits } from "./normalize.js";

export const MISSING_ITEM_APPROVAL_THRESHOLD = 2000;
export const ACCOUNTS_APPROVAL_THRESHOLD = 30000;

const TICKET_PRICE_FIELDS = [
  "meal_price",
  "item_price",
  "missing_item_price",
  "spoiled_item_price",
  "unit_price",
  "refund_amount",
  "credit_amount",
  "amount",
];

const ORDER_PRICE_FIELDS = ["meal_price", "item_price", "unit_price"];

const NEGATIVE_PHOTO_PATTERNS = [
  /\bno\s+(?:photo|picture|pic|image)\b/i,
  /\bwithout\s+(?:a\s+)?(?:photo|picture|pic|image)\b/i,
  /\b(?:don'?t|do\s+not|didn'?t|did\s+not|cannot|can'?t)\s+(?:have|take|attach|send|share|upload)\s+(?:a\s+)?(?:photo|picture|pic|image)\b/i,
  /\bforgot\s+to\s+(?:take|attach|send)\s+(?:a\s+)?(?:photo|picture|pic|image)\b/i,
  /\b(?:will|i'?ll)\s+(?:send|share|attach|upload)\s+(?:a\s+)?(?:photo|picture|pic|image)\s+later\b/i,
  /\b(?:photo|picture|pic|image)\s+(?:is\s+)?(?:blurry|unclear|unreadable|missing|absent|unavailable|too\s+dark|corrupt)\b/i,
  /\b(?:blurry|unclear|unreadable)\s+(?:photo|picture|pic|image)\b/i,
];

const EXPLICIT_PHOTO_MARKER_PATTERNS = [
  /https?:\/\/\S+\.(?:jpg|jpeg|png|webp|gif|heic)(?:\?\S*)?/i,
  /\[(?:photo|image)\s+attached\]/i,
  /\b(?:photo|image)(?:\s+attached)?\s*:\s*\S+/i,
  /\b[\w-]+\.(?:jpg|jpeg|png|webp|gif|heic)\b/i,
];

const NON_CLEAR_PHOTO_STATUSES = new Set([
  "missing",
  "absent",
  "none",
  "ambiguous",
  "unclear",
  "blurry",
  "invalid",
  "unreadable",
]);

const PLACEHOLDER_PHOTO_STRINGS = new Set(["", "none", "n/a", "na", "null", "missing", "blurry", "unclear", "ambiguous"]);

export function isTruthyFlag(value) {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const norm = value.trim().toLowerCase();
    return norm === "true" || norm === "1" || norm === "yes";
  }
  return false;
}

export function formatEur(minorUnits) {
  const value = Number(minorUnits);
  return `€${(value / 100).toFixed(2)}`;
}

function isClearAttachmentEntry(entry) {
  if (typeof entry === "string") {
    const trimmed = entry.trim().toLowerCase();
    return trimmed.length > 0 && !PLACEHOLDER_PHOTO_STRINGS.has(trimmed);
  }
  if (!entry || typeof entry !== "object") return false;
  if (entry.clear === false || entry.ambiguous === true) return false;
  const status = String(entry.status ?? "").trim().toLowerCase();
  if (NON_CLEAR_PHOTO_STATUSES.has(status)) return false;
  const type = String(entry.type ?? entry.kind ?? entry.content_type ?? entry.mime_type ?? "").trim().toLowerCase();
  if (type && !/^(?:image|photo|img|jpeg|jpg|png|webp|heic)/.test(type)) {
    return false;
  }
  return Boolean(entry.url || entry.id || entry.filename || entry.name || type);
}

/**
 * Checks whether clear photo evidence is present on a spoiled-item ticket (BR-6, A-4, AC-12, AC-13).
 * Absent, negative, or ambiguous photo references return false so no money moves.
 */
export function hasClearPhotoEvidence(ticket) {
  if (!ticket || typeof ticket !== "object") return false;
  if (ticket.has_photo === false || ticket.photo_attached === false || ticket.photo_clear === false) {
    return false;
  }
  const photoStatus = String(ticket.photo_status ?? ticket.evidence_status ?? "").trim().toLowerCase();
  if (NON_CLEAR_PHOTO_STATUSES.has(photoStatus)) return false;

  if (ticket.has_photo === true || ticket.photo_attached === true) return true;

  for (const field of ["photo_url", "image_url", "photo"]) {
    if (typeof ticket[field] === "string") {
      const cleaned = ticket[field].trim().toLowerCase();
      if (cleaned && !PLACEHOLDER_PHOTO_STRINGS.has(cleaned)) return true;
    }
  }

  for (const field of ["attachments", "photos", "images"]) {
    if (Array.isArray(ticket[field]) && ticket[field].some(isClearAttachmentEntry)) {
      return true;
    }
  }

  const text = String(ticket.text ?? "").trim();
  if (!text) return false;
  if (NEGATIVE_PHOTO_PATTERNS.some((re) => re.test(text))) return false;
  return EXPLICIT_PHOTO_MARKER_PATTERNS.some((re) => re.test(text));
}

function collectDirectAmounts(record, fields) {
  const values = [];
  for (const field of fields) {
    if (!record || record[field] === undefined || record[field] === null || record[field] === "") {
      continue;
    }
    const parsed = parseMinorUnits(record[field]);
    if (parsed === null || parsed <= 0) {
      return { invalid: true, values: [] };
    }
    values.push(parsed);
  }
  return { invalid: false, values };
}

function itemNameOf(item) {
  return String(item?.name ?? item?.meal ?? item?.title ?? item?.item ?? item?.id ?? "").trim();
}

function itemPriceOf(item) {
  for (const key of ["price", "unit_price", "amount", "price_minor"]) {
    if (item && item[key] !== undefined && item[key] !== null && item[key] !== "") {
      const parsed = parseMinorUnits(item[key]);
      return parsed !== null && parsed > 0 ? parsed : null;
    }
  }
  return null;
}

function resolveFromOrderItems(ticket, order) {
  const lists = [order?.items, order?.line_items, order?.meals];
  const items = lists.find((list) => Array.isArray(list) && list.length > 0);
  if (!items) return null;

  const explicitName = normalizeText(
    ticket?.missing_item ?? ticket?.spoiled_item ?? ticket?.item ?? ticket?.meal ?? "",
  );
  const ticketText = ` ${normalizeText(ticket?.text ?? "").replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim()} `;

  const matched = items.filter((item) => {
    const name = normalizeText(itemNameOf(item)).replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
    if (!name) return false;
    if (explicitName && (name === explicitName || name.includes(explicitName) || explicitName.includes(name))) {
      return true;
    }
    return ticketText.includes(` ${name} `);
  });

  const target = matched.length > 0 ? matched : items.length === 1 ? items : [];
  if (target.length === 0) return null;

  const prices = target.map(itemPriceOf);
  if (prices.some((p) => p === null)) return { amount: null, reason: "indeterminate_price" };
  const unique = [...new Set(prices)];
  if (unique.length !== 1) return { amount: null, reason: "conflicting_amounts" };
  return { amount: unique[0], reason: null, source: "order_item" };
}

/**
 * Resolves an unambiguous single-meal price in integer EUR minor units.
 * Never guesses from order.total alone (BR-12, AC-21).
 */
export function resolveMealAmount({ ticket, order }) {
  const fromTicket = collectDirectAmounts(ticket, TICKET_PRICE_FIELDS);
  if (fromTicket.invalid) return { amount: null, reason: "invalid_amount" };

  const fromOrder = collectDirectAmounts(order, ORDER_PRICE_FIELDS);
  if (fromOrder.invalid) return { amount: null, reason: "invalid_amount" };

  const directUnique = [...new Set([...fromTicket.values, ...fromOrder.values])];
  if (directUnique.length > 1) return { amount: null, reason: "conflicting_amounts" };
  if (directUnique.length === 1) {
    return {
      amount: directUnique[0],
      reason: null,
      source: fromTicket.values.length > 0 ? "ticket" : "order",
    };
  }

  const fromItems = resolveFromOrderItems(ticket, order);
  if (fromItems) return fromItems;

  return { amount: null, reason: "indeterminate_price" };
}

/**
 * Determines required approval channels for a refund or store credit (BR-7, BR-8, BR-9, BR-10).
 * - office- customers always require Tomás in #office-orders (BR-9).
 * - Missing-item refunds strictly > 2000 minor units (€20.00) require Aoife in #accounts (BR-7).
 * - Non-missing refunds/credits (including spoiled-item card refunds) >= 30000 minor units (€300.00)
 *   require Aoife in #accounts (BR-8).
 * - When both apply, dual approval is required (BR-10).
 */
export function requiredApprovalChannels({ customerId, amount, isMissingItem = false }) {
  const channels = [];
  if (String(customerId ?? "").startsWith("office-")) {
    channels.push("office-orders");
  }
  if (Number.isInteger(amount)) {
    const needsAccounts = isMissingItem
      ? amount > MISSING_ITEM_APPROVAL_THRESHOLD
      : amount >= ACCOUNTS_APPROVAL_THRESHOLD;
    if (needsAccounts) {
      channels.push("accounts");
    }
  }
  return channels;
}

const EUR_AMOUNT_RE =
  /(?:€|\beur\s*)\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\b|\b(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*(?:euros?|eur)\b/gi;
const MINOR_AMOUNT_RE = /\b(\d{1,9})\s*(?:cents?|pence|minor\s+units?)\b/gi;
const REFUND_KEYWORD_RE = /\brefund(?:s|ed|ing)?\b/i;

function parseEurMatch(match) {
  const eurosRaw = (match[1] ?? match[3] ?? "").replace(/,/g, "");
  const centsRaw = match[2] ?? match[4] ?? "";
  if (!/^\d+$/.test(eurosRaw)) return null;
  const euros = Number(eurosRaw);
  const cents = centsRaw === "" ? 0 : Number(centsRaw.padEnd(2, "0"));
  const total = euros * 100 + cents;
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

/**
 * Extracts a single unambiguous refund amount (EUR minor units) from ticket text
 * when a refund keyword is present. Used only for routing to approval gates (never auto-payout).
 */
export function extractRefundAmountFromText(text) {
  const raw = String(text ?? "");
  if (!REFUND_KEYWORD_RE.test(raw)) return null;
  const values = [];
  for (const match of raw.matchAll(EUR_AMOUNT_RE)) {
    const val = parseEurMatch(match);
    if (val !== null) values.push(val);
  }
  for (const match of raw.matchAll(MINOR_AMOUNT_RE)) {
    const val = parseMinorUnits(match[1]);
    if (val !== null && val > 0) values.push(val);
  }
  const unique = [...new Set(values)];
  return unique.length === 1 ? unique[0] : null;
}
