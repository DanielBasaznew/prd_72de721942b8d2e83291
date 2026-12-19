import { classifyTicketText } from "../classifier.js";
import { isMergedTicket } from "../messaging.js";
import { normalizeToolRecord } from "../normalize.js";
import { hasClearPhotoEvidence } from "../paymentRules.js";

function extractIdList(result, keys) {
  if (Array.isArray(result)) return result;
  if (!result || typeof result !== "object") return [];
  for (const key of keys) {
    if (Array.isArray(result[key])) return result[key];
  }
  return [];
}

export function extractTicketIds(result) {
  const list = extractIdList(result, ["ticket_ids", "tickets", "ids", "results"]);
  return list
    .map((item) => (typeof item === "string" ? item.trim() : String(item?.ticket_id ?? item?.id ?? "").trim()))
    .filter(Boolean);
}

export function extractOrderIds(result) {
  const list = extractIdList(result, ["order_ids", "orders", "ids", "results"]);
  return list
    .map((item) => (typeof item === "string" ? item.trim() : String(item?.order_id ?? item?.id ?? "").trim()))
    .filter(Boolean);
}

export function ticketTimestampMs(ticket) {
  const raw = ticket?.created_at ?? ticket?.createdAt ?? ticket?.opened_at ?? ticket?.timestamp ?? null;
  if (!raw) return null;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : null;
}

export function ticketIdOf(ticket, fallback = "") {
  return String(ticket?.ticket_id ?? ticket?.id ?? fallback).trim();
}

export function customerIdOf(record) {
  const raw = record?.customer ?? record?.customer_id ?? record?.customerId ?? "";
  return typeof raw === "string" ? raw.trim() : String(raw?.customer_id ?? raw?.id ?? "").trim();
}

export function orderIdOf(record, fallback = "") {
  const raw = record?.order_id ?? record?.orderId ?? record?.id ?? fallback;
  return typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
}

export function subscriptionIdOf(record, fallback = "") {
  const raw = record?.subscription_id ?? record?.subscriptionId ?? fallback;
  return typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
}

function compareTicketAge(candidate, current, store) {
  const cTime = ticketTimestampMs(candidate);
  const curTime = ticketTimestampMs(current);
  if (cTime !== null && curTime !== null && cTime !== curTime) {
    return cTime - curTime;
  }
  const cStored = store.getTicket(ticketIdOf(candidate));
  const curStored = store.getTicket(ticketIdOf(current));
  if (cStored?.handled && !curStored?.handled) return -1;
  if (!cStored?.handled && curStored?.handled) return 1;
  return ticketIdOf(candidate).localeCompare(ticketIdOf(current), undefined, { numeric: true });
}

function issuesMatch(candidateIntent, currentIntent, candidateText, currentText) {
  if (currentIntent && candidateIntent && currentIntent !== "ambiguous" && candidateIntent !== "ambiguous") {
    return currentIntent === candidateIntent;
  }
  const cNorm = String(candidateText ?? "").toLowerCase().trim();
  const curNorm = String(currentText ?? "").toLowerCase().trim();
  return Boolean(cNorm && curNorm && cNorm === curNorm);
}

