# #1 Set up /deliver server, world client, durable state, and idempotency

- State: closed (by the commit with the trailer "Issue: #1" that changes this line)
- Order: larkspur-order-1
- Run: 01a29009-1c37-7140-b440-03945c4317f4
- Remote: https://github.com/DanielBasaznew/prd_72de721942b8d2e83291/issues/1
- Requirements: FR-1, FR-8, FR-10, FR-14, NFR-1, NFR-2, NFR-3, NFR-5, BR-14, BR-15, CON-1, CON-2, CON-3, CON-4, SEC-2, SEC-5, SEC-6
- Acceptance criteria: AC-1, AC-2, AC-3, AC-22, AC-24, AC-27
- Opened: 2026-12-19T20:47:33.970Z

Build the core HTTP service on 127.0.0.1 exposing POST /deliver with envelope {request_id, kind, virtual_now, payload} (no inbound authentication, tokens, or signature checks). Dispatch only allowlisted kinds (ticket.created, approval.decided, refund.settled, schedule.packing_report) and return rejected with no state changes or mutating tool calls for any unknown kind.

Implement:
- Operational tool client wrapper supporting only the 23 allowed client tools (helpdesk_*, orders_*, subscription_*, payments_*, teamchat_*, policy_*, kitchen_*), reading outbound credentials strictly from runtime environment/config with zero hardcoded secrets and zero build-phase factory tools (ask_person, view, practice_reset, mark_build_complete, report_change_live, submit_order).
- Outage and retry handling: retry transient mutating failures briefly using the same deterministic idempotency_key; on sustained errors or unknown mutation outcomes, persist no final response, claim nothing, send no 'done' reply, and return HTTP 503 so the harness retries with the same request_id. Reserve deferred strictly for genuine waits (such as approvals).
- Durable local state store persisting request_responses, tickets, approvals, pending_intents, refunds, packing_events, packing_reports, and deterministic idempotency_keys.
- Two-level idempotency: exact request_id replay returns the exact first response without re-running tools; business-event keys (ticket_id, approval_id, refund_id, job+week) prevent duplicate actions under new request_ids.
- Clock utility using virtual_now exclusively (never host wall-clock time) with Irish time (Europe/Dublin) conversion and ISO week helpers.
- Customer reply helper producing short, warm messages signed 'The Larkspur Pantry team' without internal tool names, approval thresholds, technical error details, or secrets, plus helpdesk_set_status helper following status rules (pending for waiting, solved for fulfilled/declined, no reply on merged).
- refund.settled delivery handler recording settlement status 'settled' against refund_id and order_id idempotently without re-issuing payments_refund or sending duplicate customer completion messages.
- Automated tests covering unknown-kind rejection, exact request_id replay, duplicate event suppression, refund.settled idempotency, 503 outage handling, and tool/secret audit.
