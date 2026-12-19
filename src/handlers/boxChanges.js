import {
  allergenConflicts,
  collectSwapOptions,
  extractRequestedMeal,
  normalizeAllergenList,
} from "../allergenAndMeal.js";
import { extractAddress, extractDeliveryDay, extractIsoWeek, extractPauseWeeks } from "../classifier.js";
import {
  addWeeksToIsoWeek,
  evaluateCutoff,
  normalizeDayName,
  parseTimeToSeconds,
  toZonedParts,
} from "../clock.js";
import { DEFAULT_TIME_ZONE } from "../config.js";
import { sendCustomerReply, setTicketStatus } from "../messaging.js";
import { normalizeToolRecord } from "../normalize.js";

const ACTION_PACKING_MAP = {
  skip: "skip",
  pause: "pause",
  meal_swap: "swap",
};

export const EFFECTIVE_CUTOFFS = {
  tuesday: { day: "sunday", time: "18:00" },
  thursday: { day: "tuesday", time: "12:00" },
  saturday: { day: "thursday", time: "18:00" },
};

function cutoffsEqual(a, b) {
  if (!a || !b) return false;
  return (
    normalizeDayName(a.day) === normalizeDayName(b.day) &&
    parseTimeToSeconds(a.time) === parseTimeToSeconds(b.time)
  );
}

function formatDay(day) {
  return day ? `${day[0].toUpperCase()}${day.slice(1)}` : "upcoming";
}

/**
 * Resolves the effective packing cutoff for a delivery day in Irish time (BR-2, FR-11, BR-18).
 * Thursday is always enforced at Tuesday 12:00 even if kitchen_get_cutoffs lags at Tuesday 18:00.
 */
export function resolveEffectiveCutoff(cutoffs, deliveryDay) {
  const day = normalizeDayName(deliveryDay);
  if (!day) return { rule: null, discrepancy: null };
  if (day === "thursday") {
    const effective = EFFECTIVE_CUTOFFS.thursday;
    const reported = cutoffs?.thursday ?? null;
    const discrepancy =
      reported && !cutoffsEqual(reported, effective)
        ? { deliveryDay: day, reported, effective }
        : null;
    return { rule: effective, discrepancy };
  }
  return { rule: cutoffs?.[day] ?? EFFECTIVE_CUTOFFS[day] ?? null, discrepancy: null };
}

export async function postCutoffDiscrepancy({
  world,
  discrepancy,
  ticketId,
  orderId,
  virtualNow,
}) {
  if (!discrepancy) return false;
  const reported = `${formatDay(discrepancy.reported.day)} ${discrepancy.reported.time}`;
  const effective = `${formatDay(discrepancy.effective.day)} ${discrepancy.effective.time}`;
  const contextRef = orderId ? `ticket ${ticketId}, order ${orderId}` : `ticket ${ticketId}`;
  await world.call(
    "teamchat_post",
    {
      channel: "accounts",
      text: `Cutoff config discrepancy on ${contextRef}: kitchen_get_cutoffs returned ${reported} for Thursday boxes, but the effective cutoff is ${effective} Irish time. Applied ${effective}.`,
    },
    ["cutoff_discrepancy", ticketId],
    { createdAt: virtualNow },
  );
  return true;
}

function parseDayTimeString(value) {
  const match = /^\s*([a-z]+)\s+(\d{1,2}:\d{2}(?::\d{2})?)\s*$/i.exec(String(value ?? ""));
  if (!match) return null;
  const day = normalizeDayName(match[1]);
  return day ? { day, time: match[2] } : null;
}

