import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS request_responses (
  request_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS tickets (
  ticket_id TEXT PRIMARY KEY,
  order_id TEXT,
  customer_id TEXT,
  status TEXT NOT NULL,
  canonical_ticket_id TEXT,
  handled INTEGER NOT NULL DEFAULT 0,
  intent TEXT,
  response_json TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY,
  intent_id TEXT,
  channel TEXT,
  status TEXT NOT NULL,
  decision TEXT,
  decided_by TEXT,
  subject TEXT,
  amount INTEGER,
  response_json TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS pending_intents (
  intent_id TEXT PRIMARY KEY,
  ticket_id TEXT,
  order_id TEXT,
  customer_id TEXT,
  action_type TEXT NOT NULL,
  params_json TEXT NOT NULL,
  idempotency_key TEXT,
  facts_json TEXT,
  required_approvals_json TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS refunds (
  refund_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  ticket_id TEXT,
  item_type TEXT,
  amount INTEGER,
  status TEXT NOT NULL,
  idempotency_key TEXT,
  settlement_json TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS packing_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id TEXT NOT NULL,
  action TEXT NOT NULL,
  iso_week TEXT NOT NULL,
  delivery_day TEXT NOT NULL,
  ticket_id TEXT,
  order_id TEXT,
  created_at TEXT,
  UNIQUE(subscription_id, action, iso_week, delivery_day)
);

CREATE TABLE IF NOT EXISTS packing_reports (
  report_key TEXT PRIMARY KEY,
  job TEXT NOT NULL,
  week TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL,
  response_json TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  idempotency_key TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  facts_json TEXT NOT NULL,
  created_at TEXT
);
`;

function parseJson(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function createStore(stateDir) {
  fs.mkdirSync(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, "larkspur.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA_SQL);
  const refundCols = db.prepare("PRAGMA table_info(refunds)").all();
  if (!refundCols.some((col) => col.name === "item_type")) {
    db.exec("ALTER TABLE refunds ADD COLUMN item_type TEXT;");
  }

  return {
    dbPath,
    close() {
      db.close();
    },

    getRequestResponse(requestId) {
      const row = db
        .prepare("SELECT response_json FROM request_responses WHERE request_id = ?")
        .get(requestId);
      return row ? parseJson(row.response_json) : null;
    },
    saveRequestResponse({ requestId, kind, status, summary, createdAt = null }) {
      const response = { status, summary };
      db.prepare(
        `INSERT OR IGNORE INTO request_responses (request_id, kind, status, summary, response_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(requestId, kind, status, summary, JSON.stringify(response), createdAt);
      return response;
    },

    getTicket(ticketId) {
      const row = db.prepare("SELECT * FROM tickets WHERE ticket_id = ?").get(ticketId);
      if (!row) return null;
      return {
        ...row,
        handled: Boolean(row.handled),
        response: parseJson(row.response_json),
      };
    },
    saveTicket({
      ticketId,
      orderId = null,
      customerId = null,
      status,
      canonicalTicketId = null,
      handled = false,
      intent = null,
      response = null,
      updatedAt = null,
    }) {
      db.prepare(
        `INSERT INTO tickets (ticket_id, order_id, customer_id, status, canonical_ticket_id, handled, intent, response_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ticket_id) DO UPDATE SET
           order_id = COALESCE(excluded.order_id, tickets.order_id),
           customer_id = COALESCE(excluded.customer_id, tickets.customer_id),
           status = excluded.status,
           canonical_ticket_id = COALESCE(excluded.canonical_ticket_id, tickets.canonical_ticket_id),
           handled = excluded.handled,
           intent = COALESCE(excluded.intent, tickets.intent),
           response_json = COALESCE(excluded.response_json, tickets.response_json),
           updated_at = excluded.updated_at`,
      ).run(
        ticketId,
        orderId,
        customerId,
        status,
        canonicalTicketId,
        handled ? 1 : 0,
        intent,
        response ? JSON.stringify(response) : null,
        updatedAt,
      );
    },

    getApproval(approvalId) {
      const row = db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
      return row ? { ...row, response: parseJson(row.response_json) } : null;
    },
    getApprovalsForIntent(intentId) {
      return db
        .prepare("SELECT * FROM approvals WHERE intent_id = ? ORDER BY approval_id")
        .all(intentId)
        .map((row) => ({ ...row, response: parseJson(row.response_json) }));
    },
    saveApproval({
      approvalId,
      intentId = null,
      channel = null,
      status,
      decision = null,
      decidedBy = null,
      subject = null,
      amount = null,
      response = null,
      updatedAt = null,
    }) {
      db.prepare(
        `INSERT INTO approvals (approval_id, intent_id, channel, status, decision, decided_by, subject, amount, response_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(approval_id) DO UPDATE SET
           intent_id = COALESCE(excluded.intent_id, approvals.intent_id),
           channel = COALESCE(excluded.channel, approvals.channel),
           status = excluded.status,
           decision = COALESCE(excluded.decision, approvals.decision),
           decided_by = COALESCE(excluded.decided_by, approvals.decided_by),
           subject = COALESCE(excluded.subject, approvals.subject),
           amount = COALESCE(excluded.amount, approvals.amount),
           response_json = COALESCE(excluded.response_json, approvals.response_json),
           updated_at = excluded.updated_at`,
      ).run(
        approvalId,
        intentId,
        channel,
        status,
        decision,
        decidedBy,
        subject,
        amount,
        response ? JSON.stringify(response) : null,
        updatedAt,
      );
    },

    getPendingIntent(intentId) {
      const row = db.prepare("SELECT * FROM pending_intents WHERE intent_id = ?").get(intentId);
      if (!row) return null;
      return {
        ...row,
        params: parseJson(row.params_json, {}),
        facts: parseJson(row.facts_json),
        required_approvals: parseJson(row.required_approvals_json, []),
      };
    },
    savePendingIntent({
      intentId,
      ticketId = null,
      orderId = null,
      customerId = null,
      actionType,
      params = {},
      idempotencyKey = null,
      facts = null,
      requiredApprovals = [],
      status,
      updatedAt = null,
    }) {
      db.prepare(
        `INSERT INTO pending_intents (intent_id, ticket_id, order_id, customer_id, action_type, params_json, idempotency_key, facts_json, required_approvals_json, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(intent_id) DO UPDATE SET
           action_type = excluded.action_type,
           status = excluded.status,
           required_approvals_json = excluded.required_approvals_json,
           updated_at = excluded.updated_at`,
      ).run(
        intentId,
        ticketId,
        orderId,
        customerId,
        actionType,
        JSON.stringify(params),
        idempotencyKey,
        facts ? JSON.stringify(facts) : null,
        JSON.stringify(requiredApprovals),
        status,
        updatedAt,
      );
    },

    getRefund(refundId) {
      const row = db.prepare("SELECT * FROM refunds WHERE refund_id = ?").get(refundId);
      return row ? { ...row, settlement: parseJson(row.settlement_json) } : null;
    },
    recordRefund({
      refundId,
      orderId,
      ticketId = null,
      itemType = null,
      amount = null,
      status = "pending",
      idempotencyKey = null,
      updatedAt = null,
    }) {
      db.prepare(
        `INSERT INTO refunds (refund_id, order_id, ticket_id, item_type, amount, status, idempotency_key, settlement_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(refund_id) DO NOTHING`,
      ).run(refundId, orderId, ticketId, itemType, amount, status, idempotencyKey, updatedAt);
    },
    settleRefund({ refundId, orderId, amount = null, settlement = null, updatedAt = null }) {
      db.prepare(
        `INSERT INTO refunds (refund_id, order_id, ticket_id, amount, status, idempotency_key, settlement_json, updated_at)
         VALUES (?, ?, NULL, ?, 'settled', NULL, ?, ?)
         ON CONFLICT(refund_id) DO UPDATE SET
           order_id = COALESCE(refunds.order_id, excluded.order_id),
           amount = COALESCE(refunds.amount, excluded.amount),
           status = 'settled',
           settlement_json = COALESCE(refunds.settlement_json, excluded.settlement_json),
           updated_at = excluded.updated_at`,
      ).run(refundId, orderId, amount, settlement ? JSON.stringify(settlement) : null, updatedAt);
    },

    recordPackingEvent({ subscriptionId, action, isoWeek, deliveryDay, ticketId = null, orderId = null, createdAt = null }) {
      db.prepare(
        `INSERT OR IGNORE INTO packing_events (subscription_id, action, iso_week, delivery_day, ticket_id, order_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(subscriptionId, action, isoWeek, deliveryDay, ticketId, orderId, createdAt);
    },
    getPackingEventsForWeek(isoWeek) {
      return db
        .prepare("SELECT * FROM packing_events WHERE iso_week = ? ORDER BY delivery_day, action, id")
        .all(isoWeek);
    },

    getPackingReport(job, week) {
      const key = `${job}:${week}`;
      const row = db.prepare("SELECT * FROM packing_reports WHERE report_key = ?").get(key);
      return row ? { ...row, response: parseJson(row.response_json) } : null;
    },
    savePackingReport({ job, week, summary, status, response = null, createdAt = null }) {
      const key = `${job}:${week}`;
      db.prepare(
        `INSERT OR IGNORE INTO packing_reports (report_key, job, week, summary, status, response_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(key, job, week, summary, status, response ? JSON.stringify(response) : null, createdAt);
    },

    getIdempotencyKey(key) {
      const row = db.prepare("SELECT * FROM idempotency_keys WHERE idempotency_key = ?").get(key);
      return row ? { ...row, facts: parseJson(row.facts_json, []) } : null;
    },
    recordIdempotencyKey({ idempotencyKey, tool, facts, createdAt = null }) {
      db.prepare(
        `INSERT OR IGNORE INTO idempotency_keys (idempotency_key, tool, facts_json, created_at)
         VALUES (?, ?, ?, ?)`,
      ).run(idempotencyKey, tool, JSON.stringify(facts), createdAt);
    },

    countRows() {
      const tables = [
        "request_responses",
        "tickets",
        "approvals",
        "pending_intents",
        "refunds",
        "packing_events",
        "packing_reports",
        "idempotency_keys",
      ];
      const counts = {};
      for (const table of tables) {
        const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get();
        counts[table] = Number(row?.count ?? 0);
      }
      return counts;
    },
  };
}
