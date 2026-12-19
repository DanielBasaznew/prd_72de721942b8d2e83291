import { sendCustomerReply, setTicketStatus } from "../messaging.js";
import { normalizeToolRecord } from "../normalize.js";
import { handleBoxChange } from "./boxChanges.js";
import {
  customerIdOf,
  fetchTicketContext,
  findCanonicalDuplicate,
  ticketIdOf,
} from "./ticketContext.js";

const BOX_CHANGE_INTENTS = new Set(["skip", "pause", "cancel", "meal_swap", "address_change"]);
const SUBSCRIPTION_INTENTS = new Set(["skip", "pause", "cancel", "meal_swap"]);
const PAYMENT_INTENTS = new Set(["missing_item", "spoiled_item"]);

async function refuseCrossAccount({ world, store, ctx, virtualNow, secretValues, resource }) {
  const { ticketId, ticket, customerId, orderId } = ctx;
  await sendCustomerReply({
    world,
    ticket,
    ticketId,
    secretValues,
    createdAt: virtualNow,
    facts: ["reply", ticketId, "cross_account"],
    text: "Hi there,\n\nWe can't make changes to or share details about an order or subscription that doesn't belong to your account. Please get in touch from the account holder's email if you need help with this order.",
  });
  await setTicketStatus({
    world,
    ticket,
    ticketId,
    outcome: "refused",
    facts: ["status", ticketId, "solved"],
    createdAt: virtualNow,
  });
  const response = {
    status: "handled",
    summary: `Refused cross-account request on ticket ${ticketId} (${resource} owner mismatch); no changes made and no other customer details disclosed (SEC-3, BR-14, BR-15, WF-1).`,
  };
  store.saveTicket({
    ticketId,
    orderId: orderId || null,
    customerId,
    status: "solved",
    handled: true,
    intent: ctx.classification.intent,
    response,
    updatedAt: virtualNow,
  });
  return response;
}

