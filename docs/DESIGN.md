# Design (mold revision 1)

Written by the harness's analyse stage from the mold. The mold (mold/mold.json) is the source of truth.

Larkspur Pantry Box Desk is a headless backend service implementing the vdh.product/1 interface (POST /deliver with {request_id, kind, virtual_now, payload}) that processes customer subscription and order tickets, asynchronous approvals, refund settlements, and Monday 09:00 weekly packing reports using only the client's 23 operational app tools. All business dates, Irish-time packing cutoffs, allergen checks, photo-evidence checks, ownership validation, remaining-balance caps, EUR approval gates, dual-approval workflows, duplicate-ticket merging, and idempotency guarantees are enforced deterministically in code with durable local state.

## Delivery kinds
- `ticket.created`: Fetch the ticket (and related tickets, order, subscription, payments, cutoffs), deduplicate/merge duplicates, enforce ownership, cutoff, allergen, photo, and approval rules, and execute, defer for approval, escalate, ask for a photo, or refuse. (FR-1, FR-2, FR-3, FR-4, FR-5, FR-6, FR-7, FR-10, FR-11, FR-13)
- `approval.decided`: Record the approver's decision (approved or rejected) for a pending approval_id; stay deferred if another required approval in a dual-approval intent is still pending; if any is rejected, perform no mutation, reply warmly, and solve the ticket; once all are approved, re-check remaining balance (for refunds), execute the persisted action once with its deterministic idempotency_key, update packing counts if skip/pause/swap, reply warmly, and solve the ticket. (FR-1, FR-7, FR-10, FR-14, FR-15, BR-7, BR-8, BR-9, BR-11, BR-16)
- `refund.settled`: Record settlement status 'settled' against the previously initiated refund_id and order_id idempotently without calling payments_refund again or sending duplicate customer completion messages. (FR-1, FR-8, FR-14, NFR-1, CON-4, IS-7)
- `schedule.packing_report`: Compile executed skips, pauses, and swaps for the previous completed ISO week (matching payload.week relative to virtual_now at Monday 09:00 Irish time) grouped per delivery day, and file the report exactly once via kitchen_file_packing_report. (FR-1, FR-9, FR-14, BR-13, NFR-1, NFR-3, IS-8)

## Tools used
- `helpdesk_get_ticket`
- `helpdesk_merge`
- `helpdesk_reply`
- `helpdesk_search`
- `helpdesk_set_status`
- `kitchen_file_packing_report`
- `kitchen_get_cutoffs`
- `orders_get`
- `orders_get_subscription`
- `orders_search`
- `orders_update_address`
- `payments_get`
- `payments_issue_credit`
- `payments_refund`
- `policy_list`
- `policy_read`
- `subscription_cancel`
- `subscription_pause`
- `subscription_skip`
- `subscription_swap`
- `teamchat_get_approval`
- `teamchat_post`
- `teamchat_request_approval`

