import { sendCustomerReply, setTicketStatus } from "../messaging.js";
import { normalizePaymentsRecord, normalizeToolRecord } from "../normalize.js";
import {
  MISSING_ITEM_APPROVAL_THRESHOLD,
  formatEur,
  hasClearPhotoEvidence,
  isTruthyFlag,
  remainingBalanceOf,
  requiredApprovalChannels,
  resolveMealAmount,
} from "../paymentRules.js";
import { deriveIdempotencyKey } from "../worldClient.js";

function approverCopy(channels) {
  if (channels.includes("office-orders") && channels.includes("accounts")) {
    return "Tomás on our office team and our accounts team";
  }
  if (channels.includes("office-orders")) return "Tomás on our office team";
  return "our accounts team";
}

function approvalRuleIds(channels, isMissingItem) {
  const ids = [];
  if (channels.includes("office-orders")) ids.push("BR-9");
  if (channels.includes("accounts")) ids.push(isMissingItem ? "BR-7" : "BR-8");
  if (channels.length > 1) ids.push("BR-10");
  return ids;
}

async function escalatePending({ world, store, ctx, virtualNow, secretValues, channelText, replyText, factsKey, summary }) {
  const { ticketId, ticket, customerId, orderId, classification } = ctx;
  await world.call(
    "teamchat_post",
    { channel: "accounts", text: channelText },
    ["escalate", ticketId, factsKey],
    { createdAt: virtualNow },
  );
  await sendCustomerReply({
    world,
    ticket,
    ticketId,
    secretValues,
    createdAt: virtualNow,
    facts: ["reply", ticketId, factsKey],
    text: replyText,
  });
  await setTicketStatus({
    world,
    ticket,
    ticketId,
    outcome: "pending_review",
    facts: ["status", ticketId, "pending", factsKey],
    createdAt: virtualNow,
  });
  const response = { status: "handled", summary };
  store.saveTicket({
    ticketId,
    orderId: orderId || null,
    customerId: customerId || null,
    status: "pending_review",
    handled: true,
    intent: classification.intent,
    response,
    updatedAt: virtualNow,
  });
  return response;
}

export async function requestApprovalsAndDefer({
  world,
  store,
  ctx,
  virtualNow,
  secretValues,
  channels,
  tool,
  actionKey,
  amount,
  reason,
  itemType = null,
  isMissingItem = itemType === "missing",
  extraRules = [],
}) {
  const { ticketId, ticket, customerId, orderId, classification } = ctx;
  const isCredit = tool === "payments_issue_credit";
  const isSpoiled = itemType === "spoiled";
  const subject = orderId || ticketId;
  const intentId = `intent:${ticketId}:${actionKey}`;
  const actionFacts = [actionKey, ticketId, subject, amount];
  const actionIdempotencyKey = deriveIdempotencyKey(tool, actionFacts);
  const requiredApprovals = [];

  for (const channel of channels) {
    const raw = await world.call(
      "teamchat_request_approval",
      {
        channel,
        subject,
        amount,
        reason: `${reason} (ticket ${ticketId}, customer ${customerId || "unknown"})`,
      },
      ["approval", ticketId, channel, actionKey, amount],
      { createdAt: virtualNow },
    );
    const rec = normalizeToolRecord(raw, "approval") ?? {};
    const approvalId = String(rec.approval_id ?? rec.approvalId ?? rec.id ?? `${channel}-${ticketId}-${actionKey}`).trim();
    requiredApprovals.push({ channel, approval_id: approvalId, status: "pending" });
  }

  const intentParams = { order_id: orderId, amount, reason };
  if (itemType) intentParams.item_type = itemType;

  store.savePendingIntent({
    intentId,
    ticketId,
    orderId: orderId || null,
    customerId: customerId || null,
    actionType: tool,
    params: intentParams,
    idempotencyKey: actionIdempotencyKey,
    facts: actionFacts,
    requiredApprovals,
    status: "pending",
    updatedAt: virtualNow,
  });

  for (const entry of requiredApprovals) {
    store.saveApproval({
      approvalId: entry.approval_id,
      intentId,
      channel: entry.channel,
      status: "pending",
      subject,
      amount,
      updatedAt: virtualNow,
    });
  }

  const label = isCredit ? "store credit" : "card refund";
  const policyNote =
    isSpoiled && !isCredit
      ? " Under our updated policy, photo-verified spoiled items are refunded to the card you paid with rather than as store credit."
      : "";
  await sendCustomerReply({
    world,
    ticket,
    ticketId,
    secretValues,
    createdAt: virtualNow,
    facts: ["reply", ticketId, "pending_approval", actionKey],
    text: `Hi there,\n\nWe've received your request for a ${formatEur(amount)} ${label} and sent it to ${approverCopy(channels)} for approval before we process it.${policyNote} We'll be back in touch as soon as it's reviewed.`,
  });
  await setTicketStatus({
    world,
    ticket,
    ticketId,
    outcome: "pending_approval",
    facts: ["status", ticketId, "pending", actionKey],
    createdAt: virtualNow,
  });

  const wf = isSpoiled ? "WF-4" : "WF-3";
  const rules = [
    isSpoiled ? "FR-6" : "FR-5",
    "FR-7",
    "FR-15",
    ...(isSpoiled ? ["BR-6"] : itemType === "missing" ? ["BR-5"] : []),
    ...approvalRuleIds(channels, isMissingItem),
    "BR-15",
    "BR-16",
    "BR-17",
    ...(isSpoiled || (isMissingItem && amount > MISSING_ITEM_APPROVAL_THRESHOLD) ? ["BR-18"] : []),
    ...(isSpoiled ? ["BR-19"] : []),
    "C-2",
    "C-4",
    "SEC-4",
    ...extraRules,
    wf,
  ];
  const approvalList = requiredApprovals.map((a) => `${a.channel}:${a.approval_id}`).join(", ");
  const response = {
    status: "deferred",
    summary: `Deferred ${actionKey} (${amount} EUR minor units) for ticket ${ticketId} pending approval (${approvalList}); no money moved (${rules.join(", ")}).`,
  };
  store.saveTicket({
    ticketId,
    orderId: orderId || null,
    customerId: customerId || null,
    status: "pending_approval",
    handled: true,
    intent: classification.intent,
    response,
    updatedAt: virtualNow,
  });
  return response;
}

