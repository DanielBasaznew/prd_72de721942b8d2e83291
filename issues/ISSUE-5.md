# #5 Enforce Tuesday 12:00 Thursday packing cutoff with stale-config alerting

- State: closed (by the commit with the trailer "Issue: #5" that changes this line)
- Order: larkspur-change-1
- Run: 01a29009-1c37-7140-b440-03945c4317f4
- Remote: https://github.com/DanielBasaznew/prd_72de721942b8d2e83291/issues/5
- Requirements: FR-4, FR-10, FR-11, FR-13, FR-15, BR-2, BR-3, BR-15, BR-16, BR-18, NFR-3, C-2
- Acceptance criteria: AC-6, AC-7, AC-8
- Opened: 2026-12-19T21:31:31.948Z

Update the existing packing-cutoff logic for the change order so Thursday boxes close at Tuesday 12:00 Irish time (Europe/Dublin) effective immediately, overriding stale Tuesday 18:00 values.

Changes:
- Compare `virtual_now` (never wall-clock time) in Irish time against day-specific cutoffs: Tuesday closes Sunday 18:00, Thursday closes Tuesday 12:00 (updated from Tuesday 18:00), and Saturday closes Thursday 18:00, continuing to ignore the outdated 48-hour public policy page.
- Enforce strict boundary semantics: `virtual_now` strictly before cutoff applies to the current week; at or after cutoff (including exactly Tuesday 12:00:00 for Thursday boxes) shifts the change to the following ISO week.
- When `kitchen_get_cutoffs` still returns Tuesday 18:00 (or otherwise disagrees with Tuesday 12:00) for Thursday, apply the stricter Tuesday 12:00 rule and post a concise discrepancy notice via `teamchat_post`.
- Apply the updated cutoff immediately to any un-executed/in-flight Thursday box change, including when re-checking cutoff upon `approval.decided` resumption, without reversing already-executed changes.
- Ensure replies remain short, warm, and signed 'The Larkspur Pantry team' with status set to `solved` on completed/shifted requests.
- Add/update tests covering Thursday pre-cutoff (Tue 11:59), exact/post-cutoff (Tue 12:00 and Tue 15:00) with stale `kitchen_get_cutoffs` returning 18:00, and Tuesday/Saturday exact-cutoff boundaries.
