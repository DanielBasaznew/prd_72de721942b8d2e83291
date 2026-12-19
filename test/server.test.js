import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { OutageError, DefinitiveError } from "../src/errors.js";
import { createApp } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWorldClient } from "../src/worldClient.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "larkspur-server-"));
}

async function postJson(baseUrl, route, body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, body: json };
}

describe("HTTP server, allowlist dispatch, idempotency, and outage handling", () => {
  const cleanup = [];

  after(async () => {
    for (const fn of cleanup.reverse()) {
      await fn();
    }
  });

  async function startTestApp({ version = "1.2.3", callWorld, handlers } = {}) {
    const dir = makeTempDir();
    const store = createStore(dir);
    const worldCalls = [];
    const world = createWorldClient({
      store,
      callWorld: async (tool, args, facts) => {
        worldCalls.push({ tool, args, facts });
        if (callWorld) return callWorld(tool, args, facts);
        return { ok: true };
      },
      retryDelayMs: 1,
    });
    const app = createApp({
      config: {
        host: "127.0.0.1",
        port: 0,
        version,
        stateDir: dir,
        worldGatewayUrl: "http://127.0.0.1:1",
        worldGatewayToken: "super-secret-test-token-value",
      },
      store,
      world,
      handlers,
    });
    const port = await app.listen(0);
    cleanup.push(async () => {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return { baseUrl: `http://127.0.0.1:${port}`, app, store, worldCalls };
  }

  it("serves GET /health with PRODUCT_VERSION and restricts routes to /health and /deliver", async () => {
    const { baseUrl } = await startTestApp({ version: "2.4.0" });

    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok", version: "2.4.0" });

    const other = await fetch(`${baseUrl}/other`);
    assert.equal(other.status, 404);

    const wrongMethod = await fetch(`${baseUrl}/deliver`, { method: "GET" });
    assert.equal(wrongMethod.status, 405);
  });

  it("AC-1: rejects unknown delivery kind with no auth header, zero tool calls, and zero state changes", async () => {
    const { baseUrl, store, worldCalls } = await startTestApp();

    const res = await postJson(baseUrl, "/deliver", {
      request_id: "req-unknown-1",
      kind: "unknown.event",
      virtual_now: "2026-12-20T17:59:00Z",
      payload: { foo: "bar" },
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.status, "rejected");
    assert.match(res.body.summary, /FR-1/);
    assert.match(res.body.summary, /SEC-5/);
    assert.equal(worldCalls.length, 0);
    assert.deepEqual(store.countRows(), {
      request_responses: 0,
      tickets: 0,
      approvals: 0,
      pending_intents: 0,
      refunds: 0,
      packing_events: 0,
      packing_reports: 0,
      idempotency_keys: 0,
    });
  });

  it("AC-2: exact request_id replay returns the exact first response without re-running handlers or tools", async () => {
    let calls = 0;
    const { baseUrl, worldCalls } = await startTestApp({
      handlers: {
        "ticket.created": async ({ world, envelope }) => {
          calls += 1;
          await world.call("helpdesk_get_ticket", { ticket_id: envelope.payload.ticket_id });
          return { status: "handled", summary: "Processed ticket T-10 once (FR-1, NFR-1)." };
        },
      },
    });

    const first = await postJson(baseUrl, "/deliver", {
      request_id: "req-replay-1",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:00:00Z",
      payload: { ticket_id: "T-10", order_id: "O-10" },
    });
    const second = await postJson(baseUrl, "/deliver", {
      request_id: "req-replay-1",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:05:00Z",
      payload: { ticket_id: "T-10", order_id: "O-10" },
    });

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, first.body);
    assert.equal(calls, 1);
    assert.equal(worldCalls.length, 1);
  });

  it("AC-3: suppresses duplicate business events arriving under new request_ids", async () => {
    let calls = 0;
    const { baseUrl, worldCalls } = await startTestApp({
      handlers: {
        "ticket.created": async ({ store, world, envelope }) => {
          calls += 1;
          await world.call(
            "helpdesk_set_status",
            { ticket_id: envelope.payload.ticket_id, status: "solved" },
            ["status", envelope.payload.ticket_id, "solved"],
            { createdAt: envelope.virtual_now },
          );
          const response = { status: "handled", summary: "Handled T-20 (FR-1, NFR-1)." };
          store.saveTicket({
            ticketId: envelope.payload.ticket_id,
            orderId: envelope.payload.order_id,
            status: "solved",
            handled: true,
            response,
            updatedAt: envelope.virtual_now,
          });
          return response;
        },
      },
    });

    const first = await postJson(baseUrl, "/deliver", {
      request_id: "req-evt-1",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:00:00Z",
      payload: { ticket_id: "T-20", order_id: "O-20" },
    });
    const second = await postJson(baseUrl, "/deliver", {
      request_id: "req-evt-2",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:01:00Z",
      payload: { ticket_id: "T-20", order_id: "O-20" },
    });

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, first.body);
    assert.equal(calls, 1);
    assert.equal(worldCalls.length, 1);
  });

  it("AC-24: returns HTTP 503 on outage without persisting a final answer, then completes on retry", async () => {
    let attempt = 0;
    const { baseUrl, store } = await startTestApp({
      handlers: {
        "ticket.created": async () => {
          attempt += 1;
          if (attempt === 1) {
            throw new OutageError("timeout", "upstream timed out");
          }
          return { status: "handled", summary: "Completed on retry (NFR-2)." };
        },
      },
    });

    const first = await postJson(baseUrl, "/deliver", {
      request_id: "req-outage-1",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:00:00Z",
      payload: { ticket_id: "T-99", order_id: "O-99" },
    });
    assert.equal(first.status, 503);
    assert.equal(store.getRequestResponse("req-outage-1"), null);

    const retry = await postJson(baseUrl, "/deliver", {
      request_id: "req-outage-1",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:00:05Z",
      payload: { ticket_id: "T-99", order_id: "O-99" },
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.status, "handled");
    assert.equal(store.getRequestResponse("req-outage-1")?.status, "handled");
    assert.equal(attempt, 2);
  });

  it("converts DefinitiveError into 200 rejected rather than 503 and redacts runtime secrets", async () => {
    const { baseUrl } = await startTestApp({
      handlers: {
        "ticket.created": async () => {
          throw new DefinitiveError("not_found", "missing record super-secret-test-token-value");
        },
      },
    });

    const res = await postJson(baseUrl, "/deliver", {
      request_id: "req-definitive-1",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:00:00Z",
      payload: { ticket_id: "T-404", order_id: "O-404" },
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.status, "rejected");
    assert.match(res.body.summary, /not_found/);
    assert.equal(res.body.summary.includes("super-secret-test-token-value"), false);
  });

  it("persists deferred responses cleanly on exact request_id replay", async () => {
    let calls = 0;
    const { baseUrl } = await startTestApp({
      handlers: {
        "ticket.created": async () => {
          calls += 1;
          return { status: "deferred", summary: "Awaiting approval (FR-7, BR-7)." };
        },
      },
    });

    const r1 = await postJson(baseUrl, "/deliver", {
      request_id: "req-defer-1",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:00:00Z",
      payload: { ticket_id: "T-50", order_id: "O-50" },
    });
    const r2 = await postJson(baseUrl, "/deliver", {
      request_id: "req-defer-1",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:00:05Z",
      payload: { ticket_id: "T-50", order_id: "O-50" },
    });

    assert.equal(r1.body.status, "deferred");
    assert.deepEqual(r2.body, r1.body);
    assert.equal(calls, 1);
  });
});
