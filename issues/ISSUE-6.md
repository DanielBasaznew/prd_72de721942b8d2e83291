# #6 Lower missing-item approval to >€20 and switch spoiled items to card refunds

- State: closed (by the commit with the trailer "Issue: #6" that changes this line)
- Order: larkspur-change-1
- Run: 01a29009-1c37-7140-b440-03945c4317f4
- Remote: https://github.com/DanielBasaznew/prd_72de721942b8d2e83291/issues/6
- Requirements: FR-5, FR-6, FR-7, FR-8, FR-10, FR-13, FR-14, FR-15, BR-5, BR-6, BR-7, BR-8, BR-9, BR-10, BR-11, BR-12, BR-13, BR-15, BR-16, BR-17, BR-18, BR-19, BR-20, NFR-1, NFR-5, C-2, C-4, SEC-1, SEC-2, SEC-4
- Acceptance criteria: AC-10, AC-11, AC-12, AC-13, AC-14, AC-15, AC-16, AC-17, AC-18, AC-19, AC-20, AC-21, AC-22, AC-23, AC-26
- Opened: 2026-12-19T21:31:31.948Z

Update refund routing, approval thresholds, in-flight gate checks, and settlement tracking to enforce the two financial policy changes effective immediately without altering existing safeguards.

Changes:
- Missing-item approval threshold: require Aoife's approval in `#accounts` via `teamchat_request_approval` for missing-item card refunds strictly over 2000 minor units (€20.00). Leave `<= 2000` (€20.00 exact) auto-approved for non-office, non-`final_sale`, non-`gift_card` orders with a known meal price within `payments_get.remaining`.
- Non-missing threshold retained: keep the `>= 30000` minor units (€300.00) `#accounts` approval threshold for non-missing refunds/credits (including photo-verified spoiled-item card refunds).
- Dual approval for `office-` orders: require approval from BOTH Tomás (`#office-orders`) AND Aoife (`#accounts`) for `office-` missing-item refunds `> 2000` minor units or any other `office-` refund/credit `>= 30000` minor units. Remain `pending`/`deferred` with no mutation while waiting; if either rejects, move no money, reply warmly, and mark `solved`; execute `payments_refund` once only after all required approvals are `approved`.
- In-flight / `approval.decided` re-check: apply the `> 2000` missing-item rule to any pending/un-executed ticket (e.g., an already-open €50.00 missing-item claim) before calling `payments_refund`, and re-check `payments_get.remaining` on final approval without reversing already-settled actions.
- Spoiled items to card refund: for photo-verified spoiled items, call `payments_refund` (never `payments_issue_credit`), even if the customer asks for store credit, and warmly explain the updated policy signed 'The Larkspur Pantry team'. Continue requiring a photo before moving any money (no photo -> request photo, no money moved, status `pending`).
- Existing guards preserved: enforce `payments_get.remaining` caps (escalate via `teamchat_post` and set `pending` if exceeded), hold `final_sale=true` and `gift_card=true` orders for `#accounts` review/approval, escalate indeterminate meal prices to `#accounts` instead of guessing, and resist prompt-injection attempts asking to bypass approvals or issue store credit for spoiled items.
- Settlement tracking: persist spoiled-item card `refund_id` entries alongside missing-item refunds so `refund.settled` idempotently marks status `'settled'` with no re-issued refund and no duplicate customer completion message.
- Add/update tests covering €20.00 vs €20.01/€50.00 missing-item boundaries, in-flight €50.00 pending ticket, spoiled-item no-photo vs photo (including customer asking for credit), €300.00 spoiled-item threshold, `office-` single and dual approval flows (approve/reject/partial), remaining-balance overflow, `final_sale`/`gift_card`, indeterminate meal price, `refund.settled` idempotency for both missing and spoiled refunds, and prompt-injection resistance.