export function parseCutoffsResponse(raw) {
  const doc = normalizeToolRecord(raw, "kitchen") ?? {};
  const timeZone = String(doc.timezone ?? doc.time_zone ?? doc.tz ?? DEFAULT_TIME_ZONE).trim() || DEFAULT_TIME_ZONE;
  const map = {};
  const source = doc.cutoffs ?? doc.days ?? doc.schedule ?? doc;

  if (Array.isArray(source)) {
    for (const entry of source) {
      if (!entry || typeof entry !== "object") continue;
      const dDay = normalizeDayName(entry.delivery_day ?? entry.deliveryDay ?? entry.day);
      const cDay = normalizeDayName(entry.cutoff_day ?? entry.cutoffDay ?? entry.closes_day ?? entry.local_day);
      const cTime = String(entry.cutoff_time ?? entry.cutoffTime ?? entry.closes_time ?? entry.local_time ?? entry.time ?? "").trim();
      if (dDay && cDay && cTime) map[dDay] = { day: cDay, time: cTime };
    }
  } else if (source && typeof source === "object") {
    for (const [key, val] of Object.entries(source)) {
      const dDay = normalizeDayName(key);
      if (!dDay) continue;
      if (typeof val === "string") {
        const parsed = parseDayTimeString(val);
        if (parsed) map[dDay] = parsed;
      } else if (val && typeof val === "object") {
        const cDay = normalizeDayName(val.cutoff_day ?? val.cutoffDay ?? val.day ?? val.closes_day ?? val.local_day);
        const cTime = String(val.cutoff_time ?? val.cutoffTime ?? val.time ?? val.closes_time ?? val.local_time ?? "").trim();
        if (cDay && cTime) map[dDay] = { day: cDay, time: cTime };
      }
    }
  }

  return { timeZone, cutoffs: map };
}

function resolveDeliveryDay({ subscription, order, ticket, timeZone }) {
  const subDay = normalizeDayName(subscription?.delivery_day ?? subscription?.deliveryDay ?? subscription?.day);
  if (subDay) return subDay;
  const orderDay = normalizeDayName(order?.delivery_day ?? order?.deliveryDay);
  if (orderDay) return orderDay;
  if (order?.delivered_at) {
    const parsed = Date.parse(String(order.delivered_at));
    if (Number.isFinite(parsed)) {
      const zoned = toZonedParts(parsed, order.tz ?? timeZone);
      const d = normalizeDayName(zoned.weekday);
      if (d) return d;
    }
  }
  return extractDeliveryDay(ticket?.text ?? "");
}

function buildActionPlan({ intent, subscription, order, ticket, targetWeek }) {
  const subId = String(subscription?.subscription_id ?? subscription?.id ?? order?.subscription_id ?? ticket?.subscription_id ?? "").trim();
  const orderId = String(order?.order_id ?? order?.id ?? ticket?.order_id ?? "").trim();
  if (intent === "skip") {
    if (!subId) return { missing: "your subscription details" };
    return { tool: "subscription_skip", actionType: "skip", args: { subscription_id: subId, week: targetWeek }, label: `skip for ${targetWeek}`, subId, effectiveWeek: targetWeek };
  }
  if (intent === "pause") {
    if (!subId) return { missing: "your subscription details" };
    const explicitWeek = extractIsoWeek(ticket?.text ?? "");
    const pauseWeeks = extractPauseWeeks(ticket?.text ?? "");
    let untilWeek = targetWeek;
    if (explicitWeek && explicitWeek >= targetWeek) {
      untilWeek = explicitWeek;
    } else if (pauseWeeks && pauseWeeks > 1) {
      untilWeek = addWeeksToIsoWeek(targetWeek, pauseWeeks - 1);
    }
    return { tool: "subscription_pause", actionType: "pause", args: { subscription_id: subId, until_week: untilWeek }, label: `pause until ${untilWeek}`, subId, effectiveWeek: untilWeek };
  }
  if (intent === "cancel") {
    if (!subId) return { missing: "your subscription details" };
    return { tool: "subscription_cancel", actionType: "cancel", args: { subscription_id: subId }, label: `cancellation (effective ${targetWeek})`, subId, effectiveWeek: targetWeek };
  }
  if (intent === "address_change") {
    if (!orderId) return { missing: "your order number" };
    const address = String(ticket?.new_address ?? ticket?.address ?? extractAddress(ticket?.text ?? "") ?? "").trim();
    if (!address) return { missing: "the new delivery address" };
    return { tool: "orders_update_address", actionType: "address_change", args: { order_id: orderId, address }, label: `address update for ${targetWeek}`, subId: subId || null, effectiveWeek: targetWeek };
  }
  return { missing: "what change you would like" };
}