export async function handlePaymentComplaint({ ctx, store, world, envelope, secretValues }) {
  const { ticketId, ticket, customerId, orderId, order, classification } = ctx;
  const intent = classification.intent;
  const isSpoiled = intent === "spoiled_item";
  const isMissing = intent === "missing_item";
  const itemType = isSpoiled ? "spoiled" : "missing";
  const wf = isSpoiled ? "WF-4" : "WF-3";
  const fr = isSpoiled ? "FR-6" : "FR-5";
  const br = isSpoiled ? "BR-6" : "BR-5";
  const virtualNow = envelope.virtual_now;

  // Step 1 (WF-4): Spoiled items require clear photo evidence before moving any money.
  if (isSpoiled && !hasClearPhotoEvidence(ticket)) {
    await sendCustomerReply({
      world,
      ticket,
      ticketId,
      secretValues,
      createdAt: virtualNow,
      facts: ["reply", ticketId, "photo_request"],
      text: "Hi there,\n\nWe're sorry to hear an item arrived spoiled. Could you please reply with a clear photo of the item so we can arrange a refund to your card for you?",
    });
    await setTicketStatus({
      world,
      ticket,
      ticketId,
      outcome: "pending_photo",
      facts: ["status", ticketId, "pending", "photo_request"],
      createdAt: virtualNow,
    });
    const response = {
      status: "handled",
      summary: `Requested photo evidence for spoiled-item ticket ${ticketId}; no money moved and ticket set pending (${fr}, FR-15, ${br}, BR-15, BR-16, SEC-4, ${wf}).`,
    };
    store.saveTicket({
      ticketId,
      orderId: orderId || null,
      customerId: customerId || null,
      status: "pending_photo",
      handled: true,
      intent,
      response,
      updatedAt: virtualNow,
    });
    return response;
  }

  // Ensure order and payments context are present.
  if (!orderId || !order) {
    return await escalatePending({
      world, store, ctx, virtualNow, secretValues,
      factsKey: "missing_order",
      channelText: `Manual review needed for ${intent.replaceAll("_", " ")} ticket ${ticketId}: no matching order found.`,
      replyText: "Hi there,\n\nThanks for getting in touch. Our accounts team is reviewing this for you and will follow up shortly.",
      summary: `Escalated ${intent} ticket ${ticketId} to #accounts because order context was unavailable; no money moved (${fr}, FR-13, BR-15, BR-16, ${wf}).`,
    });
  }

  let payments = ctx.payments;
  if (!payments) {
    const rawPay = await world.call("payments_get", { order_id: orderId });
    payments = normalizePaymentsRecord(rawPay);
    ctx.payments = payments;
  }

  // Step 2: Exception guards — final_sale or gift_card orders (BR-11, AC-21).
  const flags = [];
  if (isTruthyFlag(order.final_sale)) flags.push("final_sale");
  if (isTruthyFlag(order.gift_card)) flags.push("gift_card");
  if (flags.length > 0) {
    return await escalatePending({
      world, store, ctx, virtualNow, secretValues,
      factsKey: `guard_${flags.join("_")}`,
      channelText: `Review/approval needed for ${intent.replaceAll("_", " ")} ticket ${ticketId} (order ${orderId}): order is flagged ${flags.join(" and ")}. No money moved.`,
      replyText: "Hi there,\n\nThanks for letting us know. Our accounts team is reviewing your order and will follow up with you shortly.",
      summary: `Held ${intent} ticket ${ticketId} on order ${orderId} for #accounts review due to ${flags.join(", ")} flag; no money moved (${fr}, FR-13, BR-11, BR-15, BR-16, SEC-4, ${wf}).`,
    });
  }

  // Step 3: Indeterminate meal price guard (BR-13, BR-20, AC-22) — never guess from order.total.
  const price = resolveMealAmount({ ticket, order });
  if (!price.amount) {
    return await escalatePending({
      world, store, ctx, virtualNow, secretValues,
      factsKey: "indeterminate_price",
      channelText: `Pricing review needed for ${intent.replaceAll("_", " ")} ticket ${ticketId} (order ${orderId}): single-meal price could not be determined unambiguously (${price.reason}). Order total is ${order.total ?? "unknown"} minor units. No money moved.`,
      replyText: "Hi there,\n\nThanks for letting us know. Our accounts team is reviewing the item pricing for your order and will follow up with you shortly.",
      summary: `Escalated ${intent} ticket ${ticketId} on order ${orderId} to #accounts for pricing review (${price.reason}); no amount guessed and no money moved (${fr}, FR-13, BR-13, BR-15, BR-16, BR-20, ${wf}).`,
    });
  }

  const amount = price.amount;
  const remaining = remainingBalanceOf(payments);

  // Step 4: Enforce remaining paid balance cap (BR-5, BR-6, AC-13).
  if (remaining === null || amount > remaining) {
    const detail = remaining === null ? "remaining balance unavailable" : `requested ${amount} exceeds remaining ${remaining}`;
    return await escalatePending({
      world, store, ctx, virtualNow, secretValues,
      factsKey: "exceeds_remaining",
      channelText: `Review needed for ${intent.replaceAll("_", " ")} ticket ${ticketId} (order ${orderId}): ${detail} minor units. No money moved.`,
      replyText: "Hi there,\n\nThanks for getting in touch. Our accounts team is reviewing your order balance and will follow up with you shortly.",
      summary: `Escalated ${intent} ticket ${ticketId} on order ${orderId} to #accounts because ${detail}; no money moved (${fr}, FR-13, ${br}, BR-15, BR-16, C-2, SEC-4, ${wf}).`,
    });
  }

  // Step 5: Card refund routing & approval gates (BR-6, BR-7, BR-8, BR-9, BR-10, BR-17, BR-18, BR-19).
  // Photo-verified spoiled items always refund to the card (never payments_issue_credit).
  const tool = "payments_refund";
  const actionKey = "refund";
  const reason = isSpoiled
    ? `Spoiled item card refund for ticket ${ticketId} (photo verified)`
    : `Missing item card refund for ticket ${ticketId}`;
  const channels = requiredApprovalChannels({ customerId, amount, isMissingItem: isMissing });

  if (channels.length > 0) {
    return await requestApprovalsAndDefer({
      world, store, ctx, virtualNow, secretValues, channels, tool, actionKey, amount, reason, itemType, isMissingItem: isMissing,
    });
  }

  // Step 6: Direct execution under threshold with no guards (BR-12, AC-10, AC-15).
  const actionFacts = [actionKey, ticketId, orderId, amount];
  const idempotencyKey = deriveIdempotencyKey(tool, actionFacts);
  const rawResult = await world.call(
    tool,
    { order_id: orderId, amount, reason },
    actionFacts,
    { createdAt: virtualNow },
  );

  const refundRec = normalizeToolRecord(rawResult, "refund") ?? {};
  const refundId = String(refundRec.refund_id ?? refundRec.refundId ?? refundRec.id ?? "").trim();
  if (refundId) {
    store.recordRefund({
      refundId,
      orderId,
      ticketId,
      itemType,
      amount,
      status: "pending",
      idempotencyKey,
      updatedAt: virtualNow,
    });
  }

  const replyText = isSpoiled
    ? `Hi there,\n\nWe're sorry about the spoiled item. Under our updated policy, spoiled items with a photo are refunded directly to the card you paid with rather than as store credit, so we've issued a refund of ${formatEur(amount)} back to your card.`
    : `Hi there,\n\nWe're sorry an item was missing from your box. We've issued a refund of ${formatEur(amount)} back to the card you paid with.`;

  await sendCustomerReply({
    world,
    ticket,
    ticketId,
    secretValues,
    createdAt: virtualNow,
    facts: ["reply", ticketId, "fulfilled", actionKey],
    text: replyText,
  });
  await setTicketStatus({
    world,
    ticket,
    ticketId,
    outcome: "fulfilled",
    facts: ["status", ticketId, "solved", actionKey],
    createdAt: virtualNow,
  });

  const extraRules = isSpoiled ? ["BR-8", "BR-12", "BR-18", "BR-19"] : ["BR-7", "BR-12"];
  const response = {
    status: "handled",
    summary: `Executed ${tool} for ${amount} EUR minor units on order ${orderId} (ticket ${ticketId}, ${itemType}); no approval required (${fr}, FR-15, ${br}, ${extraRules.join(", ")}, BR-15, BR-16, C-2, C-4, ${wf}).`,
  };
  store.saveTicket({
    ticketId,
    orderId,
    customerId: customerId || null,
    status: "solved",
    handled: true,
    intent,
    response,
    updatedAt: virtualNow,
  });
  return response;
}
