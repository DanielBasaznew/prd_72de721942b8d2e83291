import { getPreviousIsoWeek, normalizeDayName } from "../clock.js";
import { DEFAULT_TIME_ZONE } from "../config.js";
import { truncateText } from "../normalize.js";

const ISO_WEEK_RE = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;
const DEFAULT_JOB = "packing_report";
const STANDARD_DAYS = ["tuesday", "thursday", "saturday"];
const DAY_ORDER = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "unknown",
];
const MAX_REPORT_SUMMARY_LENGTH = 2000;

function redactSecrets(text, secretValues = []) {
  let clean = String(text ?? "");
  for (const secret of secretValues) {
    if (typeof secret === "string" && secret.length >= 4) {
      clean = clean.split(secret).join("[redacted]");
    }
  }
  return clean;
}

function pluralize(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatDayLabel(day) {
  if (!day) return "Unknown";
  return `${day[0].toUpperCase()}${day.slice(1)}`;
}

function sortDays(days) {
  return Array.from(days).sort((a, b) => {
    const ia = DAY_ORDER.indexOf(a);
    const ib = DAY_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
}

export function aggregatePackingEvents(events = []) {
  const byDay = {};
  for (const day of STANDARD_DAYS) {
    byDay[day] = { skips: 0, pauses: 0, swaps: 0 };
  }
  const totals = { skips: 0, pauses: 0, swaps: 0 };

  for (const event of events) {
    const day = normalizeDayName(event?.delivery_day) ?? "unknown";
    if (!byDay[day]) {
      byDay[day] = { skips: 0, pauses: 0, swaps: 0 };
    }
    const action = String(event?.action ?? "").trim().toLowerCase();
    if (action === "skip") {
      byDay[day].skips += 1;
      totals.skips += 1;
    } else if (action === "pause") {
      byDay[day].pauses += 1;
      totals.pauses += 1;
    } else if (action === "swap") {
      byDay[day].swaps += 1;
      totals.swaps += 1;
    }
  }

  return { byDay, totals, days: sortDays(Object.keys(byDay)) };
}

export function buildPackingSummary(week, events = [], { secretValues = [] } = {}) {
  const { byDay, totals, days } = aggregatePackingEvents(events);
  const perDayText = days
    .map((day) => {
      const c = byDay[day];
      return `${formatDayLabel(day)}: ${pluralize(c.skips, "skip")}, ${pluralize(c.pauses, "pause")}, ${pluralize(c.swaps, "swap")}`;
    })
    .join("; ");
  const totalsText = `${pluralize(totals.skips, "skip")}, ${pluralize(totals.pauses, "pause")}, ${pluralize(totals.swaps, "swap")}`;
  const raw = `Packing report ${week}: ${perDayText}. Totals: ${totalsText} (BR-13).`;
  return truncateText(redactSecrets(raw, secretValues), MAX_REPORT_SUMMARY_LENGTH);
}

export async function handlePackingReport({ envelope, store, world, config }) {
  const payload = envelope?.payload ?? {};
  const virtualNow = envelope.virtual_now;
  const secretValues = config?.worldGatewayToken ? [config.worldGatewayToken] : [];

  const rawJob = typeof payload.job === "string" ? payload.job.trim() : "";
  if (rawJob && rawJob !== DEFAULT_JOB) {
    return {
      status: "rejected",
      summary: `Unsupported schedule.packing_report job '${rawJob}' rejected (FR-1, FR-9, WF-7).`,
    };
  }
  const job = DEFAULT_JOB;

  const computedWeek = getPreviousIsoWeek(virtualNow, DEFAULT_TIME_ZONE);
  const rawWeek = typeof payload.week === "string" ? payload.week.trim() : "";
  if (rawWeek) {
    if (!ISO_WEEK_RE.test(rawWeek)) {
      return {
        status: "rejected",
        summary: `Invalid packing report week '${rawWeek}'; expected ISO week YYYY-Www (FR-9, NFR-3, WF-7).`,
      };
    }
    if (rawWeek !== computedWeek) {
      return {
        status: "rejected",
        summary: `Packing report week '${rawWeek}' does not match previous completed ISO week '${computedWeek}' relative to virtual_now (FR-9, BR-13, NFR-3, WF-7).`,
      };
    }
  }
  const targetWeek = computedWeek;

  // Level-2 business-key deduplication on (job, week), even if payload.week was omitted.
  const existing = store.getPackingReport(job, targetWeek);
  if (existing && existing.status === "filed" && existing.response) {
    return existing.response;
  }

  const events = store.getPackingEventsForWeek(targetWeek);
  const { totals, days } = aggregatePackingEvents(events);
  const summary = buildPackingSummary(targetWeek, events, { secretValues });
  const facts = ["packing_report", job, targetWeek];

  await world.call(
    "kitchen_file_packing_report",
    { week: targetWeek, summary },
    facts,
    { createdAt: virtualNow },
  );

  const response = {
    status: "handled",
    summary: `Filed weekly packing report for ${targetWeek} (${pluralize(totals.skips, "skip")}, ${pluralize(totals.pauses, "pause")}, ${pluralize(totals.swaps, "swap")} across ${days.length} delivery days) (FR-9, FR-14, BR-13, NFR-1, NFR-3, WF-7).`,
  };
  store.savePackingReport({
    job,
    week: targetWeek,
    summary,
    status: "filed",
    response,
    createdAt: virtualNow,
  });
  return response;
}
