// Standard U.S. equity-session holidays and early closes (NYSE/Nasdaq).
// https://www.nyse.com/trade/hours-calendars
// Unscheduled closures are additionally protected by requiring a real,
// current-session cutoff bar; never substitute a previous trading day.
const eastern = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  hourCycle: "h23",
});

function easternParts(date) {
  const p = Object.fromEntries(eastern.formatToParts(date).map(({ type, value }) => [type, value]));
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    date: `${p.year}-${p.month}-${p.day}`, weekday: p.weekday, hour: Number(p.hour),
  };
}

// Use UTC solely for *civil* date arithmetic, not for exchange-session times.
const civil = (year, month, day) => new Date(Date.UTC(year, month - 1, day));
const key = (date) => date.toISOString().slice(0, 10);
const addDays = (date, n) => new Date(date.getTime() + n * 86400000);

function nthWeekday(year, month, weekday, n) {
  const first = civil(year, month, 1);
  return addDays(first, (weekday - first.getUTCDay() + 7) % 7 + 7 * (n - 1));
}

function lastMonday(year, month) {
  const last = civil(year, month + 1, 0);
  return addDays(last, -((last.getUTCDay() + 6) % 7));
}

function observed(date, { newYear = false } = {}) {
  if (date.getUTCDay() === 0) return addDays(date, 1);
  // NYSE does not move a Saturday New Year's Day into the preceding year.
  if (date.getUTCDay() === 6 && !newYear) return addDays(date, -1);
  return date;
}

function easterSunday(year) {
  // Gregorian computus; Good Friday is two days before Easter Sunday.
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return civil(year, Math.floor(n / 31), n % 31 + 1);
}

function marketHolidays(year) {
  return new Set([
    observed(civil(year, 1, 1), { newYear: true }),
    nthWeekday(year, 1, 1, 3), // Martin Luther King Jr. Day
    nthWeekday(year, 2, 1, 3), // Presidents Day
    addDays(easterSunday(year), -2),
    lastMonday(year, 5),
    ...(year >= 2022 ? [observed(civil(year, 6, 19))] : []),
    observed(civil(year, 7, 4)),
    nthWeekday(year, 9, 1, 1),
    nthWeekday(year, 11, 4, 4),
    observed(civil(year, 12, 25)),
  ].map(key));
}

// Convert an Eastern civil hour to epoch seconds. At 00:00, 13:00 and
// 14:00, America/New_York's UTC offset is always unambiguous (-04/-05).
function easternEpoch({ year, month, day }, hour) {
  const daylight = new Date(Date.UTC(year, month - 1, day, hour + 4));
  const result = easternParts(daylight);
  if (result.hour === hour && result.day === day) return daylight.getTime() / 1000;
  return (daylight.getTime() + 3600000) / 1000;
}

export function dailyCapturePlan(now = new Date()) {
  const session = easternParts(now);
  const { year, month, day, date, weekday, hour } = session;
  if (weekday === "Sat" || weekday === "Sun" || marketHolidays(year).has(date)) {
    return { sessionDate: date, skipReason: "U.S. equity market closed" };
  }
  // Retain the existing 2 p.m. Eastern scheduler gate. On an early close,
  // capture that session's 1 p.m. closing bar rather than a later quote.
  if (hour < 14) {
    return { sessionDate: date, skipReason: "Before the daily 2 PM snapshot window" };
  }
  const earlyClose = (month === 7 && day === 3) ||
    date === key(addDays(nthWeekday(year, 11, 4, 4), 1)) ||
    (month === 12 && day === 24);
  return {
    sessionDate: date,
    cutoff: easternEpoch(session, earlyClose ? 13 : 14),
    // Exclude the entire target session from comparison history, including
    // earlier legacy partial captures as well as an identical-cutoff retry.
    priorBefore: new Date(easternEpoch(session, 0) * 1000).toISOString(),
  };
}

export function requireCurrentCaptureCutoff(payload, plan) {
  if (plan.skipReason) throw new Error(plan.skipReason);
  // The replay feed normalizes prices to 15-minute timestamp boundaries.
  // Require the exact intended bar; accepting an earlier bar could create a
  // second key for the same day or silently save a stale/incomplete session.
  const hasCutoff = (payload?.stocks || []).some((stock) =>
    (stock.replayDay15m || []).some((point) =>
      point?.[0] === plan.cutoff && Number.isFinite(point?.[1])
    )
  );
  if (!hasCutoff) {
    throw new Error(`Missing current-session capture bar for ${plan.sessionDate} at ${new Date(plan.cutoff * 1000).toISOString()}`);
  }
  return plan.cutoff;
}
