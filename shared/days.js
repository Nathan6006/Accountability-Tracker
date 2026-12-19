/**
 * Day math shared by the app API and the connector: what "today" is for a
 * person, which slots their day covers, and a day's score.
 */

import { nextDate } from "./store.js";

export const MINS = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, "0"));
export const hrs = (slots) => Math.round((slots / 12) * 100) / 100;

/* The wall clock in a time zone: { date: "YYYY-MM-DD", h, m, dow (0 = Sunday) }. */
export function localNow(tz, at = Date.now()) {
  const parts = {};
  try {
    for (const p of new Intl.DateTimeFormat("en-US", { timeZone: tz || "UTC", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(new Date(at))) parts[p.type] = p.value;
  } catch {
    return localNow("UTC", at);
  }
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    h: Number(parts.hour) % 24,
    m: Number(parts.minute),
    dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday),
  };
}

/* Today's date for this person: their clock, less the hours before their day
   starts (a day running 5am to 5am is still "yesterday" at 2am). */
export function todayFor(prefs, at = Date.now()) {
  return localNow(prefs.tz, at - prefs.day.start * 36e5).date;
}

export function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
}

/* Minutes since this person's day started, and the day's length in minutes. */
export function dayClock(prefs, at = Date.now()) {
  const { h, m } = localNow(prefs.tz, at);
  const { start, end } = prefs.day;
  const len = ((end - start + 24) % 24 || 24) * 60;
  const since = (((h - start + 24) % 24) * 60) + m;
  return { since, len, inside: since < len };
}

/* The slots of day D as the app shows it: from the day's start hour, through
   the end hour, which may fall on the next calendar date. */
export function viewSlots(days, date, prefs) {
  const { start, end } = prefs.day;
  const len = (end - start + 24) % 24 || 24;
  const out = [];
  for (let i = 0; i < len; i++) {
    const h = (start + i) % 24;
    const src = days[h >= start ? date : nextDate(date)];
    for (const mm of MINS) {
      const k = `${h}:${mm}`;
      const v = src && src.hours && src.hours[k];
      const seg = src && src.segs && src.segs[k];
      out.push({ h, m: Number(mm), v: v === "s" || v === "n" ? v : "", area: (src && src.areas && src.areas[k]) || "", seg: seg || "", note: (seg && src.notes && src.notes[seg]) || "" });
    }
  }
  return out;
}

/* Signal and noise hours, and the score (signal share of scored time). */
export function tally(slots) {
  let s = 0, n = 0;
  for (const x of slots) { if (x.v === "s") s++; else if (x.v === "n") n++; }
  const p = s + n ? Math.round((100 * s) / (s + n)) : null;
  return { s: hrs(s), n: hrs(n), p, total: hrs(slots.length) };
}
