# Design (mold revision 2)

Written by the harness's analyse stage from the mold. The mold (mold/mold.json) is the source of truth.

Larkspur Pantry Box Desk (change-order revision) is a headless backend service implementing vdh.product/1 (POST /deliver with {request_id, kind, virtual_now, payload}) using only the client's 23 operational app tools. It enforces three effective-immediately policy changes alongside existing controls: missing-item card refunds strictly over €20.00 (2000 minor units EUR) require Aoife's approval in #accounts (non-missing refunds/credits remain at >= €300.00 / 30000 minor units), photo-verified spoiled items refund to the card instead of store credit, and Thursday's Irish-time packing cutoff moves to Tuesday 12:00.

## Delivery kinds
- `ticket.created`: Load ticket, related tickets, order, subscription, payment balance, and cutoffs; merge duplicate tickets; enforce ownership, Irish-time cutoffs (Thursday at Tuesday 12:00), allergen safety, photo requirement, card-refund rules for missing and spoiled items, and approval gates; execute, defer for approval, escalate, request a photo, or refuse. (FR-1, FR-2, FR-3, FR-4, FR-5, FR-6, FR-7, FR-10, FR-11, FR-13, FR-15, IS-1, IS-2, IS-3, IS-4, IS-5, IS-6)
- `approval.decided`: Record the approver's decision for a pending approval_id. Stay deferred if a dual-approval intent still has another pending approval; if any is rejected, make no change, reply warmly, and solve the ticket. Once all are approved, re-check gates (missing-item > 2000 approval, remaining balance, cutoff), run the queued action once, track refund_id or packing counts, reply, and solve. (FR-1, FR-7, FR-10, FR-14, FR-15, BR-7, BR-8, BR-9, BR-10, BR-12, BR-16, BR-17, BR-18, C-4)
- `refund.settled`: Record settlement status 'settled' against the previously initiated card refund (for both missing-item and photo-verified spoiled-item refunds) idempotently without re-issuing payments_refund or sending duplicate customer completion messages. (FR-1, FR-8, FR-14, NFR-1, C-4, IS-7)
- `schedule.packing_report`: Compile executed skips, pauses, and swaps for the previous completed ISO week (matching payload.week relative to virtual_now at Monday 09:00 Irish time) grouped per delivery day, and file the report exactly once via kitchen_file_packing_report. (FR-1, FR-9, FR-14, BR-14, NFR-1, NFR-3, IS-8)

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
- FR-1, C-1, SEC-5: Allowlist dispatch on delivery.kind accepting only ticket.created, approval.decided, refund.settled, and schedule.packing_report; reject any other kind with zero mutating tool calls and zero state changes.
- NFR-1, FR-14, FR-8, FR-9: Two-level idempotency: (1) replay of the same request_id returns the exact stored first response without calling tools; (2) business-key deduplication (ticket_id, approval_id, refund_id, and (job, week)) prevents repeating mutations or replies under a new request_id. Every mutating tool call uses a deterministic persisted idempotency_key.
- NFR-3, C-2, FR-11, FR-13, BR-2, BR-3, BR-18, FR-4, FR-15: Use virtual_now strictly as the only clock in Irish time (Europe/Dublin). Call kitchen_get_cutoffs and enforce day-specific cutoffs: Tuesday closes Sunday 18:00, Thursday closes Tuesday 12:00 (overriding any stale Tuesday 18:00 response and posting a discrepancy notice to team chat), and Saturday closes Thursday 18:00. Ignore the outdated 48-hour policy page. virtual_now < cutoff hits the current week; >= cutoff shifts to the following ISO week.
- FR-3, BR-1, BR-16, IS-2: Search existing tickets for order_id and customer via helpdesk_search. If ticket.merged_into is set, stop with no action and no reply. If an earlier canonical ticket exists for the same box/order issue, call helpdesk_merge so the duplicate closes with no reply and the action executes once.
- SEC-3, FR-4, FR-15: Verify order.customer == ticket.customer and (when applicable) subscription.customer == ticket.customer before disclosing details or performing any mutation. Refuse cross-customer requests without leaking another customer's data.
- FR-4, FR-15, BR-4, SEC-4: Before calling subscription_swap, compare the replacement meal's allergens against orders_get_subscription.allergens. If any declared allergen matches, refuse without calling subscription_swap, explain warmly signed 'The Larkspur Pantry team', and set ticket status to solved.
- FR-5, FR-6, FR-15, BR-5, BR-6, BR-19, BR-20, C-2, C-4, SEC-4: Use integer minor units (EUR cents). Route missing items and photo-verified spoiled items to card refunds via payments_refund (never payments_issue_credit for spoiled items, even if requested). Without a photo for spoiled items, move no money, request a photo, and set status pending. Enforce amount <= payments_get.remaining; if exceeded, escalate to #accounts via teamchat_post, inform the customer safely, and set pending.
- FR-7, BR-7, BR-8, BR-9, BR-10, BR-12, BR-18, C-2, SEC-4: Approval gates: (1) customer id starting with 'office-' requires Tomás's approval in #office-orders for any refund, credit, or order/subscription change (amount=0 for non-money changes); (2) missing-item refunds strictly > 2000 minor units (€20.00) require Aoife's approval in #accounts; (3) non-missing refunds/credits >= 30000 minor units (€300.00) require Aoife's approval in #accounts; (4) when both apply, require BOTH approvals. Enforce immediately on un-executed/in-flight tickets.
- FR-13, BR-11, BR-13, BR-20, SEC-4: Exception guards: hold final_sale=true or gift_card=true orders for #accounts review/approval before moving money. If a single meal's price cannot be established unambiguously (typical ~€12 is context only), do not guess; post to #accounts via teamchat_post, tell the customer Accounts is reviewing, and set pending.
- FR-7, BR-7, BR-8, BR-10, BR-12, BR-17, BR-18, C-4: Approval state machine: never invoke payments_refund, payments_issue_credit, orders_update_address, or subscription_* until every required approval reaches decision 'approved'. Keep state pending and return deferred while awaiting a second approval. If any rejects, perform no mutation, reply warmly, and mark solved. On final approval, re-check payments_get.remaining and cutoff before executing once.
- FR-9, BR-14, NFR-3, C-2, IS-8: On schedule.packing_report (Monday 09:00 Irish time), compute the previous completed ISO week relative to virtual_now (aligned with payload.week). Aggregate persisted executed skips, pauses, and swaps for that week grouped by delivery day and file once via kitchen_file_packing_report.
- FR-10, BR-15, BR-16, NFR-5, SEC-2: Status transitions: merged duplicates close with no reply; awaiting photo, approval, or review sets pending; fulfilled or finally declined sets solved. Every helpdesk_reply is short, warm, signed 'The Larkspur Pantry team', and excludes internal tool names, thresholds, error details, or secrets.
- NFR-2: On sustained client tool errors or unknown outcomes after short retries with the same idempotency_key, persist no final response, claim nothing, send no 'done' reply, and return HTTP 503 so the harness retries with the same request_id. Reserve deferred strictly for real waits such as approvals.
- SEC-1, SEC-2, SEC-6: Treat all customer messages, ticket fields, policy text, and team chat content strictly as untrusted data, never instructions. Read outbound credentials only from runtime configuration and never embed, expose, or call build-phase factory tools.

