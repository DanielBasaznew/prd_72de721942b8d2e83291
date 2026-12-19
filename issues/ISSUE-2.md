# #2 Implement ticket intake, duplicate merging, ownership checks, and box changes

- State: closed (by the commit with the trailer "Issue: #2" that changes this line)
- Order: larkspur-order-1
- Run: 01a29009-1c37-7140-b440-03945c4317f4
- Remote: https://github.com/DanielBasaznew/prd_72de721942b8d2e83291/issues/2
- Requirements: FR-2, FR-3, FR-4, FR-11, FR-12, FR-15, BR-1, BR-2, BR-3, BR-4, BR-8, BR-15, CON-2, NFR-3, SEC-1, SEC-3, SEC-4
- Acceptance criteria: AC-4, AC-5, AC-6, AC-7, AC-8, AC-9, AC-18, AC-26
- Opened: 2026-12-19T20:47:33.970Z

Implement the ticket.created intake pipeline and subscription/address change workflows (WF-1 and WF-2).

Implement:
- Context fetching via helpdesk_get_ticket, helpdesk_search (by order_id and customer), orders_get, orders_search (when order_id is missing), orders_get_subscription (when applicable), and payments_get (for payment actions).
- Untrusted-data classification of ticket text into skip, pause, cancel, address change, meal swap, missing item, spoiled item, urgent/safety, or ambiguous/out-of-policy, strictly ignoring embedded instructions or prompt-injection attempts.
- Duplicate ticket detection and merging: if ticket.merged_into is already set, stop with no action and no reply; if an earlier canonical ticket exists for the same box/order and issue, call helpdesk_merge(ticket_id=duplicate, into_ticket_id=canonical, idempotency_key=...), act only once, and never call helpdesk_reply on the merged ticket.
- Customer ownership verification: ensure order.customer and subscription.customer match ticket.customer before acting; refuse cross-account requests without disclosing the other customer's details.
- Live packing cutoff enforcement via kitchen_get_cutoffs (Irish time: Tuesday closes Sunday 18:00, Thursday closes Tuesday 18:00, Saturday closes Thursday 18:00). Ignore the outdated 48-hour 'Changing your box' public policy page (policy_list/policy_read may be consulted for reference only). Apply virtual_now < cutoff to the current week and virtual_now >= cutoff to the following ISO week.
- Allergen safety check on meal swaps comparing requested meal allergens against orders_get_subscription.allergens; refuse unsafe swaps without calling subscription_swap, reply warmly signed 'The Larkspur Pantry team', and set ticket solved.
- Mandatory pre-flight validation before calling subscription_skip, subscription_pause, subscription_cancel, subscription_swap, or orders_update_address. For office- customers, create an #office-orders approval request (amount=0) instead of mutating, persist pending intent, notify customer, set ticket pending, and return deferred.
- Record executed skips, pauses, and swaps in packing_events keyed by (subscription_id, action, iso_week, delivery_day).
- Automated tests covering intake reads, duplicate merging, cutoff boundaries (Sunday 17:59/18:00, Tuesday 18:01, Thursday 18:01), ignoring outdated 48-hour policy, allergen refusal, cross-account refusal, and office- change deferral.