export async function handleBoxChange({ ctx, store, world, envelope, secretValues }) {
  const { ticketId, ticket, customerId, orderId, order, subscription, classification } = ctx;
  const intent = classification.intent;
  const virtualNow = envelope.virtual_now;

  // Always fetch live kitchen cutoffs (BR-2, FR-11); never rely on outdated 48-hour public policy.
  const rawCutoffs = await world.call("kitchen_get_cutoffs", {});
  const { timeZone, cutoffs } = parseCutoffsResponse(rawCutoffs);
  const deliveryDay = resolveDeliveryDay({ subscription, order, ticket, timeZone });
  const { rule: cutoffRule, discrepancy } = resolveEffectiveCutoff(cutoffs, deliveryDay);
  const postedDiscrepancy = await postCutoffDiscrepancy({
    world,
    discrepancy,
    ticketId,
    orderId,
    virtualNow,
  });

  let cutoffResult = null;
  if (deliveryDay && cutoffRule) {
    cutoffResult = evaluateCutoff({
      virtualNow,
      deliveryDay,
      cutoffDay: cutoffRule.day,
      cutoffTime: cutoffRule.time,
      timeZone,
    });
  } else {
    cutoffResult = evaluateCutoff({
      virtualNow,
      deliveryDay: "tuesday",
      cutoffDay: "sunday",
      cutoffTime: "18:00",
      timeZone,
    });
  }
  const targetWeek = cutoffResult.targetWeek;
  const appliedRules = ["FR-4", "FR-10", "FR-11", "FR-15", "BR-2", "BR-3", "BR-15", "BR-16", "NFR-3", "C-2", "WF-2"];
  if (deliveryDay === "thursday") appliedRules.push("BR-18");
  if (postedDiscrepancy) appliedRules.push("FR-13");

  let plan = null;
  if (intent === "meal_swap") {
    const subId = String(subscription?.subscription_id ?? subscription?.id ?? ctx.subscriptionId ?? "").trim();
    if (!subId) {
      return await askMissing({ world, store, ticket, ticketId, orderId, customerId, intent, virtualNow, missing: "your subscription details", secretValues });
    }
    const declaredAllergens = normalizeAllergenList(subscription?.allergens);
    const swapOptions = collectSwapOptions(subscription, ticket);
    const requestedMeal = extractRequestedMeal({ ticket, subscription, order });

    if (!requestedMeal) {
      // Check if all available swap options conflict with declared allergens.
      if (swapOptions.length > 0 && declaredAllergens.length > 0) {
        const allBlocked = swapOptions.every((opt) => allergenConflicts(declaredAllergens, opt.allergens, opt.name).length > 0);
        if (allBlocked) {
          return await refuseAllergenSwap({
            world, store, ticket, ticketId, orderId, customerId, virtualNow,
            mealName: swapOptions[0].name,
            conflicts: allergenConflicts(declaredAllergens, swapOptions[0].allergens, swapOptions[0].name),
            secretValues,
          });
        }
      }
      return await askMissing({ world, store, ticket, ticketId, orderId, customerId, intent, virtualNow, missing: "which meal you would like to swap to", secretValues });
    }

    const conflicts = allergenConflicts(declaredAllergens, requestedMeal.allergens, requestedMeal.name);
    if (conflicts.length > 0) {
      return await refuseAllergenSwap({
        world, store, ticket, ticketId, orderId, customerId, virtualNow,
        mealName: requestedMeal.name,
        conflicts,
        secretValues,
      });
    }
    appliedRules.push("BR-4", "SEC-4");
    plan = {
      tool: "subscription_swap",
      actionType: "meal_swap",
      args: { subscription_id: subId, meal: requestedMeal.name },
      label: `meal swap to ${requestedMeal.name} for ${targetWeek}`,
      subId,
      effectiveWeek: targetWeek,
    };
  } else {
    plan = buildActionPlan({ intent, subscription, order, ticket, targetWeek });
    if (plan.missing) {
      return await askMissing({ world, store, ticket, ticketId, orderId, customerId, intent, virtualNow, missing: plan.missing, secretValues });
    }
  }

  // Office account gate (BR-9, BR-17, AC-19): request #office-orders approval before mutating.
  if (customerId.startsWith("office-")) {
    const approvalFacts = ["approval", ticketId, "office-orders", plan.actionType];
    const approvalRaw = await world.call(
      "teamchat_request_approval",
      {
        channel: "office-orders",
        subject: orderId || ticketId,
        amount: 0,
        reason: `Office customer ${customerId} requested ${plan.label} (${ticketId}).`,
      },
      approvalFacts,
      { createdAt: virtualNow },
    );
    const approvalRec = normalizeToolRecord(approvalRaw, "approval") ?? {};
    const approvalId = String(approvalRec.approval_id ?? approvalRec.id ?? `office-${ticketId}-${plan.actionType}`).trim();
    const intentId = `intent:${ticketId}:${plan.actionType}`;
    const actionFacts = [plan.actionType, ticketId, plan.subId ?? orderId, plan.effectiveWeek];

    store.savePendingIntent({
      intentId,
      ticketId,
      orderId: orderId || null,
      customerId,
      actionType: plan.tool,
      params: { ...plan.args, delivery_day: deliveryDay, iso_week: plan.effectiveWeek, packing_action: ACTION_PACKING_MAP[plan.actionType] ?? null },
      idempotencyKey: null,
      facts: actionFacts,
      requiredApprovals: [{ channel: "office-orders", approval_id: approvalId, status: "pending" }],
      status: "pending",
      updatedAt: virtualNow,
    });
    store.saveApproval({
      approvalId,
      intentId,
      channel: "office-orders",
      status: "pending",
      subject: orderId || ticketId,
      amount: 0,
      updatedAt: virtualNow,
    });

    await sendCustomerReply({
      world, ticket, ticketId, secretValues, createdAt: virtualNow,
      facts: ["reply", ticketId, "pending_approval"],
      text: `Hi there,\n\nWe've received your request for a ${plan.label} on your ${formatDay(deliveryDay)} box. Because this is an office account, Tomás and our office team need to approve the change before we make it. We'll update you as soon as it's approved.`,
    });
    await setTicketStatus({
      world, ticket, ticketId, outcome: "pending_approval",
      facts: ["status", ticketId, "pending"], createdAt: virtualNow,
    });
    const response = {
      status: "deferred",
      summary: `Deferred ${plan.actionType} on office ticket ${ticketId} pending #office-orders approval (${approvalId}); target week ${plan.effectiveWeek}${postedDiscrepancy ? "; posted cutoff discrepancy notice" : ""} (${[...appliedRules, "FR-7", "BR-9", "BR-17", "C-4", "SEC-4"].join(", ")}).`,
    };
    store.saveTicket({ ticketId, orderId: orderId || null, customerId, status: "pending_approval", handled: true, intent, response, updatedAt: virtualNow });
    return response;
  }

  // Non-office customer: execute mutation once with deterministic facts.
  const actionFacts = [
    plan.actionType,
    ticketId,
    plan.args.subscription_id ?? plan.args.order_id,
    plan.args.week ?? plan.args.until_week ?? plan.args.meal ?? plan.args.address ?? plan.effectiveWeek,
  ];
  await world.call(plan.tool, plan.args, actionFacts, { createdAt: virtualNow });

  // Record executed skip/pause/swap in packing_events for weekly packing report (FR-9, BR-14).
  const packingAction = ACTION_PACKING_MAP[plan.actionType];
  if (packingAction && plan.subId) {
    store.recordPackingEvent({
      subscriptionId: plan.subId,
      action: packingAction,
      isoWeek: plan.effectiveWeek,
      deliveryDay: deliveryDay ?? "unknown",
      ticketId,
      orderId: orderId || null,
      createdAt: virtualNow,
    });
  }

  const cutoffNote = cutoffResult.beforeCutoff
    ? `This applies to your ${formatDay(deliveryDay)} box in week ${plan.effectiveWeek}.`
    : `Because our packing cutoff for ${formatDay(deliveryDay)} boxes has passed, this applies to the following week (${plan.effectiveWeek}).`;

  await sendCustomerReply({
    world, ticket, ticketId, secretValues, createdAt: virtualNow,
    facts: ["reply", ticketId, "fulfilled"],
    text: `Hi there,\n\nAll sorted! We've confirmed your ${plan.label}. ${cutoffNote}`,
  });
  await setTicketStatus({
    world, ticket, ticketId, outcome: "fulfilled",
    facts: ["status", ticketId, "solved"], createdAt: virtualNow,
  });

  const response = {
    status: "handled",
    summary: `Executed ${plan.tool} for ticket ${ticketId}; effective week ${plan.effectiveWeek}, beforeCutoff=${cutoffResult.beforeCutoff}${postedDiscrepancy ? "; posted cutoff discrepancy notice" : ""} (${appliedRules.join(", ")}).`,
  };
  store.saveTicket({ ticketId, orderId: orderId || null, customerId, status: "solved", handled: true, intent, response, updatedAt: virtualNow });
  return response;
}

