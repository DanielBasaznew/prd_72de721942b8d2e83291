# #3 Implement refunds, store credits, approval gates, and approval decisions

- State: closed (by the commit with the trailer "Issue: #3" that changes this line)
- Order: larkspur-order-1
- Run: 01a29009-1c37-7140-b440-03945c4317f4
- Remote: https://github.com/DanielBasaznew/prd_72de721942b8d2e83291/issues/3
- Requirements: FR-5, FR-6, FR-7, FR-13, FR-15, BR-5, BR-6, BR-7, BR-8, BR-9, BR-10, BR-11, BR-12, BR-15, BR-16, CON-2, CON-4, SEC-4
- Acceptance criteria: AC-10, AC-11, AC-12, AC-13, AC-14, AC-15, AC-16, AC-17, AC-18, AC-19, AC-20, AC-21
- Opened: 2026-12-19T20:47:33.970Z

Implement missing-item refunds, spoiled-item store credits, exception guards, approval routing, and asynchronous approval.decided handling (WF-3, WF-4, WF-5).

Implement:
- Missing-item card refunds via payments_refund in integer EUR minor units, enforcing amount <= payments_get.remaining; if exceeding remaining, do not call payments_refund, escalate to #accounts via teamchat_post, inform customer without internal details, and set ticket pending.
- Spoiled-item store credits via payments_issue_credit (never cash) only when clear photo evidence is present; if photo is absent or ambiguous, move no money, reply warmly asking for a photo signed 'The Larkspur Pantry team', and set ticket pending.
- Exception guards: hold orders flagged final_sale=true or gift_card=true for #accounts review/approval before moving money. When a single meal's price cannot be unambiguously determined from order/ticket data (orders_get exposes order total only), never guess an amount; post to #accounts via teamchat_post for pricing review, tell the customer Accounts is reviewing, and set ticket pending.
- Approval routing: customer ids starting with 'office-' require #office-orders approval (Tomás); refunds and store credits >= 30000 minor units (€300.00) require #accounts approval (Aoife); office- refunds/credits >= 30000 conservatively require BOTH approvals before mutating. Non-office refunds/credits <= 29999 without guards execute directly with mandatory pre-flight checks.
- Strict no-premature-mutation guarantee: never invoke payments_refund, payments_issue_credit, orders_update_address, or subscription_* before all required approvals in the persisted intent are approved.
- approval.decided handler: deduplicate by approval_id, optionally reconcile via teamchat_get_approval, persist progress and return deferred if another required approval in a dual-approval intent is still pending, decline with no mutation (warm reply, solved) if any approval is rejected, and once all required approvals are approved re-check payments_get.remaining (for refunds), execute the persisted action once with its deterministic idempotency_key, record packing_events if skip/pause/swap, reply warmly, and set ticket solved.
- Automated tests covering missing-item refund (< 30000 and 29999 boundary), exceeds_remaining escalation, spoiled item without photo vs with photo, €300.00 (30000) #accounts gate, approval approved/rejected flows, office- deferral, dual-approval partial/reject/both-approved flows, final_sale/gift_card guard, and indeterminate meal price escalation.
