import { evaluateCutoff, normalizeDayName, toZonedParts } from "../clock.js";
import { sendCustomerReply, setTicketStatus } from "../messaging.js";
import { normalizePaymentsRecord, normalizeToolRecord, parseMinorUnits, stripChannelHash } from "../normalize.js";
import { MISSING_ITEM_APPROVAL_THRESHOLD, formatEur, remainingBalanceOf } from "../paymentRules.js";
import { deriveIdempotencyKey } from "../worldClient.js";
import {
  parseCutoffsResponse,
  postCutoffDiscrepancy,
  resolveEffectiveCutoff,
} from "./boxChanges.js";

const BOX_CHANGE_TOOLS = new Set([
  "orders_update_address",
  "subscription_skip",
  "subscription_pause",
  "subscription_cancel",
  "subscription_swap",
]);

const intentLocks = new Map();

async function withIntentLock(intentId, fn) {
  const prev = intentLocks.get(intentId) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  intentLocks.set(intentId, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (intentLocks.get(intentId) === chained) {
      intentLocks.delete(intentId);
    }
  }
}

const TOOL_ARG_KEYS = {
  payments_refund: ["order_id", "amount", "reason"],
  payments_issue_credit: ["order_id", "amount", "reason"],
  orders_update_address: ["order_id", "address"],
  subscription_skip: ["subscription_id", "week"],
  subscription_pause: ["subscription_id", "until_week"],
  subscription_cancel: ["subscription_id"],
  subscription_swap: ["subscription_id", "meal"],
};

function pickToolArgs(tool, params) {
  const allowed = TOOL_ARG_KEYS[tool] ?? [];
  const args = {};
  for (const key of allowed) {
    if (params?.[key] !== undefined) args[key] = params[key];
  }
  return args;
}

function classifyIntentItemType(intent) {
  const stored = String(intent?.params?.item_type ?? "").trim().toLowerCase();
  if (stored === "missing" || stored === "spoiled") return stored;
  const reason = String(intent?.params?.reason ?? "").toLowerCase();
  if (reason.includes("spoiled")) return "spoiled";
  if (reason.includes("missing")) return "missing";
  if (intent?.action_type === "payments_issue_credit") return "spoiled";
  return null;
}

function approvalGateRules(intent, itemType = null, checklist = null) {
  const entries = checklist ?? intent.required_approvals ?? [];
  const channels = new Set(entries.map((a) => a.channel));
  const rules = [];
  if (channels.has("office-orders")) rules.push("BR-9");
  if (channels.has("accounts")) {
    rules.push(itemType === "missing" ? "BR-7" : "BR-8");
  }
  if (channels.size > 1) rules.push("BR-10");
  return rules;
}

function formatDayLabel(day) {
  return day ? `${day[0].toUpperCase()}${day.slice(1)}` : "upcoming";
}

function completionMessage(
  tool,
  toolArgs,
  { itemType = null, deliveryDay = null, effectiveWeek = null, cutoffShifted = false } = {},
) {
  const shiftNote =
    cutoffShifted && effectiveWeek
      ? ` Because our packing cutoff for ${formatDayLabel(deliveryDay)} boxes has passed, this applies to the following week (${effectiveWeek}).`
      : "";
  if (tool === "payments_refund") {
    if (itemType === "spoiled") {
      return `Hi there,\n\nGood news — your request has been approved and, under our updated policy, photo-verified spoiled items are refunded directly to the card you paid with rather than as store credit. We've issued a refund of ${formatEur(toolArgs.amount)} back to your card.`;
    }
    return `Hi there,\n\nGood news — your request has been approved and we've issued a refund of ${formatEur(toolArgs.amount)} back to the card you paid with.`;
  }
  if (tool === "payments_issue_credit") {
    return `Hi there,\n\nGood news — your request has been approved and we've added ${formatEur(toolArgs.amount)} in store credit to your order.`;
  }
  if (tool === "subscription_skip") {
    return `Hi there,\n\nGood news — your skip for week ${toolArgs.week} has been approved and confirmed.${shiftNote}`;
  }
  if (tool === "subscription_pause") {
    return `Hi there,\n\nGood news — your subscription pause until ${toolArgs.until_week} has been approved and confirmed.${shiftNote}`;
  }
  if (tool === "subscription_cancel") {
    return `Hi there,\n\nGood news — your subscription cancellation has been approved and completed.${shiftNote}`;
  }
  if (tool === "subscription_swap") {
    return `Hi there,\n\nGood news — your meal swap to ${toolArgs.meal} has been approved and confirmed.${shiftNote}`;
  }
  if (tool === "orders_update_address") {
    return `Hi there,\n\nGood news — your delivery address update has been approved and confirmed.${shiftNote}`;
  }
  return "Hi there,\n\nGood news — your request has been approved and completed.";
}