export async function findCanonicalDuplicate({
  world,
  store,
  ticket,
  ticketId,
  orderId,
  customerId,
  subscriptionId,
  intent,
  relatedIds,
}) {
  const candidates = [];
  const seenCandidates = new Set();
  for (const candId of relatedIds) {
    if (!candId || candId === ticketId) continue;
    const raw = await world.call("helpdesk_get_ticket", { ticket_id: candId });
    const cand = normalizeToolRecord(raw, "ticket");
    if (!cand || typeof cand !== "object") continue;

    let target = cand;
    // If a candidate was already merged into an earlier root ticket, point to that root ticket.
    if (isMergedTicket(cand)) {
      const rootId = String(cand.merged_into ?? "").trim();
      if (!rootId || rootId === ticketId) continue;
      const rootRaw = await world.call("helpdesk_get_ticket", { ticket_id: rootId });
      const root = normalizeToolRecord(rootRaw, "ticket");
      if (!root || typeof root !== "object" || isMergedTicket(root)) continue;
      target = root;
    }

    const targetId = ticketIdOf(target);
    if (!targetId || targetId === ticketId || seenCandidates.has(targetId)) continue;

    const targetCustomer = customerIdOf(target);
    const targetOrder = orderIdOf(target);
    const targetSub = subscriptionIdOf(target);
    if (customerId && targetCustomer && targetCustomer !== customerId) continue;

    const sameTarget =
      (orderId && targetOrder && targetOrder === orderId) ||
      (!orderId && subscriptionId && targetSub && targetSub === subscriptionId);
    if (!sameTarget) continue;

    const targetClassified = classifyTicketText(target.text ?? "");
    if (!issuesMatch(targetClassified.intent, intent, target.text, ticket.text)) continue;
    // Do not merge a photo-verified spoiled-item follow-up into an earlier ticket that lacked photo evidence.
    if (intent === "spoiled_item" && hasClearPhotoEvidence(ticket) && !hasClearPhotoEvidence(target)) {
      continue;
    }

    seenCandidates.add(targetId);
    candidates.push(target);
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => compareTicketAge(a, b, store));
  const earliest = candidates[0];
  if (compareTicketAge(earliest, ticket, store) < 0) {
    return earliest;
  }
  return null;
}

export async function fetchTicketContext({ world, store, payload }) {
  const ticketId = String(payload?.ticket_id ?? "").trim();
  const payloadOrderId = String(payload?.order_id ?? "").trim();
  const payloadSubId = String(payload?.subscription_id ?? "").trim();

  const rawTicket = await world.call("helpdesk_get_ticket", { ticket_id: ticketId });
  const ticket = normalizeToolRecord(rawTicket, "ticket") ?? {};
  const customerId = customerIdOf(ticket);
  let orderId = orderIdOf(ticket, payloadOrderId) || payloadOrderId;
  let subscriptionId = subscriptionIdOf(ticket, payloadSubId) || payloadSubId;

  if (isMergedTicket(ticket)) {
    return {
      ticketId,
      ticket,
      customerId,
      orderId,
      subscriptionId,
      alreadyMerged: true,
      relatedIds: [],
      order: null,
      subscription: null,
      payments: null,
      classification: classifyTicketText(ticket.text ?? ""),
    };
  }

  const relatedSet = new Set();
  if (orderId) {
    const byOrder = await world.call("helpdesk_search", { query: orderId });
    for (const id of extractTicketIds(byOrder)) relatedSet.add(id);
  }
  if (customerId) {
    const byCustomer = await world.call("helpdesk_search", { query: customerId });
    for (const id of extractTicketIds(byCustomer)) relatedSet.add(id);
  }
  relatedSet.delete(ticketId);

  let order = null;
  if (!orderId && customerId) {
    const ordersRes = await world.call("orders_search", { customer: customerId });
    const foundOrders = extractOrderIds(ordersRes);
    if (foundOrders.length === 1) {
      orderId = foundOrders[0];
    } else if (foundOrders.length > 1) {
      const text = String(ticket.text ?? "");
      orderId = foundOrders.find((id) => text.includes(id)) ?? foundOrders[0];
    }
  }

  if (orderId) {
    const rawOrder = await world.call("orders_get", { order_id: orderId });
    order = normalizeToolRecord(rawOrder, "order");
    if (!subscriptionId) {
      subscriptionId = subscriptionIdOf(order);
    }
  }

  const classification = classifyTicketText(ticket.text ?? "");
  return {
    ticketId,
    ticket,
    customerId,
    orderId,
    subscriptionId,
    alreadyMerged: false,
    relatedIds: [...relatedSet],
    order,
    subscription: null,
    payments: null,
    classification,
  };
}
