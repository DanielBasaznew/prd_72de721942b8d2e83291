import { handleApprovalDecided } from "./approvalDecided.js";
import { handleRefundSettled } from "./refundSettled.js";
import { handleTicketCreated } from "./ticketCreated.js";

function checkBusinessDuplicate({ kind, payload, store }) {
  if (!payload || typeof payload !== "object") return null;

  if (kind === "ticket.created" && typeof payload.ticket_id === "string" && payload.ticket_id.trim()) {
    const existing = store.getTicket(payload.ticket_id.trim());
    if (existing && existing.handled && existing.response) {
      return existing.response;
    }
  }

  if (kind === "approval.decided" && typeof payload.approval_id === "string" && payload.approval_id.trim()) {
    const existing = store.getApproval(payload.approval_id.trim());
    if (existing && (existing.status === "approved" || existing.status === "rejected") && existing.response) {
      return existing.response;
    }
  }

  if (kind === "schedule.packing_report") {
    const job = typeof payload.job === "string" && payload.job.trim() ? payload.job.trim() : "packing_report";
    const week = typeof payload.week === "string" ? payload.week.trim() : "";
    if (week) {
      const existing = store.getPackingReport(job, week);
      if (existing && existing.status === "filed" && existing.response) {
        return existing.response;
      }
    }
  }

  return null;
}

function unimplementedHandler({ envelope }) {
  return {
    status: "rejected",
    summary: `Delivery kind '${envelope.kind}' handler is not yet implemented (FR-1).`,
  };
}

export function createHandlers(overrides = {}) {
  return {
    "ticket.created": handleTicketCreated,
    "approval.decided": handleApprovalDecided,
    "refund.settled": handleRefundSettled,
    "schedule.packing_report": unimplementedHandler,
    ...overrides,
  };
}

export async function dispatchDelivery({ envelope, store, world, config, handlers }) {
  const duplicate = checkBusinessDuplicate({
    kind: envelope.kind,
    payload: envelope.payload,
    store,
  });
  if (duplicate) {
    return duplicate;
  }

  const handler = handlers[envelope.kind];
  if (!handler) {
    return {
      status: "rejected",
      summary: `Unknown delivery kind '${envelope.kind}' rejected (FR-1, CON-1, SEC-5).`,
    };
  }

  return handler({ envelope, store, world, config });
}
