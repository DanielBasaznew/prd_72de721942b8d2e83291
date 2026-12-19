import { DEFAULT_TIME_ZONE } from "./config.js";
import { ValidationError } from "./errors.js";

const DAY_INDEX = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

const ISO_WEEK_RE = /^(\d{4})-W(\d{2})$/;

export function parseVirtualNow(virtualNow) {
  if (typeof virtualNow !== "string" || virtualNow.trim().length === 0) {
    throw new ValidationError("invalid_virtual_now", "virtual_now must be a non-empty ISO-8601 string");
  }
  const timestamp = Date.parse(virtualNow);
  if (!Number.isFinite(timestamp)) {
    throw new ValidationError("invalid_virtual_now", "virtual_now is not a valid ISO-8601 timestamp");
  }
  return timestamp;
}

export function toZonedParts(virtualNow, timeZone = DEFAULT_TIME_ZONE) {
  const timestamp = typeof virtualNow === "number" ? virtualNow : parseVirtualNow(virtualNow);
  const instant = new Date(timestamp);
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = {};
  for (const part of formatter.formatToParts(instant)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  const weekday = String(parts.weekday ?? "").toLowerCase();
  const dayOfWeek = DAY_INDEX[weekday];
  const dateKey = `${parts.year}-${parts.month}-${parts.day}`;
  const timeKey = `${parts.hour}:${parts.minute}`;
  return {
    year,
    month,
    day,
    weekday,
    dayOfWeek,
    hour,
    minute,
    second,
    dateKey,
    timeKey,
    minutesOfDay: hour * 60 + minute,
    secondsOfDay: hour * 3600 + minute * 60 + second,
  };
}

function isoWeekFromYmd(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  const isoDay = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - isoDay);
  const isoYear = date.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1, 12, 0, 0));
  const weekNo = Math.ceil(((date - yearStart) / 86400000 + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, "0")}`;
}

export function getIsoWeek(virtualNow, timeZone = DEFAULT_TIME_ZONE) {
  const zoned = toZonedParts(virtualNow, timeZone);
  return isoWeekFromYmd(zoned.year, zoned.month, zoned.day);
}

export function getPreviousIsoWeek(virtualNow, timeZone = DEFAULT_TIME_ZONE) {
  const zoned = toZonedParts(virtualNow, timeZone);
  const prev = new Date(Date.UTC(zoned.year, zoned.month - 1, zoned.day - 7, 12, 0, 0));
  return isoWeekFromYmd(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate());
}

export function addWeeksToIsoWeek(isoWeek, deltaWeeks = 1) {
  const match = ISO_WEEK_RE.exec(String(isoWeek ?? ""));
  if (!match) throw new ValidationError("invalid_week", `Invalid ISO week: ${isoWeek}`);
  const year = Number(match[1]);
  const week = Number(match[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4, 12, 0, 0));
  const jan4Day = jan4.getUTCDay() || 7;
  const monday = new Date(jan4.getTime());
  monday.setUTCDate(jan4.getUTCDate() - jan4Day + 1 + (week - 1 + deltaWeeks) * 7);
  return isoWeekFromYmd(monday.getUTCFullYear(), monday.getUTCMonth() + 1, monday.getUTCDate());
}

export function normalizeDayName(day) {
  const idx = DAY_INDEX[String(day ?? "").trim().toLowerCase()];
  if (idx === undefined) return null;
  return ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"][idx];
}

export function parseTimeToSeconds(timeStr) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(timeStr ?? "").trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  const s = Number(match[3] ?? "0");
  if (h < 0 || h > 23 || m < 0 || m > 59 || s < 0 || s > 59) return null;
  return h * 3600 + m * 60 + s;
}

/**
 * Evaluates whether `virtualNow` is strictly before a delivery day's weekly cutoff
 * in `timeZone` (BR-2, BR-3, NFR-3). At or after cutoff -> following week.
 */
export function evaluateCutoff({ virtualNow, deliveryDay, cutoffDay, cutoffTime, timeZone = DEFAULT_TIME_ZONE }) {
  const zoned = toZonedParts(virtualNow, timeZone);
  const deliveryIdx = DAY_INDEX[String(deliveryDay ?? "").trim().toLowerCase()];
  const cutoffIdx = DAY_INDEX[String(cutoffDay ?? "").trim().toLowerCase()];
  const cutoffSeconds = parseTimeToSeconds(cutoffTime);
  if (deliveryIdx === undefined || cutoffIdx === undefined || cutoffSeconds === null) {
    throw new ValidationError("invalid_cutoff", "Invalid delivery day or cutoff specification");
  }
  const currentWeek = isoWeekFromYmd(zoned.year, zoned.month, zoned.day);
  const daysUntilDelivery = (deliveryIdx - zoned.dayOfWeek + 7) % 7;
  const cutoffOffsetFromDelivery = (deliveryIdx - cutoffIdx + 7) % 7 || 7;
  const deliveryDate = new Date(Date.UTC(zoned.year, zoned.month - 1, zoned.day + daysUntilDelivery, 12, 0, 0));
  const deliveryWeek = isoWeekFromYmd(
    deliveryDate.getUTCFullYear(),
    deliveryDate.getUTCMonth() + 1,
    deliveryDate.getUTCDate(),
  );
  const cutoffDate = new Date(deliveryDate.getTime());
  cutoffDate.setUTCDate(cutoffDate.getUTCDate() - cutoffOffsetFromDelivery);

  const nowKey = zoned.dateKey;
  const cutoffKey = `${cutoffDate.getUTCFullYear()}-${String(cutoffDate.getUTCMonth() + 1).padStart(2, "0")}-${String(cutoffDate.getUTCDate()).padStart(2, "0")}`;

  const beforeCutoff =
    nowKey < cutoffKey || (nowKey === cutoffKey && zoned.secondsOfDay < cutoffSeconds);

  return {
    beforeCutoff,
    targetWeek: beforeCutoff ? deliveryWeek : addWeeksToIsoWeek(deliveryWeek, 1),
    deliveryWeek,
    currentWeek,
    cutoffDate: cutoffKey,
    cutoffTime,
    timeZone,
  };
}