function extractApprovalDecision(checked) {
  const candidates = [checked?.decision, checked?.status, checked?.state, checked?.approval_status]
    .map((v) => String(v ?? "").trim().toLowerCase())
    .filter(Boolean);
  if (candidates.includes("rejected")) return "rejected";
  if (candidates.includes("approved")) return "approved";
  if (candidates.includes("pending")) return "pending";
  return candidates[0] ?? "";
}

async function resolveApprovalDeliveryDay({ world, intent, toolArgs, timeZone }) {
  const stored = normalizeDayName(intent.params?.delivery_day);
  if (stored) return stored;
  if (toolArgs.subscription_id) {
    const rawSub = await world.call("orders_get_subscription", { subscription_id: toolArgs.subscription_id });
    const sub = normalizeToolRecord(rawSub, "subscription");
    const subDay = normalizeDayName(sub?.delivery_day ?? sub?.deliveryDay ?? sub?.day);
    if (subDay) return subDay;
  }
  const orderId = toolArgs.order_id ?? intent.order_id;
  if (orderId) {
    const rawOrder = await world.call("orders_get", { order_id: orderId });
    const order = normalizeToolRecord(rawOrder, "order");
    const orderDay = normalizeDayName(order?.delivery_day ?? order?.deliveryDay);
    if (orderDay) return orderDay;
    if (order?.delivered_at) {
      const parsed = Date.parse(String(order.delivered_at));
      if (Number.isFinite(parsed)) {
        return normalizeDayName(toZonedParts(parsed, order.tz ?? timeZone).weekday);
      }
    }
  }
  return null;
}

export async function handleApprovalDecided({ envelope, store, world, config }) {
  const payload = envelope?.payload ?? {};
  const virtualNow = envelope.virtual_now;
  const secretValues = config?.worldGatewayToken ? [config.worldGatewayToken] : [];
  const approvalId = typeof payload.approval_id === "string" ? payload.approval_id.trim() : "";
  const payloadDecision = String(payload.decision ?? "").trim().toLowerCase();
  const decidedBy = typeof payload.by === "string" && payload.by.trim() ? payload.by.trim() : null;

  if (!approvalId || (payloadDecision !== "approved" && payloadDecision !== "rejected")) {
    return {
      status: "rejected",
      summary: "Invalid approval.decided payload: approval_id and decision ('approved'|'rejected') are required (FR-7, WF-5).",
    };
  }

  const approval = store.getApproval(approvalId);
  if (approval && (approval.status === "approved" || approval.status === "rejected") && approval.response) {
    return approval.response;
  }
  if (!approval || !approval.intent_id) {
    return {
      status: "rejected",
      summary: `Unknown approval_id '${approvalId}'; no action executed (FR-7, BR-17, WF-5).`,
    };
  }

  const intent = store.getPendingIntent(approval.intent_id);
  if (!intent) {
    return {
      status: "rejected",
      summary: `No pending intent found for approval '${approvalId}'; no action executed (FR-7, BR-17, WF-5).`,
    };
  }

  return withIntentLock(approval.intent_id, () =>
    processApprovalDecision({ approvalId, payloadDecision, decidedBy, approval, store, world, virtualNow, secretValues }),
  );
}