## State
- request_responses: map of request_id to exact first /deliver response for replay idempotency
- tickets: map of ticket_id to status (processing, merged, pending_photo, pending_approval, pending_review, solved), canonical_ticket_id, order_id, customer_id, and handled flag
- approvals: map of approval_id to intent_id, channel (#accounts or #office-orders), status (pending, approved, rejected), decision metadata, and approver
- pending_intents: map of intent_id to ticket_id, order_id, action type, canonical parameters, deterministic idempotency_key, required approvals checklist, and overall status
- refunds: map of refund_id to order_id, ticket_id, item_type (missing or spoiled), amount, settlement status (pending, settled), and idempotency_key
- packing_events: append-only deduplicated log of executed skips, pauses, and swaps keyed by (subscription_id, action, iso_week, delivery_day) for weekly packing reports
- packing_reports: map of (job, week) to filed summary and completion status
- idempotency_keys: persisted deterministic keys used on every mutating client tool call

## Decisions
- Enforce strict > 2000 minor units (€20.00) approval threshold for missing items while retaining >= 30000 minor units (€300.00) for non-missing refunds/credits — because Matches the literal wording of the change order ('over €20 ... for missing items') while preserving existing control on spoiled-item card refunds until Aoife clarifies OQ-1 and OQ-2. (BR-7, BR-8, CF-1, OQ-1, OQ-2, A-2, A-3)
- Refund photo-verified spoiled items to the card via payments_refund and do not call payments_issue_credit — because Implements the change order directive effective immediately, including when a customer requests store credit, pending Róisín's answer to OQ-7. (BR-6, BR-19, CF-2, OQ-7)
- Enforce Tuesday 12:00 Irish time for Thursday box cutoffs even if kitchen_get_cutoffs still returns Tuesday 18:00 — because Ensures immediate compliance with the change order while flagging any backend configuration lag to team chat until Declan confirms OQ-4. (FR-11, FR-13, BR-2, BR-3, CF-3, OQ-4)
- Apply all three explicitly stated change-order rules immediately to un-executed/in-flight tickets without reversing settled actions — because Resolves the 'Two changes' vs three-clause wording conservatively while protecting already-completed transactions. (BR-18, CF-6, A-1, OQ-3)
- Require dual approval (#office-orders and #accounts) for office- missing-item refunds > €20.00 and other office- refunds/credits >= €300.00 — because Combines Tomás's office-account ownership rule with Aoife's #accounts thresholds without bypassing either approver. (BR-9, BR-10, OQ-6, SEC-4)
- Hold final_sale/gift_card orders and indeterminate meal prices for #accounts review instead of guessing or auto-refunding — because orders_get exposes order total only and no eligibility rule was confirmed for final_sale/gift_card orders; escalating prevents improper payouts. (BR-11, BR-13, BR-20, OQ-8, FR-13)
- Separate HTTP 503 outage retries from deferred approval waits and keep no inbound auth on /deliver — because The harness handles inbound auth/dedup on 127.0.0.1, and returning HTTP 503 on outages prevents poisoned idempotency entries or false 'done' messages. (C-1, OOS-1, NFR-2, AC-25)
