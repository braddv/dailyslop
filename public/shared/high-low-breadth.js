(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HighLowBreadth = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const sessionDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
  function validRange(r) {
    return r && [r.high, r.low, r.sessionHigh, r.sessionLow].every(Number.isFinite) &&
      r.low > 0 && r.high > r.low && r.sessionLow > 0 && r.sessionHigh >= r.sessionLow &&
      Number.isFinite(Date.parse(r.asOf));
  }
  function summarize(stocks = [], universeSize = null) {
    const unique = new Map();
    for (const stock of stocks) {
      if (!stock?.symbol || stock.isBenchmark || stock.isSector) continue;
      const previous = unique.get(stock.symbol);
      if (!previous || (validRange(stock.highLow52w) && (!validRange(previous.highLow52w) || Date.parse(stock.highLow52w.asOf) > Date.parse(previous.highLow52w.asOf)))) unique.set(stock.symbol, stock);
    }
    const total = Math.max(unique.size, Number.isInteger(universeSize) && universeSize > 0 ? universeSize : 0);
    const valid = [...unique.values()].filter(s => validRange(s.highLow52w));
    const latest = valid.reduce((time, s) => Math.max(time, Date.parse(s.highLow52w.asOf)), 0);
    const session = latest ? sessionDate.format(new Date(latest)) : null;
    const rows = valid.filter(s => sessionDate.format(new Date(s.highLow52w.asOf)) === session);
    const highs = [], lows = [], sectors = new Map();
    for (const row of rows) {
      const r = row.highLow52w;
      const high = r.sessionHigh >= r.high;
      const low = r.sessionLow <= r.low;
      if (high) highs.push(row);
      if (low) lows.push(row);
      const sector = row.sector || 'Unclassified';
      if (!sectors.has(sector)) sectors.set(sector, { sector, highs: 0, lows: 0, covered: 0 });
      const bucket = sectors.get(sector); bucket.covered++; bucket.highs += Number(high); bucket.lows += Number(low);
    }
    highs.sort((a,b) => a.symbol.localeCompare(b.symbol)); lows.sort((a,b) => a.symbol.localeCompare(b.symbol));
    return { highs, lows, net: highs.length - lows.length, ratio: lows.length ? highs.length / lows.length : null,
      covered: rows.length, total, missing: total - valid.length, stale: valid.length - rows.length,
      session, asOf: latest ? new Date(latest).toISOString() : null,
      sectors: [...sectors.values()].sort((a,b) => a.sector.localeCompare(b.sector)) };
  }
  return { summarize, validRange };
});
