import { parseMinorUnits } from "../normalize.js";

export async function handleRefundSettled({ store, envelope }) {
  const payload = envelope?.payload ?? {};
  const refundId = typeof payload.refund_id === "string" ? payload.refund_id.trim() : "";
  const orderId = typeof payload.order_id === "string" ? payload.order_id.trim() : "";

  if (!refundId || !orderId) {
    return {
      status: "rejected",
      summary: "Invalid refund.settled payload: refund_id and order_id are required (FR-8, WF-6).",
    };
  }

  const incomingStatus =
    payload.status === undefined || payload.status === null
      ? "settled"
      : String(payload.status).trim().toLowerCase();

  if (incomingStatus !== "settled") {
    return {
      status: "rejected",
      summary: `Refund ${refundId} ignored because settlement status was '${incomingStatus}' rather than 'settled' (FR-8, WF-6).`,
    };
  }

  const existing = store.getRefund(refundId);
  if (existing && existing.status === "settled") {
    return {
      status: "handled",
      summary: `Refund ${refundId} for order ${orderId} was already recorded as settled; skipped duplicate processing (FR-8, NFR-1, WF-6).`,
    };
  }

  const amount = parseMinorUnits(payload.amount);
  store.settleRefund({
    refundId,
    orderId,
    amount,
    settlement: {
      refund_id: refundId,
      order_id: orderId,
      amount: amount ?? existing?.amount ?? null,
      status: "settled",
      settled_at: envelope.virtual_now,
    },
    updatedAt: envelope.virtual_now,
  });

  return {
    status: "handled",
    summary: `Recorded refund ${refundId} for order ${orderId} as settled; no refund re-issued and no duplicate customer message sent (FR-8, CON-4, WF-6).`,
  };
}