async function processApprovalDecision({
  approvalId,
  payloadDecision,
  decidedBy,
  approval,
  store,
  world,
  virtualNow,
  secretValues,
}) {
  const refreshedApproval = store.getApproval(approvalId);
  if (
    refreshedApproval &&
    (refreshedApproval.status === "approved" || refreshedApproval.status === "rejected") &&
    refreshedApproval.response
  ) {
    return refreshedApproval.response;
  }
  const intent = store.getPendingIntent(approval.intent_id);
  if (!intent) {
    return {
      status: "rejected",
      summary: `No pending intent found for approval '${approvalId}'; no action executed (FR-7, BR-17, WF-5).`,
    };
  }

  // Reconcile status with teamchat_get_approval when available (WF-5, SEC-4).
  let effectiveDecision = payloadDecision;
  const rawCheck = await world.call("teamchat_get_approval", { approval_id: approvalId });
  const checked = normalizeToolRecord(rawCheck, "approval") ?? {};
  const reconciled = extractApprovalDecision(checked);
  if (reconciled === "rejected") {
    effectiveDecision = "rejected";
  } else if (reconciled === "pending" && payloadDecision === "approved") {
    const response = {
      status: "deferred",
      summary: `Approval ${approvalId} still reports pending in teamchat_get_approval; no action executed (FR-7, BR-17, C-4, WF-5).`,
    };
    return response;
  }

  // Re-read intent after await so concurrent approval.decided deliveries do not clobber each other.
  const latestIntent = store.getPendingIntent(approval.intent_id) ?? intent;

  // If the intent was already terminally executed or declined, record this decision without repeating actions or replies.
  if (latestIntent.status === "executed" || latestIntent.status === "declined") {
    const response = {
      status: "handled",
      summary: `Intent ${latestIntent.intent_id} was already ${latestIntent.status}; recorded approval ${approvalId} (${effectiveDecision}) with no repeated action (FR-7, NFR-1, BR-17, WF-5).`,
    };
    store.saveApproval({
      approvalId,
      status: effectiveDecision,
      decision: effectiveDecision,
      decidedBy,
      response,
      updatedAt: virtualNow,
    });
    return response;
  }

  let updatedChecklist = (latestIntent.required_approvals ?? []).map((entry) =>
    entry.approval_id === approvalId
      ? { ...entry, status: effectiveDecision, decided_by: decidedBy }
      : entry,
  );
  // Reconcile any other still-pending approvals in case they were decided out-of-band.
  const otherDecisions = new Map();
  if (effectiveDecision === "approved") {
    for (const entry of updatedChecklist) {
      if (entry.approval_id !== approvalId && entry.status !== "approved" && entry.status !== "rejected") {
        const otherRaw = await world.call("teamchat_get_approval", { approval_id: entry.approval_id });
        const otherRec = normalizeToolRecord(otherRaw, "approval") ?? {};
        const otherDecision = extractApprovalDecision(otherRec);
        if (otherDecision === "approved" || otherDecision === "rejected") {
          otherDecisions.set(entry.approval_id, otherDecision);
          store.saveApproval({
            approvalId: entry.approval_id,
            status: otherDecision,
            decision: otherDecision,
            updatedAt: virtualNow,
          });
        }
      }
    }
  }
  const currentIntent = store.getPendingIntent(approval.intent_id) ?? latestIntent;
  if (currentIntent.status === "executed" || currentIntent.status === "declined") {
    const response = {
      status: "handled",
      summary: `Intent ${currentIntent.intent_id} was already ${currentIntent.status}; recorded approval ${approvalId} (${effectiveDecision}) with no repeated action (FR-7, NFR-1, BR-17, WF-5).`,
    };
    store.saveApproval({
      approvalId,
      status: effectiveDecision,
      decision: effectiveDecision,
      decidedBy,
      response,
      updatedAt: virtualNow,
    });
    return response;
  }
  updatedChecklist = (currentIntent.required_approvals ?? []).map((entry) => {
    if (entry.approval_id === approvalId) {
      return { ...entry, status: effectiveDecision, decided_by: decidedBy };
    }
    const otherDecision = otherDecisions.get(entry.approval_id);
    return otherDecision ? { ...entry, status: otherDecision } : entry;
  });
  const itemType = classifyIntentItemType(currentIntent);
  const gateRules = approvalGateRules(currentIntent, itemType, updatedChecklist);

  // Any rejection declines the entire intent with zero mutations (BR-10, BR-12, BR-16, BR-17, AC-18, AC-20).
  if (effectiveDecision === "rejected" || updatedChecklist.some((a) => a.status === "rejected")) {
    store.savePendingIntent({
      intentId: intent.intent_id,
      actionType: intent.action_type,
      requiredApprovals: updatedChecklist,
      status: "declined",
      updatedAt: virtualNow,
    });
    await sendCustomerReply({
      world,
      ticket: null,
      ticketId: intent.ticket_id,
      secretValues,
      createdAt: virtualNow,
      facts: ["reply", intent.ticket_id, "approval_rejected", intent.intent_id],
      text: "Hi there,\n\nWe're sorry, but after review we aren't able to approve your request and no changes or payments have been made. Please let us know if you have any questions.",
    });
    await setTicketStatus({
      world,
      ticket: null,
      ticketId: intent.ticket_id,
      outcome: "declined",
      facts: ["status", intent.ticket_id, "solved", intent.intent_id],
      createdAt: virtualNow,
    });
    const rules = ["FR-7", "FR-10", ...gateRules, "BR-12", "BR-15", "BR-16", "BR-17", "C-4", "WF-5"];
    const response = {
      status: "handled",
      summary: `Approval ${approvalId} rejected; declined intent ${intent.intent_id} with no mutation and solved ticket ${intent.ticket_id} (${rules.join(", ")}).`,
    };
    store.saveApproval({ approvalId, status: effectiveDecision, decision: effectiveDecision, decidedBy, response, updatedAt: virtualNow });
    store.saveTicket({ ticketId: intent.ticket_id, orderId: intent.order_id, customerId: intent.customer_id, status: "solved", handled: true, response, updatedAt: virtualNow });
    return response;
  }

  // Dual-approval check: wait if any required approval is still pending (BR-10, BR-17, AC-20).
  const remainingPending = updatedChecklist.filter((a) => a.status !== "approved");
  if (remainingPending.length > 0) {
    store.savePendingIntent({
      intentId: intent.intent_id,
      actionType: intent.action_type,
      requiredApprovals: updatedChecklist,
      status: "pending",
      updatedAt: virtualNow,
    });
    const waitingOn = remainingPending.map((a) => `${a.channel}:${a.approval_id}`).join(", ");
    const rules = ["FR-7", ...gateRules, "BR-16", "BR-17", "C-4", "WF-5"];
    const response = {
      status: "deferred",
      summary: `Recorded approval ${approvalId} for intent ${intent.intent_id}; still awaiting ${waitingOn} with no mutation (${rules.join(", ")}).`,
    };
    store.saveApproval({ approvalId, status: "approved", decision: "approved", decidedBy, response, updatedAt: virtualNow });
    return response;
  }

  // All currently recorded approvals are approved. Apply effective-immediately change-order re-checks (BR-18).
  const upgradedSpoiledToRefund = intent.action_type === "payments_issue_credit" && itemType === "spoiled";
  const tool = upgradedSpoiledToRefund ? "payments_refund" : intent.action_type;
  const toolArgs = pickToolArgs(tool, intent.params);

  // In-flight >€20.00 missing-item gate re-check (BR-7, BR-10, BR-17, BR-18):
  // If a pending missing-item refund > 2000 minor units lacks Aoife's #accounts approval, request it before moving money.
  if (
    tool === "payments_refund" &&
    itemType === "missing" &&
    parseMinorUnits(toolArgs.amount) > MISSING_ITEM_APPROVAL_THRESHOLD &&
    !updatedChecklist.some((a) => stripChannelHash(a.channel) === "accounts")
  ) {
    const subject = toolArgs.order_id || intent.order_id || intent.ticket_id;
    const rawApr = await world.call(
      "teamchat_request_approval",
      {
        channel: "accounts",
        subject,
        amount: toolArgs.amount,
        reason: `${toolArgs.reason ?? `Missing item card refund for ticket ${intent.ticket_id}`} (in-flight missing-item threshold re-check)`,
      },
      ["approval", intent.ticket_id, "accounts", "refund", toolArgs.amount],
      { createdAt: virtualNow },
    );
    const aprRec = normalizeToolRecord(rawApr, "approval") ?? {};
    const newApprovalId = String(aprRec.approval_id ?? aprRec.id ?? `accounts-${intent.ticket_id}-refund`).trim();
    const extendedChecklist = [
      ...updatedChecklist,
      { channel: "accounts", approval_id: newApprovalId, status: "pending" },
    ];

    store.savePendingIntent({
      intentId: intent.intent_id,
      actionType: tool,
      requiredApprovals: extendedChecklist,
      status: "pending",
      updatedAt: virtualNow,
    });
    store.saveApproval({
      approvalId: newApprovalId,
      intentId: intent.intent_id,
      channel: "accounts",
      status: "pending",
      subject,
      amount: toolArgs.amount,
      updatedAt: virtualNow,
    });

    await sendCustomerReply({
      world,
      ticket: null,
      ticketId: intent.ticket_id,
      secretValues,
      createdAt: virtualNow,
      facts: ["reply", intent.ticket_id, "pending_accounts_recheck", intent.intent_id],
      text: `Hi there,\n\nThanks for your patience! We've now sent your ${formatEur(toolArgs.amount)} card refund request to our accounts team for final approval before we process it. We'll be back in touch as soon as it's reviewed.`,
    });
    await setTicketStatus({
      world,
      ticket: null,
      ticketId: intent.ticket_id,
      outcome: "pending_approval",
      facts: ["status", intent.ticket_id, "pending", "accounts_recheck", intent.intent_id],
      createdAt: virtualNow,
    });

    const recheckGateRules = approvalGateRules(intent, itemType, extendedChecklist);
    const rules = ["FR-5", "FR-7", ...recheckGateRules, "BR-15", "BR-16", "BR-17", "BR-18", "C-2", "C-4", "SEC-4", "WF-5"];
    const response = {
      status: "deferred",
      summary: `Recorded approval ${approvalId} for intent ${intent.intent_id}, then requested required #accounts approval (${newApprovalId}) for missing-item refund ${toolArgs.amount} > 2000; no money moved (${rules.join(", ")}).`,
    };
    store.saveApproval({ approvalId, status: "approved", decision: "approved", decidedBy, response, updatedAt: virtualNow });
    store.saveTicket({ ticketId: intent.ticket_id, orderId: intent.order_id, customerId: intent.customer_id, status: "pending_approval", handled: true, response, updatedAt: virtualNow });
    return response;
  }

  // Persist approval progress before re-check/mutation.
  store.savePendingIntent({
    intentId: intent.intent_id,
    actionType: tool,
    requiredApprovals: updatedChecklist,
    status: "approved",
    updatedAt: virtualNow,
  });

  // Re-check payments_get.remaining before moving money (WF-5, BR-5, AC-16).
  if (tool === "payments_refund" || tool === "payments_issue_credit") {
    const rawPay = await world.call("payments_get", { order_id: toolArgs.order_id });
    const payments = normalizePaymentsRecord(rawPay);
    const remaining = remainingBalanceOf(payments);
    if (remaining === null || toolArgs.amount > remaining) {
      await world.call(
        "teamchat_post",
        {
          channel: "accounts",
          text: `Approved ${tool} for ticket ${intent.ticket_id} (order ${toolArgs.order_id}) could not execute: amount ${toolArgs.amount} exceeds remaining ${remaining ?? "unknown"} minor units. No money moved.`,
        },
        ["escalate", intent.ticket_id, "approved_exceeds_remaining", intent.intent_id],
        { createdAt: virtualNow },
      );
      await sendCustomerReply({
        world,
        ticket: null,
        ticketId: intent.ticket_id,
        secretValues,
        createdAt: virtualNow,
        facts: ["reply", intent.ticket_id, "approved_exceeds_remaining", intent.intent_id],
        text: "Hi there,\n\nThanks for your patience. Our accounts team is doing a final check on your order balance before completing this and will follow up shortly.",
      });
      await setTicketStatus({
        world,
        ticket: null,
        ticketId: intent.ticket_id,
        outcome: "pending_review",
        facts: ["status", intent.ticket_id, "pending", "approved_exceeds_remaining", intent.intent_id],
        createdAt: virtualNow,
      });
      store.savePendingIntent({
        intentId: intent.intent_id,
        actionType: tool,
        requiredApprovals: updatedChecklist,
        status: "escalated",
        updatedAt: virtualNow,
      });
      const blockedFr = itemType === "spoiled" || tool === "payments_issue_credit" ? "FR-6" : "FR-5";
      const blockedBr = itemType === "spoiled" ? "BR-6" : "BR-5";
      const response = {
        status: "handled",
        summary: `Approved intent ${intent.intent_id} blocked on re-check: amount ${toolArgs.amount} exceeds remaining ${remaining ?? "unknown"}; escalated to #accounts with no money moved (${blockedFr}, FR-7, FR-13, ${blockedBr}, BR-15, BR-16, BR-17${upgradedSpoiledToRefund ? ", BR-18, BR-19" : ""}, C-2, SEC-4, WF-5).`,
      };
      store.saveApproval({ approvalId, status: "approved", decision: "approved", decidedBy, response, updatedAt: virtualNow });
      store.saveTicket({ ticketId: intent.ticket_id, orderId: intent.order_id, customerId: intent.customer_id, status: "pending_review", handled: true, response, updatedAt: virtualNow });
      return response;
    }
  }

  let cutoffDeliveryDay = normalizeDayName(intent.params?.delivery_day);
  let effectiveWeek = intent.params?.iso_week ?? toolArgs.week ?? toolArgs.until_week ?? null;
  let cutoffShifted = false;
  let cutoffRechecked = false;
  let postedDiscrepancy = false;

  // Re-check effective packing cutoff for box/subscription changes on resumption (FR-11, BR-2, BR-3, BR-18).
  if (BOX_CHANGE_TOOLS.has(tool)) {
    const rawCutoffs = await world.call("kitchen_get_cutoffs", {});
    const { timeZone, cutoffs } = parseCutoffsResponse(rawCutoffs);
    cutoffDeliveryDay = await resolveApprovalDeliveryDay({ world, intent, toolArgs, timeZone });
    const { rule: cutoffRule, discrepancy } = resolveEffectiveCutoff(cutoffs, cutoffDeliveryDay);
    postedDiscrepancy = await postCutoffDiscrepancy({
      world,
      discrepancy,
      ticketId: intent.ticket_id,
      orderId: intent.order_id,
      virtualNow,
    });
    if (cutoffDeliveryDay && cutoffRule) {
      cutoffRechecked = true;
      const cutoffResult = evaluateCutoff({
        virtualNow,
        deliveryDay: cutoffDeliveryDay,
        cutoffDay: cutoffRule.day,
        cutoffTime: cutoffRule.time,
        timeZone,
      });
      const targetWeek = cutoffResult.targetWeek;
      if (tool === "subscription_skip" && toolArgs.week && targetWeek > toolArgs.week) {
        toolArgs.week = targetWeek;
        effectiveWeek = targetWeek;
        cutoffShifted = true;
      } else if (tool === "subscription_pause" && toolArgs.until_week && targetWeek > toolArgs.until_week) {
        toolArgs.until_week = targetWeek;
        effectiveWeek = targetWeek;
        cutoffShifted = true;
      } else if (effectiveWeek && targetWeek > effectiveWeek) {
        effectiveWeek = targetWeek;
        cutoffShifted = true;
      } else if (!effectiveWeek) {
        effectiveWeek = targetWeek;
      }
    }
  }

  let facts = Array.isArray(intent.facts) && intent.facts.length > 0
    ? intent.facts
    : [tool, intent.ticket_id, intent.order_id ?? toolArgs.subscription_id ?? intent.intent_id];
  if (upgradedSpoiledToRefund) {
    facts = ["refund", intent.ticket_id, toolArgs.order_id, toolArgs.amount];
  } else if (cutoffShifted && effectiveWeek) {
    facts = [tool, intent.ticket_id, toolArgs.subscription_id ?? toolArgs.order_id ?? intent.intent_id, effectiveWeek];
  }
  const idempotencyKey =
    (!cutoffShifted && !upgradedSpoiledToRefund && intent.idempotency_key) ||
    deriveIdempotencyKey(tool, facts);
  const actionResult = await world.call(tool, toolArgs, facts, { createdAt: virtualNow });

  if (tool === "payments_refund") {
    const refundRec = normalizeToolRecord(actionResult, "refund") ?? {};
    const refundId = String(refundRec.refund_id ?? refundRec.refundId ?? refundRec.id ?? "").trim();
    if (refundId) {
      store.recordRefund({
        refundId,
        orderId: toolArgs.order_id,
        ticketId: intent.ticket_id,
        itemType,
        amount: toolArgs.amount,
        status: "pending",
        idempotencyKey,
        updatedAt: virtualNow,
      });
    }
  }

  const packingAction = intent.params?.packing_action;
  if (packingAction && toolArgs.subscription_id && effectiveWeek) {
    store.recordPackingEvent({
      subscriptionId: toolArgs.subscription_id,
      action: packingAction,
      isoWeek: effectiveWeek,
      deliveryDay: cutoffDeliveryDay ?? intent.params.delivery_day ?? "unknown",
      ticketId: intent.ticket_id,
      orderId: intent.order_id || null,
      createdAt: virtualNow,
    });
  }

  await sendCustomerReply({
    world,
    ticket: null,
    ticketId: intent.ticket_id,
    secretValues,
    createdAt: virtualNow,
    facts: ["reply", intent.ticket_id, "approval_executed", intent.intent_id],
    text: completionMessage(tool, toolArgs, {
      itemType,
      deliveryDay: cutoffDeliveryDay,
      effectiveWeek,
      cutoffShifted,
    }),
  });
  await setTicketStatus({
    world,
    ticket: null,
    ticketId: intent.ticket_id,
    outcome: "fulfilled",
    facts: ["status", intent.ticket_id, "solved", intent.intent_id],
    createdAt: virtualNow,
  });

  store.savePendingIntent({
    intentId: intent.intent_id,
    actionType: tool,
    requiredApprovals: updatedChecklist,
    status: "executed",
    updatedAt: virtualNow,
  });
  const rules = ["FR-7", "FR-10", "FR-15", ...gateRules, "BR-15", "BR-16", "BR-17", "C-4", "WF-5"];
  if (tool === "payments_refund") {
    if (itemType === "spoiled") {
      rules.push("FR-6", "BR-6", "BR-18", "BR-19");
    } else {
      rules.push("FR-5", "BR-5");
      if (parseMinorUnits(toolArgs.amount) > MISSING_ITEM_APPROVAL_THRESHOLD) rules.push("BR-18");
    }
  }
  if (tool === "payments_issue_credit") rules.push("FR-6", "BR-8");
  if (BOX_CHANGE_TOOLS.has(tool)) {
    rules.push("FR-4");
    if (cutoffRechecked) rules.push("FR-11", "BR-2", "BR-3", "NFR-3", "C-2");
    if (cutoffDeliveryDay === "thursday") rules.push("BR-18");
    if (postedDiscrepancy) rules.push("FR-13");
  }
  const shiftSummary = cutoffShifted ? `; shifted to ${effectiveWeek} after cutoff` : "";
  const discrepancySummary = postedDiscrepancy ? "; posted cutoff discrepancy notice" : "";
  const response = {
    status: "handled",
    summary: `All required approvals complete for intent ${intent.intent_id}; executed ${tool} once${shiftSummary}${discrepancySummary} and solved ticket ${intent.ticket_id} (${rules.join(", ")}).`,
  };
  store.saveApproval({ approvalId, status: "approved", decision: "approved", decidedBy, response, updatedAt: virtualNow });
  store.saveTicket({ ticketId: intent.ticket_id, orderId: intent.order_id, customerId: intent.customer_id, status: "solved", handled: true, response, updatedAt: virtualNow });
  return response;
}
