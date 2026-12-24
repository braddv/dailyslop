// Quote metadata, not a six-month replay approximation of a 52-week range.
function extractHighLowRange(meta = {}) {
  const { fiftyTwoWeekHigh: high, fiftyTwoWeekLow: low,
    regularMarketDayHigh: sessionHigh, regularMarketDayLow: sessionLow,
    regularMarketTime: timestamp } = meta;
  if (![high, low, sessionHigh, sessionLow, timestamp].every(Number.isFinite) ||
      low <= 0 || high <= low || sessionLow <= 0 || sessionHigh < sessionLow || timestamp <= 0) return null;
  const date = new Date(timestamp * 1000);
  if (!Number.isFinite(date.getTime())) return null;
  return { high, low, sessionHigh, sessionLow, asOf: date.toISOString() };
}
function newestHighLowRange(daily, intraday) {
  const valid = [daily, intraday].filter(r => r && Number.isFinite(Date.parse(r.asOf)));
  return valid.sort((a, b) => Date.parse(b.asOf) - Date.parse(a.asOf))[0] || null;
}
module.exports = { extractHighLowRange, newestHighLowRange };
