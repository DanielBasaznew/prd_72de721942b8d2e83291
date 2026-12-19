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
    assert.match(rejected.body.summary, /BR-11/);
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);
    assert.match(calls.find((c) => c.tool === "helpdesk_reply").args.text, /aren't able to approve/i);
    assert.ok(calls.find((c) => c.tool === "helpdesk_reply").args.text.endsWith("The Larkspur Pantry team"));
    assert.equal(calls.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");
  });

  it("AC-18: defers office- €50.00 refund and executes approved office- skip with packing_events", async () => {
    const { baseUrl, calls, store, approvalStatuses } = await setupWorld({
      tickets: {
        "T-off-pay": { ticket_id: "T-off-pay", customer: "office-acme", order_id: "O-off-pay", text: "Missing soup tray", meal_price: 5000 },
        "T-off-skip": { ticket_id: "T-off-skip", customer: "office-acme", order_id: "O-off-skip", text: "Skip our Tuesday box" },
      },
      orders: {
        "O-off-pay": { order_id: "O-off-pay", customer: "office-acme", total: 10000 },
        "O-off-skip": { order_id: "O-off-skip", customer: "office-acme", total: 10000, subscription_id: "sub-off-1" },
      },
      subscriptions: {
        "sub-off-1": { subscription_id: "sub-off-1", customer: "office-acme", delivery_day: "Tuesday", allergens: [] },
      },
      payments: { "O-off-pay": { paid: 10000, remaining: 10000 } },
    });

    const payRes = await postDeliver(baseUrl, {
      request_id: "req-off-pay",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:00:00Z",
      payload: { ticket_id: "T-off-pay", order_id: "O-off-pay" },
    });
    assert.equal(payRes.body.status, "deferred");
    assert.match(payRes.body.summary, /BR-8/);
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);
    assert.equal(calls.find((c) => c.tool === "teamchat_request_approval").args.channel, "office-orders");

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

  it("AC-19: dual approval requires BOTH #office-orders and #accounts (partial stays deferred; reject declines; both executes once)", async () => {
    const { baseUrl, calls, approvalStatuses } = await setupWorld({
      tickets: {
        "T-dual-ok": { ticket_id: "T-dual-ok", customer: "office-acme", order_id: "O-dual-ok", text: "Missing team lunch order", meal_price: 35000 },
        "T-dual-no": { ticket_id: "T-dual-no", customer: "office-acme", order_id: "O-dual-no", text: "Missing office catering", meal_price: 35000 },
      },
      orders: {
        "O-dual-ok": { order_id: "O-dual-ok", customer: "office-acme", total: 40000 },
        "O-dual-no": { order_id: "O-dual-no", customer: "office-acme", total: 40000 },
      },
      payments: {
        "O-dual-ok": { paid: 40000, remaining: 40000 },
        "O-dual-no": { paid: 40000, remaining: 40000 },
      },
    });

    // 1. Both approved flow
    const init = await postDeliver(baseUrl, {
      request_id: "req-dual-ok-0",
      kind: "ticket.created",
      virtual_now: "2026-12-21T10:00:00Z",
      payload: { ticket_id: "T-dual-ok", order_id: "O-dual-ok" },
    });
    assert.equal(init.body.status, "deferred");
    assert.match(init.body.summary, /BR-9/);
    const reqs = calls.filter((c) => c.tool === "teamchat_request_approval");
    assert.deepEqual(reqs.map((r) => r.args.channel).sort(), ["accounts", "office-orders"]);
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);

    // Only Tomás approves -> still deferred, NO mutation.
    calls.length = 0;
    approvalStatuses["apr-office-orders-1"] = "approved";
    const partial = await postDeliver(baseUrl, {
      request_id: "req-dual-ok-1",
      kind: "approval.decided",
      virtual_now: "2026-12-21T10:30:00Z",
      payload: { approval_id: "apr-office-orders-1", subject: "O-dual-ok", amount: 35000, decision: "approved", by: "tomas" },
    });
    assert.equal(partial.body.status, "deferred");
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);

    // Aoife also approves -> executes ONCE.
    calls.length = 0;
    approvalStatuses["apr-accounts-2"] = "approved";
    const finalOk = await postDeliver(baseUrl, {
      request_id: "req-dual-ok-2",
      kind: "approval.decided",
      virtual_now: "2026-12-21T11:00:00Z",
      payload: { approval_id: "apr-accounts-2", subject: "O-dual-ok", amount: 35000, decision: "approved", by: "aoife" },
    });
    assert.equal(finalOk.body.status, "handled");
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 1);
    assert.equal(calls.find((c) => c.tool === "payments_refund").args.amount, 35000);
    assert.equal(calls.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");

    // 2. Partial approve then reject flow
    await postDeliver(baseUrl, {
      request_id: "req-dual-no-0",
      kind: "ticket.created",
      virtual_now: "2026-12-21T12:00:00Z",
      payload: { ticket_id: "T-dual-no", order_id: "O-dual-no" },
    });
    approvalStatuses["apr-office-orders-3"] = "approved";
    const p2 = await postDeliver(baseUrl, {
      request_id: "req-dual-no-1",
      kind: "approval.decided",
      virtual_now: "2026-12-21T12:15:00Z",
      payload: { approval_id: "apr-office-orders-3", subject: "O-dual-no", amount: 35000, decision: "approved", by: "tomas" },
    });
    assert.equal(p2.body.status, "deferred");

    calls.length = 0;
    approvalStatuses["apr-accounts-4"] = "rejected";
    const finalNo = await postDeliver(baseUrl, {
      request_id: "req-dual-no-2",
      kind: "approval.decided",
      virtual_now: "2026-12-21T12:30:00Z",
      payload: { approval_id: "apr-accounts-4", subject: "O-dual-no", amount: 35000, decision: "rejected", by: "aoife" },
    });
    assert.equal(finalNo.body.status, "handled");
    assert.equal(calls.filter((c) => c.tool === "payments_refund").length, 0);
    assert.equal(calls.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");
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
});
