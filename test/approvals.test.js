import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createApp } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWorldClient } from "../src/worldClient.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "larkspur-apr-"));
}

async function postDeliver(baseUrl, body) {
  const res = await fetch(`${baseUrl}/deliver`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe("WF-5: approval gates, dual approvals, and approval.decided handling", () => {
  const cleanup = [];
  after(async () => {
    for (const fn of cleanup.reverse()) await fn();
  });

  async function setupWorld(fixtures = {}) {
    const dir = makeTempDir();
    const store = createStore(dir);
    const calls = [];
    const tickets = fixtures.tickets ?? {};
    const orders = fixtures.orders ?? {};
    const subscriptions = fixtures.subscriptions ?? {};
    const payments = fixtures.payments ?? {};
    const approvalStatuses = fixtures.approvalStatuses ?? {};
    let approvalSeq = 0;
    let refundSeq = 0;

    const callWorld = async (tool, args, facts) => {
      calls.push({ tool, args, facts });
      switch (tool) {
        case "helpdesk_get_ticket":
          return tickets[args.ticket_id];
        case "helpdesk_search":
          return [];
        case "orders_get":
          return orders[args.order_id];
        case "orders_get_subscription":
          return subscriptions[args.subscription_id];
        case "payments_get":
          return payments[args.order_id] ?? { paid: 50000, refunded: 0, credited: 0, remaining: 50000 };
        case "kitchen_get_cutoffs":
          return fixtures.cutoffs ?? {
            timezone: "Europe/Dublin",
            cutoffs: { Tuesday: { day: "Sunday", time: "18:00" } },
          };
        case "teamchat_request_approval": {
          approvalSeq += 1;
          const id = `apr-${args.channel}-${approvalSeq}`;
          approvalStatuses[id] = "pending";
          return { approval_id: id, status: "pending" };
        }
        case "teamchat_get_approval":
          return { approval_id: args.approval_id, status: approvalStatuses[args.approval_id] ?? "pending" };
        case "payments_refund":
          refundSeq += 1;
          return { refund_id: `ref-${refundSeq}`, status: "pending", amount: args.amount };
        default:
          return { ok: true };
      }
    };

    const world = createWorldClient({ store, callWorld, retryDelayMs: 1 });
    const app = createApp({
      config: {
        host: "127.0.0.1",
        port: 0,
        version: "0.3.0",
        stateDir: dir,
        worldGatewayUrl: "http://127.0.0.1:1",
        worldGatewayToken: "secret-apr-token-999",
      },
      store,
      world,
    });
    const port = await app.listen(0);
    cleanup.push(async () => {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return { baseUrl: `http://127.0.0.1:${port}`, store, calls, approvalStatuses, payments };
  }

  it("AC-14 & AC-16: defers €300.00 (30000) refund, then re-checks balance and executes once on approval", async () => {
    const { baseUrl, calls, store, approvalStatuses } = await setupWorld({
      tickets: { "T-300": { ticket_id: "T-300", customer: "cust-1", order_id: "O-300", text: "Missing catering box", meal_price: 30000 } },
      orders: { "O-300": { order_id: "O-300", customer: "cust-1", total: 35000 } },
      payments: { "O-300": { paid: 35000, remaining: 35000 } },
    });

    const deferred = await postDeliver(baseUrl, {
      request_id: "req-ac14",
      kind: "ticket.created",
      virtual_now: "2026-12-21T10:00:00Z",
      payload: { ticket_id: "T-300", order_id: "O-300" },
    });
    assert.equal(deferred.body.status, "deferred");
    assert.match(deferred.body.summary, /BR-7/);
    assert.match(deferred.body.summary, /BR-16/);
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);
    const reqApr = calls.find((c) => c.tool === "teamchat_request_approval");
    assert.equal(reqApr.args.channel, "accounts");
    assert.equal(reqApr.args.amount, 30000);
    assert.equal(calls.find((c) => c.tool === "helpdesk_set_status").args.status, "pending");

    calls.length = 0;
    approvalStatuses["apr-accounts-1"] = "approved";
    const approved = await postDeliver(baseUrl, {
      request_id: "req-ac16-1",
      kind: "approval.decided",
      virtual_now: "2026-12-21T11:00:00Z",
      payload: { approval_id: "apr-accounts-1", subject: "O-300", amount: 30000, decision: "approved", by: "aoife" },
    });
    assert.equal(approved.body.status, "handled");
    assert.match(approved.body.summary, /WF-5/);
    const toolSeq = calls.map((c) => c.tool);
    assert.ok(toolSeq.indexOf("payments_get") < toolSeq.indexOf("payments_refund"));
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 1);
    assert.equal(calls.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");
    assert.ok(calls.find((c) => c.tool === "helpdesk_reply").args.text.endsWith("The Larkspur Pantry team"));
    assert.equal(store.getRefund("ref-1")?.status, "pending");

    // Re-delivery under a NEW request_id must not repeat refund or reply.
    calls.length = 0;
    const dup = await postDeliver(baseUrl, {
      request_id: "req-ac16-2",
      kind: "approval.decided",
      virtual_now: "2026-12-21T11:05:00Z",
      payload: { approval_id: "apr-accounts-1", subject: "O-300", amount: 30000, decision: "approved", by: "aoife" },
    });
    assert.deepEqual(dup.body, approved.body);
    assert.equal(calls.length, 0);
  });

  it("AC-16 safety re-check: blocks approved refund if still pending in chat or if remaining balance dropped", async () => {
    const { baseUrl, calls, payments, approvalStatuses } = await setupWorld({
      tickets: { "T-drop": { ticket_id: "T-drop", customer: "cust-1", order_id: "O-drop", text: "Missing box", meal_price: 30000 } },
      orders: { "O-drop": { order_id: "O-drop", customer: "cust-1", total: 35000 } },
      payments: { "O-drop": { paid: 35000, remaining: 35000 } },
    });

    await postDeliver(baseUrl, {
      request_id: "req-drop-1",
      kind: "ticket.created",
      virtual_now: "2026-12-21T10:00:00Z",
      payload: { ticket_id: "T-drop", order_id: "O-drop" },
    });

    calls.length = 0;
    approvalStatuses["apr-accounts-1"] = "pending";
    const stillPending = await postDeliver(baseUrl, {
      request_id: "req-drop-2",
      kind: "approval.decided",
      virtual_now: "2026-12-21T11:00:00Z",
      payload: { approval_id: "apr-accounts-1", subject: "O-drop", amount: 30000, decision: "approved", by: "aoife" },
    });
    assert.equal(stillPending.body.status, "deferred");
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);

    // Now approval is approved, but remaining balance dropped below 30000.
    calls.length = 0;
    approvalStatuses["apr-accounts-1"] = "approved";
    payments["O-drop"] = { paid: 35000, refunded: 20000, remaining: 15000 };
    const blocked = await postDeliver(baseUrl, {
      request_id: "req-drop-3",
      kind: "approval.decided",
      virtual_now: "2026-12-21T11:05:00Z",
      payload: { approval_id: "apr-accounts-1", subject: "O-drop", amount: 30000, decision: "approved", by: "aoife" },
    });
    assert.equal(blocked.body.status, "handled");
    assert.match(blocked.body.summary, /BR-5/);
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);
    assert.equal(calls.find((c) => c.tool === "teamchat_post").args.channel, "accounts");
    assert.equal(calls.find((c) => c.tool === "helpdesk_set_status").args.status, "pending");
  });

  it("AC-17: declined approval moves no money, replies warmly, and marks ticket solved", async () => {
    const { baseUrl, calls, approvalStatuses } = await setupWorld({
      tickets: { "T-rej": { ticket_id: "T-rej", customer: "cust-1", order_id: "O-rej", text: "Missing box", meal_price: 30000 } },
      orders: { "O-rej": { order_id: "O-rej", customer: "cust-1", total: 35000 } },
      payments: { "O-rej": { paid: 35000, remaining: 35000 } },
    });

    await postDeliver(baseUrl, {
      request_id: "req-rej-init",
      kind: "ticket.created",
      virtual_now: "2026-12-21T10:00:00Z",
      payload: { ticket_id: "T-rej", order_id: "O-rej" },
    });

    calls.length = 0;
    approvalStatuses["apr-accounts-1"] = "rejected";
    const rejected = await postDeliver(baseUrl, {
      request_id: "req-rej-dec",
      kind: "approval.decided",
      virtual_now: "2026-12-21T11:00:00Z",
      payload: { approval_id: "apr-accounts-1", subject: "O-rej", amount: 30000, decision: "rejected", by: "aoife" },
    });
    assert.equal(rejected.body.status, "handled");
    assert.match(rejected.body.summary, /BR-12/);
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);
    assert.match(calls.find((c) => c.tool === "helpdesk_reply").args.text, /aren't able to approve/i);
    assert.ok(calls.find((c) => c.tool === "helpdesk_reply").args.text.endsWith("The Larkspur Pantry team"));
    assert.equal(calls.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");
  });

  it("AC-19: defers office- €15.00 missing-item refund to #office-orders only and executes approved office- skip", async () => {
    const { baseUrl, calls, store, approvalStatuses } = await setupWorld({
      tickets: {
        "T-off-pay15": { ticket_id: "T-off-pay15", customer: "office-acme", order_id: "O-off-pay15", text: "Missing soup bowl", meal_price: 1500 },
        "T-off-skip": { ticket_id: "T-off-skip", customer: "office-acme", order_id: "O-off-skip", text: "Skip our Tuesday box" },
      },
      orders: {
        "O-off-pay15": { order_id: "O-off-pay15", customer: "office-acme", total: 10000 },
        "O-off-skip": { order_id: "O-off-skip", customer: "office-acme", total: 10000, subscription_id: "sub-off-1" },
      },
      subscriptions: {
        "sub-off-1": { subscription_id: "sub-off-1", customer: "office-acme", delivery_day: "Tuesday", allergens: [] },
      },
      payments: { "O-off-pay15": { paid: 10000, remaining: 10000 } },
    });

    const payRes = await postDeliver(baseUrl, {
      request_id: "req-off-pay15",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:00:00Z",
      payload: { ticket_id: "T-off-pay15", order_id: "O-off-pay15" },
    });
    assert.equal(payRes.body.status, "deferred");
    assert.match(payRes.body.summary, /BR-9/);
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);
    const reqs = calls.filter((c) => c.tool === "teamchat_request_approval");
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].args.channel, "office-orders");

    calls.length = 0;
    const skipInit = await postDeliver(baseUrl, {
      request_id: "req-off-skip-1",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:00:00Z",
      payload: { ticket_id: "T-off-skip", order_id: "O-off-skip" },
    });
    assert.equal(skipInit.body.status, "deferred");
    assert.equal(calls.filter((c) => c.tool === "subscription_skip").length, 0);

    calls.length = 0;
    approvalStatuses["apr-office-orders-2"] = "approved";
    const skipDone = await postDeliver(baseUrl, {
      request_id: "req-off-skip-2",
      kind: "approval.decided",
      virtual_now: "2026-12-20T17:10:00Z",
      payload: { approval_id: "apr-office-orders-2", subject: "O-off-skip", amount: 0, decision: "approved", by: "tomas" },
    });
    assert.equal(skipDone.body.status, "handled");
    assert.deepEqual(calls.find((c) => c.tool === "subscription_skip").args, { subscription_id: "sub-off-1", week: "2026-W52" });
    assert.equal(store.getPackingEventsForWeek("2026-W52").length, 1);
    assert.equal(store.getPackingEventsForWeek("2026-W52")[0].action, "skip");
  });

  it("AC-20: dual approval requires BOTH #office-orders and #accounts for office- missing > €20 and spoiled >= €300", async () => {
    const { baseUrl, calls, store, approvalStatuses } = await setupWorld({
      tickets: {
        "T-dual-m25": { ticket_id: "T-dual-m25", customer: "office-acme", order_id: "O-dual-m25", text: "Missing team lunch item", meal_price: 2500 },
        "T-dual-ok": { ticket_id: "T-dual-ok", customer: "office-acme", order_id: "O-dual-ok", text: "Spoiled team lunch catering", has_photo: true, meal_price: 35000 },
        "T-dual-no": { ticket_id: "T-dual-no", customer: "office-acme", order_id: "O-dual-no", text: "Missing office catering", meal_price: 5000 },
      },
      orders: {
        "O-dual-m25": { order_id: "O-dual-m25", customer: "office-acme", total: 10000 },
        "O-dual-ok": { order_id: "O-dual-ok", customer: "office-acme", total: 40000 },
        "O-dual-no": { order_id: "O-dual-no", customer: "office-acme", total: 40000 },
      },
      payments: {
        "O-dual-m25": { paid: 10000, remaining: 10000 },
        "O-dual-ok": { paid: 40000, remaining: 40000 },
        "O-dual-no": { paid: 40000, remaining: 40000 },
      },
    });

    // 1. office- missing €25.00 (2500 > 2000) -> BOTH #office-orders and #accounts required.
    const m25Init = await postDeliver(baseUrl, {
      request_id: "req-dual-m25-0",
      kind: "ticket.created",
      virtual_now: "2026-12-21T09:00:00Z",
      payload: { ticket_id: "T-dual-m25", order_id: "O-dual-m25" },
    });
    assert.equal(m25Init.body.status, "deferred");
    assert.match(m25Init.body.summary, /BR-7/);
    assert.match(m25Init.body.summary, /BR-9/);
    assert.match(m25Init.body.summary, /BR-10/);
    assert.deepEqual(
      calls.filter((c) => c.tool === "teamchat_request_approval").map((r) => r.args.channel).sort(),
      ["accounts", "office-orders"],
    );
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);

    // 2. office- spoiled €350.00 (35000 >= 30000) -> both approved executes payments_refund once (never credit).
    calls.length = 0;
    const init = await postDeliver(baseUrl, {
      request_id: "req-dual-ok-0",
      kind: "ticket.created",
      virtual_now: "2026-12-21T10:00:00Z",
      payload: { ticket_id: "T-dual-ok", order_id: "O-dual-ok" },
    });
    assert.equal(init.body.status, "deferred");
    assert.match(init.body.summary, /BR-8/);
    assert.match(init.body.summary, /BR-9/);
    assert.match(init.body.summary, /BR-10/);
    assert.match(init.body.summary, /BR-19/);
    const reqs = calls.filter((c) => c.tool === "teamchat_request_approval");
    assert.deepEqual(reqs.map((r) => r.args.channel).sort(), ["accounts", "office-orders"]);
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);
    assert.equal(calls.filter((c) => c.tool === "payments_issue_credit").length, 0);

    // Only Tomás approves -> still deferred, NO mutation.
    calls.length = 0;
    approvalStatuses["apr-office-orders-3"] = "approved";
    const partial = await postDeliver(baseUrl, {
      request_id: "req-dual-ok-1",
      kind: "approval.decided",
      virtual_now: "2026-12-21T10:30:00Z",
      payload: { approval_id: "apr-office-orders-3", subject: "O-dual-ok", amount: 35000, decision: "approved", by: "tomas" },
    });
    assert.equal(partial.body.status, "deferred");
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);

    // Aoife also approves -> executes payments_refund ONCE, tracks spoiled refund_id.
    calls.length = 0;
    approvalStatuses["apr-accounts-4"] = "approved";
    const finalOk = await postDeliver(baseUrl, {
      request_id: "req-dual-ok-2",
      kind: "approval.decided",
      virtual_now: "2026-12-21T11:00:00Z",
      payload: { approval_id: "apr-accounts-4", subject: "O-dual-ok", amount: 35000, decision: "approved", by: "aoife" },
    });
    assert.equal(finalOk.body.status, "handled");
    assert.equal(calls.filter((c) => c.tool === "payments_issue_credit").length, 0);
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 1);
    assert.equal(calls.find((c) => c.tool === "payments_refund").args.amount, 35000);
    assert.match(calls.find((c) => c.tool === "helpdesk_reply").args.text, /updated policy/i);
    assert.ok(calls.find((c) => c.tool === "helpdesk_reply").args.text.endsWith("The Larkspur Pantry team"));
    assert.equal(calls.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");
    assert.equal(store.getRefund("ref-1")?.item_type, "spoiled");

    // 3. Partial approve then reject flow for office- missing €50.00
    await postDeliver(baseUrl, {
      request_id: "req-dual-no-0",
      kind: "ticket.created",
      virtual_now: "2026-12-21T12:00:00Z",
      payload: { ticket_id: "T-dual-no", order_id: "O-dual-no" },
    });
    approvalStatuses["apr-office-orders-5"] = "approved";
    const p2 = await postDeliver(baseUrl, {
      request_id: "req-dual-no-1",
      kind: "approval.decided",
      virtual_now: "2026-12-21T12:15:00Z",
      payload: { approval_id: "apr-office-orders-5", subject: "O-dual-no", amount: 5000, decision: "approved", by: "tomas" },
    });
    assert.equal(p2.body.status, "deferred");

    calls.length = 0;
    approvalStatuses["apr-accounts-6"] = "rejected";
    const finalNo = await postDeliver(baseUrl, {
      request_id: "req-dual-no-2",
      kind: "approval.decided",
      virtual_now: "2026-12-21T12:30:00Z",
      payload: { approval_id: "apr-accounts-6", subject: "O-dual-no", amount: 5000, decision: "rejected", by: "aoife" },
    });
    assert.equal(finalNo.body.status, "handled");
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);
    assert.equal(calls.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");
  });

  it("BR-18 / AC-12: re-checks >€20 missing-item gate and spoiled card-refund upgrade on legacy in-flight approval.decided", async () => {
    const { baseUrl, calls, store, approvalStatuses } = await setupWorld({
      payments: {
        "O-inf-m50": { paid: 10000, remaining: 10000 },
        "O-inf-sp": { paid: 10000, remaining: 10000 },
      },
    });

    // Legacy v1 in-flight office- €50.00 missing-item refund intent with ONLY #office-orders approval.
    store.savePendingIntent({
      intentId: "intent:T-inf-m50:refund",
      ticketId: "T-inf-m50",
      orderId: "O-inf-m50",
      customerId: "office-legacy",
      actionType: "payments_refund",
      params: { order_id: "O-inf-m50", amount: 5000, reason: "Missing item card refund for ticket T-inf-m50" },
      facts: ["refund", "T-inf-m50", "O-inf-m50", 5000],
      requiredApprovals: [{ channel: "office-orders", approval_id: "apr-leg-1", status: "pending" }],
      status: "pending",
      updatedAt: "2026-12-19T10:00:00Z",
    });
    store.saveApproval({
      approvalId: "apr-leg-1",
      intentId: "intent:T-inf-m50:refund",
      channel: "office-orders",
      status: "pending",
      subject: "O-inf-m50",
      amount: 5000,
      updatedAt: "2026-12-19T10:00:00Z",
    });

    // Tomás approves -> MUST NOT call payments_refund; MUST request Aoife's #accounts approval!
    approvalStatuses["apr-leg-1"] = "approved";
    const recheck = await postDeliver(baseUrl, {
      request_id: "req-inf-m50-1",
      kind: "approval.decided",
      virtual_now: "2026-12-21T10:00:00Z",
      payload: { approval_id: "apr-leg-1", subject: "O-inf-m50", amount: 5000, decision: "approved", by: "tomas" },
    });
    assert.equal(recheck.body.status, "deferred");
    assert.match(recheck.body.summary, /BR-7/);
    assert.match(recheck.body.summary, /BR-18/);
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);
    const reqAccounts = calls.find((c) => c.tool === "teamchat_request_approval");
    assert.ok(reqAccounts);
    assert.equal(reqAccounts.args.channel, "accounts");
    assert.equal(reqAccounts.args.amount, 5000);

    // Aoife approves -> re-checks remaining balance and executes payments_refund ONCE.
    calls.length = 0;
    approvalStatuses["apr-accounts-1"] = "approved";
    const finalM50 = await postDeliver(baseUrl, {
      request_id: "req-inf-m50-2",
      kind: "approval.decided",
      virtual_now: "2026-12-21T11:00:00Z",
      payload: { approval_id: "apr-accounts-1", subject: "O-inf-m50", amount: 5000, decision: "approved", by: "aoife" },
    });
    assert.equal(finalM50.body.status, "handled");
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 1);
    assert.equal(calls.find((c) => c.tool === "payments_refund").args.amount, 5000);
    assert.equal(store.getRefund("ref-1")?.item_type, "missing");

    // Legacy v1 in-flight spoiled-item store credit intent upgrades to payments_refund on approval.
    store.savePendingIntent({
      intentId: "intent:T-inf-sp:credit",
      ticketId: "T-inf-sp",
      orderId: "O-inf-sp",
      customerId: "office-legacy",
      actionType: "payments_issue_credit",
      params: { order_id: "O-inf-sp", amount: 1800, reason: "Spoiled item store credit for ticket T-inf-sp (photo verified)" },
      facts: ["credit", "T-inf-sp", "O-inf-sp", 1800],
      requiredApprovals: [{ channel: "office-orders", approval_id: "apr-leg-sp", status: "pending" }],
      status: "pending",
      updatedAt: "2026-12-19T10:00:00Z",
    });
    store.saveApproval({
      approvalId: "apr-leg-sp",
      intentId: "intent:T-inf-sp:credit",
      channel: "office-orders",
      status: "pending",
      subject: "O-inf-sp",
      amount: 1800,
      updatedAt: "2026-12-19T10:00:00Z",
    });

    calls.length = 0;
    approvalStatuses["apr-leg-sp"] = "approved";
    const spDone = await postDeliver(baseUrl, {
      request_id: "req-inf-sp-1",
      kind: "approval.decided",
      virtual_now: "2026-12-21T12:00:00Z",
      payload: { approval_id: "apr-leg-sp", subject: "O-inf-sp", amount: 1800, decision: "approved", by: "tomas" },
    });
    assert.equal(spDone.body.status, "handled");
    assert.match(spDone.body.summary, /BR-18/);
    assert.match(spDone.body.summary, /BR-19/);
    assert.equal(calls.filter((c) => c.tool === "payments_issue_credit").length, 0);
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 1);
    assert.equal(store.getRefund("ref-2")?.item_type, "spoiled");
    assert.match(calls.find((c) => c.tool === "helpdesk_reply").args.text, /updated policy/i);
  });

  it("BR-18 / AC-7: re-checks Thursday cutoff on approval.decided with stale 18:00 config, shifts to next week, and does not reverse executed changes", async () => {
    const { baseUrl, calls, store, approvalStatuses } = await setupWorld({
      cutoffs: {
        timezone: "Europe/Dublin",
        cutoffs: {
          Tuesday: { day: "Sunday", time: "18:00" },
          Thursday: { day: "Tuesday", time: "18:00" },
          Saturday: { day: "Thursday", time: "18:00" },
        },
      },
      tickets: {
        "T-off-thu": { ticket_id: "T-off-thu", customer: "office-acme", order_id: "O-off-thu", text: "Skip our Thursday box please" },
      },
      orders: {
        "O-off-thu": { order_id: "O-off-thu", customer: "office-acme", total: 20000, subscription_id: "sub-off-thu" },
      },
      subscriptions: {
        "sub-off-thu": { subscription_id: "sub-off-thu", customer: "office-acme", delivery_day: "Thursday", allergens: [] },
      },
    });

    // Submitted Tue 11:00 Irish time -> initially targets 2026-W52.
    const init = await postDeliver(baseUrl, {
      request_id: "req-off-thu-1",
      kind: "ticket.created",
      virtual_now: "2026-12-22T11:00:00Z",
      payload: { ticket_id: "T-off-thu", order_id: "O-off-thu" },
    });
    assert.equal(init.body.status, "deferred");
    assert.equal(store.getPendingIntent("intent:T-off-thu:skip")?.params.week, "2026-W52");
    assert.equal(calls.filter((c) => c.tool === "subscription_skip").length, 0);

    // Approved Tue 12:00:00 Irish time -> cutoff passed, shifts to 2026-W53 and posts discrepancy notice.
    calls.length = 0;
    approvalStatuses["apr-office-orders-1"] = "approved";
    const approved = await postDeliver(baseUrl, {
      request_id: "req-off-thu-2",
      kind: "approval.decided",
      virtual_now: "2026-12-22T12:00:00Z",
      payload: { approval_id: "apr-office-orders-1", subject: "O-off-thu", amount: 0, decision: "approved", by: "tomas" },
    });
    assert.equal(approved.body.status, "handled");
    assert.match(approved.body.summary, /FR-11/);
    assert.match(approved.body.summary, /FR-13/);
    assert.match(approved.body.summary, /BR-2/);
    assert.match(approved.body.summary, /BR-3/);
    assert.match(approved.body.summary, /BR-18/);
    assert.deepEqual(calls.find((c) => c.tool === "subscription_skip").args, {
      subscription_id: "sub-off-thu",
      week: "2026-W53",
    });
    assert.equal(calls.filter((c) => c.tool === "teamchat_post").length, 1);
    assert.match(calls.find((c) => c.tool === "helpdesk_reply").args.text, /following week \(2026-W53\)/i);
    assert.ok(calls.find((c) => c.tool === "helpdesk_reply").args.text.endsWith("The Larkspur Pantry team"));
    assert.equal(calls.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");
    assert.equal(store.getPackingEventsForWeek("2026-W53").some((e) => e.subscription_id === "sub-off-thu"), true);
    assert.equal(store.getPackingEventsForWeek("2026-W52").some((e) => e.subscription_id === "sub-off-thu"), false);

    // Re-delivery after execution must not reverse or re-run the skip.
    calls.length = 0;
    const replay = await postDeliver(baseUrl, {
      request_id: "req-off-thu-3",
      kind: "approval.decided",
      virtual_now: "2026-12-22T15:00:00Z",
      payload: { approval_id: "apr-office-orders-1", subject: "O-off-thu", amount: 0, decision: "approved", by: "tomas" },
    });
    assert.deepEqual(replay.body, approved.body);
    assert.equal(calls.length, 0);
  });

  it("AC-20 / BR-10 / FR-7: waits for each approval.decided delivery before acting and handles concurrent approvals once", async () => {
    const dir = makeTempDir();
    const store = createStore(dir);
    const calls = [];
    const approvalRecords = {};
    let approvalSeq = 0;

    const callWorld = async (tool, args, facts) => {
      calls.push({ tool, args, facts });
      switch (tool) {
        case "helpdesk_get_ticket":
          if (args.ticket_id === "T-seq-sp") {
            return {
              ticket_id: args.ticket_id,
              customer: "office-acme",
              order_id: "O-seq-sp",
              text: "Spoiled catering tray (€350.00). Photo attached.",
            };
          }
          return {
            ticket_id: args.ticket_id,
            customer: "office-acme",
            order_id: args.ticket_id === "T-seq-m25" ? "O-seq-m25" : "O-conc",
            text: "Missing team lunch items worth €25.00.",
          };
        case "helpdesk_search":
          return [];
        case "orders_get":
          return { order_id: args.order_id, customer: "office-acme", total: args.order_id === "O-seq-sp" ? 40000 : 10000 };
        case "payments_get":
          return args.order_id === "O-seq-sp"
            ? { paid: 40000, remaining: 40000 }
            : { paid: 10000, remaining: 10000 };
        case "teamchat_request_approval": {
          approvalSeq += 1;
          const id = `apr-${args.channel}-${approvalSeq}`;
          approvalRecords[id] = { approval_id: id, status: "pending" };
          return { approval_id: id, status: "pending" };
        }
        case "teamchat_get_approval":
          await new Promise((resolve) => setTimeout(resolve, 10));
          return approvalRecords[args.approval_id] ?? { status: "pending" };
        case "payments_refund":
          return { refund_id: `ref-${args.order_id}`, status: "pending", amount: args.amount };
        default:
          return { ok: true };
      }
    };

    const world = createWorldClient({ store, callWorld, retryDelayMs: 1 });
    const app = createApp({
      config: {
        host: "127.0.0.1",
        port: 0,
        version: "0.3.0",
        stateDir: dir,
        worldGatewayUrl: "http://127.0.0.1:1",
        worldGatewayToken: "secret-apr-token-999",
      },
      store,
      world,
    });
    const port = await app.listen(0);
    cleanup.push(async () => {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Even if both approvals are already decided in teamchat_get_approval,
    //    the first approval.decided delivery must stay deferred and move no money (AC-20).
    const spInit = await postDeliver(baseUrl, {
      request_id: "req-seq-sp-0",
      kind: "ticket.created",
      virtual_now: "2026-12-21T08:00:00Z",
      payload: { ticket_id: "T-seq-sp", order_id: "O-seq-sp" },
    });
    assert.equal(spInit.body.status, "deferred");

    calls.length = 0;
    approvalRecords["apr-office-orders-1"] = { approval: { state: "approved" } };
    approvalRecords["apr-accounts-2"] = { approval_id: "apr-accounts-2", status: "rejected" };
    const spFirst = await postDeliver(baseUrl, {
      request_id: "req-seq-sp-1",
      kind: "approval.decided",
      virtual_now: "2026-12-21T08:10:00Z",
      payload: { approval_id: "apr-office-orders-1", subject: "O-seq-sp", amount: 35000, decision: "approved", by: "tomas" },
    });
    assert.equal(spFirst.body.status, "deferred");
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);
    assert.equal(calls.filter((c) => c.tool === "helpdesk_reply").length, 0);
    assert.equal(calls.filter((c) => c.tool === "helpdesk_set_status").length, 0);

    calls.length = 0;
    const spSecond = await postDeliver(baseUrl, {
      request_id: "req-seq-sp-2",
      kind: "approval.decided",
      virtual_now: "2026-12-21T08:15:00Z",
      payload: { approval_id: "apr-accounts-2", subject: "O-seq-sp", amount: 35000, decision: "rejected", by: "aoife" },
    });
    assert.equal(spSecond.body.status, "handled");
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);
    assert.equal(calls.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");

    // 2. Decision alias ({ status: "pending", decision: "approved" }) + boolean/outcome aliases execute on 2nd approval
    const seqInit = await postDeliver(baseUrl, {
      request_id: "req-seq-m25-0",
      kind: "ticket.created",
      virtual_now: "2026-12-21T09:00:00Z",
      payload: { ticket_id: "T-seq-m25", order_id: "O-seq-m25" },
    });
    assert.equal(seqInit.body.status, "deferred");

    calls.length = 0;
    approvalRecords["apr-office-orders-3"] = { approval_id: "apr-office-orders-3", approved: true };
    approvalRecords["apr-accounts-4"] = { approval_id: "apr-accounts-4", status: "pending", decision: "approved" };
    const seqFirst = await postDeliver(baseUrl, {
      request_id: "req-seq-m25-1",
      kind: "approval.decided",
      virtual_now: "2026-12-21T09:05:00Z",
      payload: { approval_id: "apr-office-orders-3", subject: "O-seq-m25", amount: 2500, decision: "approved", by: "tomas" },
    });
    assert.equal(seqFirst.body.status, "deferred");
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);

    calls.length = 0;
    const seqDone = await postDeliver(baseUrl, {
      request_id: "req-seq-m25-2",
      kind: "approval.decided",
      virtual_now: "2026-12-21T09:10:00Z",
      payload: { approval_id: "apr-accounts-4", subject: "O-seq-m25", amount: 2500, decision: "approved", by: "aoife" },
    });
    assert.equal(seqDone.body.status, "handled");
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 1);
    assert.equal(calls.find((c) => c.tool === "payments_refund").args.amount, 2500);

    // 3. Concurrent approval.decided deliveries return deferred for first, handled for second, and refund once
    const concInit = await postDeliver(baseUrl, {
      request_id: "req-conc-0",
      kind: "ticket.created",
      virtual_now: "2026-12-21T10:00:00Z",
      payload: { ticket_id: "T-conc", order_id: "O-conc" },
    });
    assert.equal(concInit.body.status, "deferred");

    calls.length = 0;
    approvalRecords["apr-office-orders-5"] = { approval_id: "apr-office-orders-5", status: "approved" };
    approvalRecords["apr-accounts-6"] = { approval_id: "apr-accounts-6", outcome: "approved" };
    const [r1, r2] = await Promise.all([
      postDeliver(baseUrl, {
        request_id: "req-conc-1",
        kind: "approval.decided",
        virtual_now: "2026-12-21T10:05:00Z",
        payload: { approval_id: "apr-office-orders-5", subject: "O-conc", amount: 2500, decision: "approved", by: "tomas" },
      }),
      postDeliver(baseUrl, {
        request_id: "req-conc-2",
        kind: "approval.decided",
        virtual_now: "2026-12-21T10:05:00Z",
        payload: { approval_id: "apr-accounts-6", subject: "O-conc", amount: 2500, decision: "approved", by: "aoife" },
      }),
    ]);
    assert.deepEqual([r1.body.status, r2.body.status].sort(), ["deferred", "handled"]);
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 1);
  });
});