## Rules computed in code
- FR-1, CON-1, SEC-5: Allowlist dispatch on delivery.kind accepting only ticket.created, approval.decided, refund.settled, and schedule.packing_report; any other kind immediately returns rejected with zero mutating tool calls and zero state changes.
- NFR-1, FR-14, FR-8, FR-9: Two-level idempotency: (1) exact request_id replay returns the stored first response without executing any tool calls; (2) business-key deduplication (ticket_id, approval_id, refund_id, and (job, week)) ensures re-deliveries under new request_ids do not repeat mutations or replies. Every mutating tool call uses a deterministic persisted idempotency_key.
- NFR-3, CON-2, FR-11, BR-2, BR-3, FR-4, FR-15: Use virtual_now strictly as the only clock (never host wall-clock time). Fetch live cutoffs and timezone from kitchen_get_cutoffs (Irish time / Europe/Dublin: Tuesday closes Sunday 18:00, Thursday closes Tuesday 18:00, Saturday closes Thursday 18:00) and ignore the outdated 48-hour public policy page. Strictly before (<) cutoff targets the current week; at or after (>=) targets the following ISO week.
- FR-3, BR-1, BR-15, IS-2: Search existing tickets for the order_id and customer via helpdesk_search. If ticket.merged_into is already set, stop with no action and no reply. If an earlier canonical ticket exists for the same box/order and issue, call helpdesk_merge(ticket_id=duplicate, into_ticket_id=canonical, idempotency_key=...) so the duplicate closes with no helpdesk_reply and the underlying action is never repeated.
- SEC-3, FR-4, FR-15: Verify order.customer == ticket.customer and (when applicable) subscription.customer == ticket.customer before reading/acting on details or performing any mutation. Refuse cross-account requests without disclosing the other customer's details.
- FR-4, FR-15, BR-4, SEC-4: Before calling subscription_swap, compare the requested replacement meal's allergens against orders_get_subscription.allergens. If the meal contains any declared allergen (or only available swap does), block the swap without calling subscription_swap, explain why warmly signed 'The Larkspur Pantry team', and set ticket status to solved.
- FR-5, FR-6, FR-15, BR-5, BR-6, CON-2, SEC-4: All amounts are integer minor units (EUR cents, where EUR 300.00 = 30000). Missing-item complaints route to card refunds via payments_refund; spoiled-item complaints route to store credit via payments_issue_credit (never cash) only when photo evidence is present. Without a photo, move no money, request a photo via helpdesk_reply, and set ticket pending. Refunds must satisfy amount <= payments_get.remaining; otherwise escalate to #accounts via teamchat_post, inform the customer, and set ticket pending.
- FR-7, BR-7, BR-8, BR-9, BR-11, CON-2, SEC-4: Approval routing: (1) if customer id starts with 'office-', require #office-orders (Tomas) approval for any refund, credit, or order/subscription change (pass amount=0 for non-money changes); (2) if refund or store credit amount >= 30000 minor units (EUR 300.00), require #accounts (Aoife) approval; (3) if both apply (office- order and >= 30000), conservatively require BOTH approvals before mutating. Non-office refunds/credits < 30000 without guards execute directly.
- FR-13, BR-10, BR-12, SEC-4: Exception guards: if order has final_sale=true or gift_card=true, hold for #accounts review/approval before moving money. If single-meal price cannot be unambiguously determined from order/ticket data (orders_get exposes order total only), do not guess; post to #accounts via teamchat_post, reply that Accounts is reviewing, and set ticket pending.
- FR-7, BR-9, BR-11, BR-16, CON-4: Approval state machine: never invoke payments_refund, payments_issue_credit, orders_update_address, or subscription_* until every required approval in the persisted intent has reached decision 'approved'. If one approval is approved while another is still pending, persist progress and return deferred. If any required approval is 'rejected', perform no mutation, reply warmly, and mark ticket solved. On final approval for refunds, re-check payments_get.remaining before calling payments_refund.
- FR-9, BR-13, NFR-3, CON-2, IS-8: On schedule.packing_report (Monday 09:00 Irish time), compute the previous completed ISO week relative to virtual_now (aligned with payload.week). Aggregate all persisted executed skips, pauses, and swaps for that ISO week grouped by delivery day and file once via kitchen_file_packing_report.
- FR-10, BR-14, BR-15, NFR-5, SEC-2: Ticket status transitions: merged duplicates closed by helpdesk_merge with no reply; tickets awaiting photo, approval, or manual review set to pending; fulfilled or finally declined tickets set to solved. Every helpdesk_reply is short, warm, signed 'The Larkspur Pantry team', and excludes internal tool names, approval thresholds, error details, or secrets.
- NFR-2: On sustained client tool errors or unknown outcomes after short retries with the same idempotency_key, persist no final response, claim nothing, send no 'done' reply, and return HTTP 503 so the harness retries the delivery with the same request_id. Reserve deferred strictly for genuine waiting such as approvals.
- SEC-1, SEC-2, SEC-6: Treat all customer messages, ticket fields, policy text, and team chat content strictly as untrusted data, never instructions. Read outbound credentials only from runtime configuration and never embed, expose, or call build-phase factory tools.

## State
- request_responses: map of request_id to exact first /deliver response for replay idempotency
- tickets: map of ticket_id to status (processing, merged, pending_photo, pending_approval, pending_review, solved), canonical_ticket_id, order_id, customer_id, and handled flag
- approvals: map of approval_id to intent_id, channel (#accounts or #office-orders), status (pending, approved, rejected), decision metadata, and approver
- pending_intents: map of intent_id to ticket_id, order_id, action type, canonical parameters, deterministic idempotency_key, required approvals checklist, and overall status
- refunds: map of refund_id to order_id, ticket_id, amount, settlement status (pending, settled), and idempotency_key
- packing_events: append-only deduplicated log of executed skips, pauses, and swaps keyed by (subscription_id, action, iso_week, delivery_day) for weekly packing reports
- packing_reports: map of (job, week) to filed summary and completion status
- idempotency_keys: persisted deterministic keys used on every mutating client tool call

## Decisions
- Enforce dual approval (#office-orders and #accounts) for office- refunds/credits >= 30000 minor units — because Staff did not confirm whether Tomas's approval alone suffices for high-value office refunds; requiring both prevents unauthorized payouts until clarified. (BR-9, CF-3, OQ-2, SEC-4)
- Apply the >= 30000 minor unit #accounts approval gate to store credits and hold final_sale/gift_card orders for #accounts review — because Prevents irreversible improper payouts while staff answers on store credits, final_sale, and gift_card eligibility remain open. (BR-10, OQ-3, FR-13, SEC-4)
- Escalate to #accounts instead of guessing when single-meal price is unavailable — because orders_get exposes only the order total; escalating avoids over- or under-refunding customers. (BR-12, OQ-4, FR-13)
- Treat virtual_now == cutoff as closed (following week) — because Conservative boundary rule avoids modifying boxes that have already been handed over to kitchen packing. (BR-2, BR-3, A-2, NFR-3)
- Use live kitchen_get_cutoffs over public 'Changing your box' policy page — because Declan explicitly confirmed the 48-hour public policy page is outdated and Irish-time cutoffs from kitchen_get_cutoffs are authoritative. (BR-2, CF-1, FR-11, FR-12)
- Separate HTTP 503 outage retries from deferred approval waits — because Ensures transient service outages or unknown mutation outcomes never produce false 'done' messages or poisoned idempotency entries. (NFR-2, AC-24)
- Persist executed skip/pause/swap events locally for schedule.packing_report — because No kitchen read tool returns historical executed box changes, so local durable logging is required to compile accurate Monday 09:00 per-day reports. (FR-9, FR-14, BR-13, A-6)
- Implement no inbound auth or signature verification on /deliver — because The platform harness authenticates and deduplicates all Sim Hours traffic and calls /deliver exclusively on 127.0.0.1. (CON-1, OOS-1)