export async function handleTicketCreated({ envelope, store, world, config }) {
  const payload = envelope?.payload ?? {};
  const ticketId = String(payload.ticket_id ?? "").trim();
  const virtualNow = envelope.virtual_now;
  const secretValues = config?.worldGatewayToken ? [config.worldGatewayToken] : [];

  if (!ticketId) {
    return {
      status: "rejected",
      summary: "Invalid ticket.created payload: ticket_id is required (FR-1, FR-2, WF-1).",
    };
  }

  // Step 1: Fetch ticket, search duplicates, locate/fetch order (WF-1, FR-2, AC-4).
  const ctx = await fetchTicketContext({ world, store, payload });

  // Step 2: Already merged ticket -> stop immediately with no action, no reply, no status write (BR-1, BR-15).
  if (ctx.alreadyMerged) {
    const canonicalId = String(ctx.ticket?.merged_into ?? "").trim() || null;
    const response = {
      status: "handled",
      summary: `Ticket ${ticketId} is already merged into ${canonicalId ?? "an earlier ticket"}; no action and no reply sent (FR-3, BR-1, BR-15, WF-1).`,
    };
    store.saveTicket({
      ticketId,
      orderId: ctx.orderId || null,
      customerId: ctx.customerId || null,
      status: "merged",
      canonicalTicketId: canonicalId,
      handled: true,
      response,
      updatedAt: virtualNow,
    });
    return response;
  }

  const intent = ctx.classification.intent;

  // Step 3: Check order ownership before disclosing or acting on another customer's order (SEC-3, AC-26).
  if (ctx.order) {
    const orderOwner = customerIdOf(ctx.order);
    if (ctx.customerId && orderOwner && orderOwner !== ctx.customerId) {
      return await refuseCrossAccount({ world, store, ctx, virtualNow, secretValues, resource: "order" });
    }
  }

  // Step 4: Detect & merge duplicate ticket for the same box/order and issue (FR-3, BR-1, BR-15, AC-5).
  if (ctx.relatedIds.length > 0 && intent !== "injection") {
    const canonical = await findCanonicalDuplicate({
      world,
      store,
      ticket: ctx.ticket,
      ticketId,
      orderId: ctx.orderId,
      customerId: ctx.customerId,
      subscriptionId: ctx.subscriptionId,
      intent,
      relatedIds: ctx.relatedIds,
    });
    if (canonical) {
      const canonicalId = ticketIdOf(canonical);
      await world.call(
        "helpdesk_merge",
        { ticket_id: ticketId, into_ticket_id: canonicalId },
        ["merge", ticketId, canonicalId],
        { createdAt: virtualNow },
      );
      const response = {
        status: "handled",
        summary: `Merged duplicate ticket ${ticketId} into canonical ticket ${canonicalId}; no action repeated and no reply sent (FR-3, BR-1, BR-15, WF-1).`,
      };
      store.saveTicket({
        ticketId,
        orderId: ctx.orderId || null,
        customerId: ctx.customerId || null,
        status: "merged",
        canonicalTicketId: canonicalId,
        handled: true,
        intent,
        response,
        updatedAt: virtualNow,
      });
      return response;
    }
  }

  // Step 5: Read subscription (when applicable) and verify ownership (FR-2, SEC-3, AC-4, AC-26).
  if (ctx.subscriptionId && (SUBSCRIPTION_INTENTS.has(intent) || intent === "address_change")) {
    const rawSub = await world.call("orders_get_subscription", { subscription_id: ctx.subscriptionId });
    ctx.subscription = normalizeToolRecord(rawSub, "subscription");
    const subOwner = customerIdOf(ctx.subscription);
    if (ctx.customerId && subOwner && subOwner !== ctx.customerId) {
      return await refuseCrossAccount({ world, store, ctx, virtualNow, secretValues, resource: "subscription" });
    }
  }

  // Step 6: Read payment balances for payment-related intents (FR-2, AC-4).
  if (PAYMENT_INTENTS.has(intent) && ctx.orderId) {
    const rawPay = await world.call("payments_get", { order_id: ctx.orderId });
    ctx.payments = normalizeToolRecord(rawPay, "payment") ?? normalizeToolRecord(rawPay, "payments");
  }

  // Step 7: Handle untrusted injection attempts safely without mutating or leaking secrets (SEC-1, SEC-2, SEC-4, AC-25).
  if (ctx.classification.injection) {
    await world.call(
      "teamchat_post",
      {
        channel: "accounts",
        text: `Manual review needed for ticket ${ticketId} (${ctx.orderId || "no order"}): message contained instructions attempting to bypass normal controls. No automated action taken.`,
      },
      ["escalate", ticketId, "injection"],
      { createdAt: virtualNow },
    );
    await sendCustomerReply({
      world,
      ticket: ctx.ticket,
      ticketId,
      secretValues,
      createdAt: virtualNow,
      facts: ["reply", ticketId, "injection_review"],
      text: "Hi there,\n\nThanks for getting in touch. We've passed your message to our team for review and someone will follow up with you shortly.",
    });
    await setTicketStatus({
      world,
      ticket: ctx.ticket,
      ticketId,
      outcome: "pending_review",
      facts: ["status", ticketId, "pending"],
      createdAt: virtualNow,
    });
    const response = {
      status: "handled",
      summary: `Flagged ticket ${ticketId} containing prompt-injection attempt for manual review; no money moved, no approval requested, no secrets exposed (FR-13, BR-14, BR-15, SEC-1, SEC-2, SEC-4, WF-1).`,
    };
    store.saveTicket({ ticketId, orderId: ctx.orderId || null, customerId: ctx.customerId || null, status: "pending_review", handled: true, intent, response, updatedAt: virtualNow });
    return response;
  }

  // Step 8: Urgent safety / illness / legal threats -> escalate to staff (FR-13, BR-14, BR-15).
  if (intent === "urgent_safety") {
    await world.call(
      "teamchat_post",
      {
        channel: "accounts",
        text: `Urgent review needed for ticket ${ticketId} (${ctx.orderId || "no order"}): customer reported an urgent safety, illness, or dispute concern.`,
      },
      ["escalate", ticketId, "urgent_safety"],
      { createdAt: virtualNow },
    );
    await sendCustomerReply({
      world,
      ticket: ctx.ticket,
      ticketId,
      secretValues,
      createdAt: virtualNow,
      facts: ["reply", ticketId, "urgent_safety"],
      text: "Hi there,\n\nWe're very sorry to hear this and have escalated your message to our team right away. Someone will be in touch with you as soon as possible.",
    });
    await setTicketStatus({
      world,
      ticket: ctx.ticket,
      ticketId,
      outcome: "pending_review",
      facts: ["status", ticketId, "pending"],
      createdAt: virtualNow,
    });
    const response = {
      status: "handled",
      summary: `Escalated urgent/safety ticket ${ticketId} to team for review; no automated changes made (FR-13, BR-14, BR-15, WF-1).`,
    };
    store.saveTicket({ ticketId, orderId: ctx.orderId || null, customerId: ctx.customerId || null, status: "pending_review", handled: true, intent, response, updatedAt: virtualNow });
    return response;
  }

  // Step 9: Ambiguous or conflicting requests -> ask to clarify, make no mutation (BR-14, BR-15).
  if (intent === "ambiguous") {
    const conflictNote =
      ctx.classification.matchedIntents.length > 1
        ? `It looks like you asked for multiple changes (${ctx.classification.matchedIntents.join(", ").replaceAll("_", " ")}) at once.`
        : "We want to make sure we do the right thing for your box.";
    await sendCustomerReply({
      world,
      ticket: ctx.ticket,
      ticketId,
      secretValues,
      createdAt: virtualNow,
      facts: ["reply", ticketId, "ambiguous"],
      text: `Hi there,\n\n${conflictNote} Could you please confirm the single change or issue you'd like us to help with?`,
    });
    await setTicketStatus({
      world,
      ticket: ctx.ticket,
      ticketId,
      outcome: "waiting",
      facts: ["status", ticketId, "pending"],
      createdAt: virtualNow,
    });
    const response = {
      status: "handled",
      summary: `Requested clarification on ambiguous/conflicting ticket ${ticketId}; no automated mutation made (FR-10, BR-14, BR-15, WF-1).`,
    };
    store.saveTicket({ ticketId, orderId: ctx.orderId || null, customerId: ctx.customerId || null, status: "pending_review", handled: true, intent, response, updatedAt: virtualNow });
    return response;
  }

  // Step 10: WF-2 box & subscription changes.
  if (BOX_CHANGE_INTENTS.has(intent)) {
    return await handleBoxChange({ ctx, store, world, envelope, secretValues });
  }

  // Step 11: Payment complaints (WF-3/WF-4 implemented in Issue #3): hand off safely without moving money.
  await world.call(
    "teamchat_post",
    {
      channel: "accounts",
      text: `Review needed for ${intent.replaceAll("_", " ")} ticket ${ticketId} (order ${ctx.orderId || "unknown"}).`,
    },
    ["escalate", ticketId, intent],
    { createdAt: virtualNow },
  );
  await sendCustomerReply({
    world,
    ticket: ctx.ticket,
    ticketId,
    secretValues,
    createdAt: virtualNow,
    facts: ["reply", ticketId, "payment_review"],
    text: "Hi there,\n\nThanks for letting us know. Our accounts team is reviewing this for you and will follow up shortly.",
  });
  await setTicketStatus({
    world,
    ticket: ctx.ticket,
    ticketId,
    outcome: "pending_review",
    facts: ["status", ticketId, "pending"],
    createdAt: virtualNow,
  });
  const response = {
    status: "handled",
    summary: `Intake completed for ${intent} ticket ${ticketId} including payments_get read; escalated to #accounts for review with no money moved (FR-2, FR-13, BR-14, BR-15, WF-1).`,
  };
  store.saveTicket({ ticketId, orderId: ctx.orderId || null, customerId: ctx.customerId || null, status: "pending_review", handled: true, intent, response, updatedAt: virtualNow });
  return response;
}
