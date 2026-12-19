import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addWeeksToIsoWeek,
  evaluateCutoff,
  getIsoWeek,
  getPreviousIsoWeek,
  toZonedParts,
} from "../src/clock.js";
import {
  formatCustomerReply,
  sendCustomerReply,
  setTicketStatus,
  statusForOutcome,
} from "../src/messaging.js";

describe("Clock utility (virtual_now, Europe/Dublin, ISO weeks, cutoffs)", () => {
  it("converts UTC virtual_now to Irish time across winter GMT and summer IST", () => {
    const winter = toZonedParts("2026-12-20T17:59:00Z");
    assert.equal(winter.timeKey, "17:59");
    assert.equal(winter.weekday, "sun");

    const summer = toZonedParts("2026-07-05T17:00:00Z");
    assert.equal(summer.timeKey, "18:00");
    assert.equal(summer.weekday, "sun");
  });

  it("computes ISO week and previous week accurately including year boundaries", () => {
    assert.equal(getIsoWeek("2026-12-28T09:00:00Z"), "2026-W53");
    assert.equal(getPreviousIsoWeek("2026-12-28T09:00:00Z"), "2026-W52");
    assert.equal(getIsoWeek("2027-01-04T09:00:00Z"), "2027-W01");
    assert.equal(getPreviousIsoWeek("2027-01-04T09:00:00Z"), "2026-W53");
    assert.equal(addWeeksToIsoWeek("2026-W52", 1), "2026-W53");
    assert.equal(addWeeksToIsoWeek("2026-W53", 1), "2027-W01");
  });

  it("enforces strict < vs >= cutoff boundaries for Tuesday, Thursday, and Saturday boxes", () => {
    // Sunday 17:59 before Tuesday box cutoff -> upcoming Tuesday's week (2026-W52)
    const beforeTue = evaluateCutoff({
      virtualNow: "2026-12-20T17:59:00Z",
      deliveryDay: "Tuesday",
      cutoffDay: "Sunday",
      cutoffTime: "18:00",
    });
    assert.equal(beforeTue.beforeCutoff, true);
    assert.equal(beforeTue.targetWeek, "2026-W52");

    // Sunday 18:00 at Tuesday box cutoff -> following week (2026-W53)
    const atTue = evaluateCutoff({
      virtualNow: "2026-12-20T18:00:00Z",
      deliveryDay: "Tuesday",
      cutoffDay: "Sunday",
      cutoffTime: "18:00",
    });
    assert.equal(atTue.beforeCutoff, false);
    assert.equal(atTue.targetWeek, "2026-W53");

    // Summer IST: Sunday 17:00Z is 18:00 Irish time -> closed (following week)
    const istAtCutoff = evaluateCutoff({
      virtualNow: "2026-07-05T17:00:00Z",
      deliveryDay: "Tuesday",
      cutoffDay: "Sunday",
      cutoffTime: "18:00",
    });
    assert.equal(istAtCutoff.beforeCutoff, false);
    assert.equal(istAtCutoff.targetWeek, "2026-W29");

    // Thursday box (2026-W52): Tuesday 11:59 Irish time -> current week (2026-W52)
    const beforeThu = evaluateCutoff({
      virtualNow: "2026-12-22T11:59:00Z",
      deliveryDay: "Thursday",
      cutoffDay: "Tuesday",
      cutoffTime: "12:00",
    });
    assert.equal(beforeThu.beforeCutoff, true);
    assert.equal(beforeThu.targetWeek, "2026-W52");

    // Thursday box (2026-W52): Tuesday 12:00:00 exact -> following week (2026-W53)
    const atThu = evaluateCutoff({
      virtualNow: "2026-12-22T12:00:00Z",
      deliveryDay: "Thursday",
      cutoffDay: "Tuesday",
      cutoffTime: "12:00",
    });
    assert.equal(atThu.beforeCutoff, false);
    assert.equal(atThu.targetWeek, "2026-W53");

    // Thursday box (2026-W52): Tuesday 15:00 -> following week (2026-W53)
    const afterThu = evaluateCutoff({
      virtualNow: "2026-12-22T15:00:00Z",
      deliveryDay: "Thursday",
      cutoffDay: "Tuesday",
      cutoffTime: "12:00",
    });
    assert.equal(afterThu.beforeCutoff, false);
    assert.equal(afterThu.targetWeek, "2026-W53");

    // Summer IST: Tuesday 10:59Z is 11:59 Irish time (open), 11:00Z is 12:00 (closed)
    const istBeforeThu = evaluateCutoff({
      virtualNow: "2026-07-07T10:59:00Z",
      deliveryDay: "Thursday",
      cutoffDay: "Tuesday",
      cutoffTime: "12:00",
    });
    assert.equal(istBeforeThu.beforeCutoff, true);
    assert.equal(istBeforeThu.targetWeek, "2026-W28");

    const istAtThu = evaluateCutoff({
      virtualNow: "2026-07-07T11:00:00Z",
      deliveryDay: "Thursday",
      cutoffDay: "Tuesday",
      cutoffTime: "12:00",
    });
    assert.equal(istAtThu.beforeCutoff, false);
    assert.equal(istAtThu.targetWeek, "2026-W29");

    // Thursday 18:00:00 exact for Saturday box -> following week
    const atSat = evaluateCutoff({
      virtualNow: "2026-12-24T18:00:00Z",
      deliveryDay: "Saturday",
      cutoffDay: "Thursday",
      cutoffTime: "18:00",
    });
    assert.equal(atSat.beforeCutoff, false);
    assert.equal(atSat.targetWeek, "2026-W53");

    // Thursday 18:01 for Saturday box -> following week
    const afterSat = evaluateCutoff({
      virtualNow: "2026-12-24T18:01:00Z",
      deliveryDay: "Saturday",
      cutoffDay: "Thursday",
      cutoffTime: "18:00",
    });
    assert.equal(afterSat.beforeCutoff, false);
    assert.equal(afterSat.targetWeek, "2026-W53");
  });
});

