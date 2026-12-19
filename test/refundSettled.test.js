import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createApp } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWorldClient } from "../src/worldClient.js";

describe("refund.settled handler (FR-8, AC-22)", () => {
  const cleanup = [];

  after(async () => {
    for (const fn of cleanup.reverse()) {
      await fn();
    }
  });

  async function startRefundApp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "larkspur-refund-"));
    const store = createStore(dir);
    const calls = [];
    const world = createWorldClient({
      store,
      callWorld: async (tool, args, facts) => {
        calls.push({ tool, args, facts });
        return { ok: true };
      },
    });
    const app = createApp({
      config: {
        host: "127.0.0.1",
        port: 0,
        version: "0.1.0",
        stateDir: dir,
        worldGatewayUrl: "",
        worldGatewayToken: "",
      },
      store,
      world,
    });
    const port = await app.listen(0);
    cleanup.push(async () => {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return { baseUrl: `http://127.0.0.1:${port}`, store, calls };
  }

  async function deliver(baseUrl, body) {
    const res = await fetch(`${baseUrl}/deliver`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  it("AC-22: records settled status once across same and new request_ids with no tool calls", async () => {
    const { baseUrl, store, calls } = await startRefundApp();

    store.recordRefund({
      refundId: "ref-1",
      orderId: "O-1",
      ticketId: "T-1",
      amount: 1500,
      status: "pending",
      idempotencyKey: "idk-1",
      updatedAt: "2026-12-19T12:00:00Z",
    });

    const first = await deliver(baseUrl, {
      request_id: "req-settle-1",
      kind: "refund.settled",
      virtual_now: "2026-12-20T10:00:00Z",
      payload: { refund_id: "ref-1", order_id: "O-1", amount: 1500, status: "settled" },
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.status, "handled");
    assert.match(first.body.summary, /FR-8/);
    assert.equal(store.getRefund("ref-1")?.status, "settled");
    assert.equal(store.getRefund("ref-1")?.ticket_id, "T-1");
    assert.equal(store.getRefund("ref-1")?.amount, 1500);
    assert.equal(calls.length, 0);

    const exactReplay = await deliver(baseUrl, {
      request_id: "req-settle-1",
      kind: "refund.settled",
      virtual_now: "2026-12-20T10:01:00Z",
      payload: { refund_id: "ref-1", order_id: "O-1", amount: 1500, status: "settled" },
    });
    assert.deepEqual(exactReplay.body, first.body);
    assert.equal(calls.length, 0);

    const newReqDuplicate = await deliver(baseUrl, {
      request_id: "req-settle-2",
      kind: "refund.settled",
      virtual_now: "2026-12-20T10:02:00Z",
      payload: { refund_id: "ref-1", order_id: "O-1", amount: 1500, status: "settled" },
    });
    assert.equal(newReqDuplicate.status, 200);
    assert.equal(newReqDuplicate.body.status, "handled");
    assert.match(newReqDuplicate.body.summary, /already recorded as settled/);
    assert.equal(calls.length, 0);
  });

  it("handles refund.settled arriving with numeric-string amount even if refund row was not pre-seeded", async () => {
    const { baseUrl, store, calls } = await startRefundApp();

    const res = await deliver(baseUrl, {
      request_id: "req-settle-new",
      kind: "refund.settled",
      virtual_now: "2026-12-20T11:00:00Z",
      payload: { refund_id: "ref-2", order_id: "O-2", amount: "2500", status: "settled" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "handled");
    assert.equal(store.getRefund("ref-2")?.status, "settled");
    assert.equal(store.getRefund("ref-2")?.amount, 2500);
    assert.equal(calls.length, 0);
  });

  it("rejects malformed or non-settled refund.settled payloads cleanly", async () => {
    const { baseUrl, store } = await startRefundApp();

    const missing = await deliver(baseUrl, {
      request_id: "req-settle-bad-1",
      kind: "refund.settled",
      virtual_now: "2026-12-20T11:00:00Z",
      payload: { refund_id: "ref-3" },
    });
    assert.equal(missing.body.status, "rejected");

    const wrongStatus = await deliver(baseUrl, {
      request_id: "req-settle-bad-2",
      kind: "refund.settled",
      virtual_now: "2026-12-20T11:00:00Z",
      payload: { refund_id: "ref-4", order_id: "O-4", status: "pending" },
    });
    assert.equal(wrongStatus.body.status, "rejected");
    assert.equal(store.getRefund("ref-4"), null);
  });
});
