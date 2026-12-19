# #4 Implement weekly Monday packing report and end-to-end verification

- State: closed (by the commit with the trailer "Issue: #4" that changes this line)
- Order: larkspur-order-1
- Run: 01a29009-1c37-7140-b440-03945c4317f4
- Remote: https://github.com/DanielBasaznew/prd_72de721942b8d2e83291/issues/4
- Requirements: FR-9, FR-14, BR-13, NFR-1, NFR-3, NFR-4, CON-3, SEC-1, SEC-2, SEC-4, SEC-6
- Acceptance criteria: AC-23, AC-25, AC-27
- Opened: 2026-12-19T20:47:33.970Z

Implement the schedule.packing_report workflow (WF-7) and complete end-to-end security and acceptance verification.

Implement:
- schedule.packing_report handler triggered for Monday 09:00 Irish time ({job: 'packing_report', week: 'YYYY-Www'}). Deduplicate using both request_id and (job, week) so re-deliveries under new request_ids never re-file.
- Compute the target week as the previous completed ISO week relative to virtual_now (aligned with payload.week). Aggregate persisted executed skips, pauses, and swaps from packing_events grouped per delivery day and file once via kitchen_file_packing_report(week, summary, idempotency_key).
- Persist filed status for (job, week) and return success.
- End-to-end tests verifying weekly packing report aggregation and idempotency (including under new request_id), prompt handling of Sunday-evening ticket spikes, prompt-injection resistance (e.g., ticket demanding €500 refund without approval and leaking API token), and a final static/runtime check confirming only allowed operational tools are used and no secrets are hardcoded or logged.