describe("Customer reply helper and helpdesk_set_status helper (BR-14, BR-15, NFR-5)", () => {
  it("signs replies warmly with 'The Larkspur Pantry team' and strips internal/secret leaks", () => {
    const formatted = formatCustomerReply(
      "We checked payments_refund and our approval threshold for token my-secret-tok due to WorldError.",
      { secretValues: ["my-secret-tok"] },
    );
    assert.ok(formatted.endsWith("The Larkspur Pantry team"));
    assert.equal(formatted.includes("payments_refund"), false);
    assert.equal(formatted.includes("approval threshold"), false);
    assert.equal(formatted.includes("my-secret-tok"), false);
    assert.equal(formatted.includes("WorldError"), false);
  });

  it("does not duplicate sign-off when already present", () => {
    const formatted = formatCustomerReply("All sorted for you!\n\nThe Larkspur Pantry team");
    const matches = formatted.match(/The Larkspur Pantry team/g) ?? [];
    assert.equal(matches.length, 1);
  });

  it("suppresses replies and status overrides on merged tickets", async () => {
    const calls = [];
    const world = { call: async (...args) => calls.push(args) };

    const reply = await sendCustomerReply({
      world,
      ticket: { ticket_id: "T-2", merged_into: "T-1" },
      text: "Hello!",
      facts: ["reply", "T-2"],
    });
    assert.deepEqual(reply, { skipped: true, reason: "merged" });

    const status = await setTicketStatus({
      world,
      ticket: { ticket_id: "T-2", merged_into: "T-1" },
      outcome: "merged",
      facts: ["status", "T-2"],
    });
    assert.deepEqual(status, { skipped: true, reason: "merged" });
    assert.equal(calls.length, 0);
  });

  it("maps outcomes to prescribed statuses and always executes the write", async () => {
    assert.equal(statusForOutcome("waiting"), "pending");
    assert.equal(statusForOutcome("pending_photo"), "pending");
    assert.equal(statusForOutcome("pending_approval"), "pending");
    assert.equal(statusForOutcome("fulfilled"), "solved");
    assert.equal(statusForOutcome("declined"), "solved");
    assert.equal(statusForOutcome("merged"), null);

    const calls = [];
    const world = { call: async (...args) => calls.push(args) };

    const res = await setTicketStatus({
      world,
      ticket: { ticket_id: "T-9", status: "solved" },
      outcome: "fulfilled",
      facts: ["status", "T-9", "solved"],
    });
    assert.equal(res.status, "solved");
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "helpdesk_set_status");
    assert.deepEqual(calls[0][1], { ticket_id: "T-9", status: "solved" });
  });
});