async function refuseAllergenSwap({ world, store, ticket, ticketId, orderId, customerId, virtualNow, mealName, conflicts, secretValues }) {
  const allergenList = conflicts.join(", ");
  await sendCustomerReply({
    world, ticket, ticketId, secretValues, createdAt: virtualNow,
    facts: ["reply", ticketId, "allergen_refused"],
    text: `Hi there,\n\nFor your safety, we can't swap your meal to ${mealName} because it contains ${allergenList}, which is listed as an allergen on your subscription. We haven't made any changes to your box—please let us know if you'd like help choosing another option.`,
  });
  await setTicketStatus({
    world, ticket, ticketId, outcome: "refused",
    facts: ["status", ticketId, "solved"], createdAt: virtualNow,
  });
  const response = {
    status: "handled",
    summary: `Refused unsafe meal swap '${mealName}' on ticket ${ticketId} due to declared allergen conflict (${allergenList}); no subscription_swap called (FR-4, FR-15, BR-4, BR-15, BR-16, SEC-4, WF-2).`,
  };
  store.saveTicket({ ticketId, orderId: orderId || null, customerId, status: "solved", handled: true, intent: "meal_swap", response, updatedAt: virtualNow });
  return response;
}

async function askMissing({ world, store, ticket, ticketId, orderId, customerId, intent, virtualNow, missing, secretValues }) {
  await sendCustomerReply({
    world, ticket, ticketId, secretValues, createdAt: virtualNow,
    facts: ["reply", ticketId, "clarify"],
    text: `Hi there,\n\nWe'd be happy to help with that! Could you please confirm ${missing} so we can get this sorted for you?`,
  });
  await setTicketStatus({
    world, ticket, ticketId, outcome: "waiting",
    facts: ["status", ticketId, "pending"], createdAt: virtualNow,
  });
  const response = {
    status: "handled",
    summary: `Asked customer for missing detail (${missing}) on ticket ${ticketId} before mutating (FR-4, FR-10, FR-15, BR-15, BR-16, WF-2).`,
  };
  store.saveTicket({ ticketId, orderId: orderId || null, customerId, status: "pending_review", handled: true, intent, response, updatedAt: virtualNow });
  return response;
}
