// One-time November–December 2026 replay. No current-price or current market
// cap metadata enters a historical score. Uses the checked-in membership proxy.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { backfillPlans, validateBackfillRows } from "../api/_lib/signal-backfill.js";
import { buildSignalSnapshot } from "../api/_lib/signals.js";
import { requireCurrentCaptureCutoff } from "../api/_lib/capture-session.js";
const root = new URL("../", import.meta.url);
const json = (path) => JSON.parse(readFileSync(new URL(path, root), "utf8"));
const sectorBenchmarks = [
  ["XLB", "Materials Select Sector SPDR", "Materials"],
  ["XLC", "Communication Services Select Sector SPDR", "Communication Services"],
  ["XLY", "Consumer Discretionary Select Sector SPDR", "Consumer Discretionary"],
  ["XLP", "Consumer Staples Select Sector SPDR", "Consumer Staples"],
  ["XLE", "Energy Select Sector SPDR", "Energy"],
  ["XLF", "Financial Select Sector SPDR", "Financials"],
  ["XLV", "Health Care Select Sector SPDR", "Health Care"],
  ["XLI", "Industrial Select Sector SPDR", "Industrials"],
  ["XLK", "Technology Select Sector SPDR", "Information Technology"],
  ["XLRE", "Real Estate Select Sector SPDR", "Real Estate"],
  ["XLU", "Utilities Select Sector SPDR", "Utilities"],
];
const smallBenchmarks = [
  ["PSCM", "Invesco S&P SmallCap Materials ETF", "Materials"],
  ["PSCU", "Invesco S&P SmallCap Utilities & Communication Services ETF", "Communication Services"],
  ["PSCD", "Invesco S&P SmallCap Consumer Discretionary ETF", "Consumer Discretionary"],
  ["PSCC", "Invesco S&P SmallCap Consumer Staples ETF", "Consumer Staples"],
  ["PSCE", "Invesco S&P SmallCap Energy ETF", "Energy"],
  ["PSCF", "Invesco S&P SmallCap Financials ETF", "Financials"],
  ["PSCH", "Invesco S&P SmallCap Health Care ETF", "Health Care"],
  ["PSCI", "Invesco S&P SmallCap Industrials ETF", "Industrials"],
  ["PSCT", "Invesco S&P SmallCap Information Technology ETF", "Information Technology"],
  ["PSR", "Invesco Active U.S. Real Estate ETF", "Real Estate"],
];
const configs = [
  ["sp500", "signal-history", "public/sp500ad/data/sector-ad.json", [["SPY", "S&P 500", "S&P 500"], ...sectorBenchmarks]],
  ["qqq", "qqq-signal-history", "public/qqq/data/universe.json", [["QQQ", "Invesco QQQ Trust", "Nasdaq-100"], ...sectorBenchmarks]],
  ["smallcap", "smallcap-signal-history", "public/smallcaps/data/universe.json", [["SPSM", "SPDR Portfolio S&P 600 Small Cap ETF", "S&P SmallCap 600"], ...smallBenchmarks]],
].map(([universe, endpoint, path, benchmarks]) => ({
  universe, endpoint, stocks: json(path).stocks,
  benchmarks: benchmarks.map(([symbol, security, sector]) => ({
    symbol, security, sector, subIndustry: "Sector ETF",
  })),
}));
const yahoo = (symbol) => symbol.replace(/\./g, "-").toUpperCase();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchHistorical(symbols) {
  const output = new Map(symbols.map((symbol) => [symbol, {}]));
  const tasks = [];
  const ranges = [["60d", "15m", "replayDay15m", 900, 0],
    ["3mo", "60m", "replayWeekHourly", 3600, 1800], ["1y", "1d", "replayDaily", null, 0]];
  for (const range of ranges) {
    for (let i = 0; i < symbols.length; i += 10) tasks.push([symbols.slice(i, i + 10), range]);
  }
  let cursor = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const [chunk, [range, interval, field, step, offset]] = tasks[cursor++];
      let success = false;
      for (let attempt = 0; attempt < 3 && !success; attempt++) {
        try {
          if (attempt) await sleep(500 * 2 ** attempt);
          const host = attempt === 2 ? "query2" : "query1";
          const url = `https://${host}.finance.yahoo.com/v7/finance/spark?symbols=${encodeURIComponent(chunk.join(","))}&range=${range}&interval=${interval}`;
          const response = await fetch(url, {
            headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; dailyslop-sectorad/1.0)" },
            signal: AbortSignal.timeout(30000),
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const result = (await response.json())?.spark?.result;
          if (!Array.isArray(result)) throw new Error("Missing spark data");
          for (const entry of result) {
            const symbol = entry.symbol?.toUpperCase();
            if (!output.has(symbol)) continue;
            const data = entry.response?.[0] || {};
            const closes = data.close || data.indicators?.quote?.[0]?.close || [];
            const map = new Map();
            (data.timestamp || []).forEach((ts, i) => {
              if (Number.isFinite(ts) && Number.isFinite(closes[i]) && closes[i] > 0) {
                const t = step ? Math.floor((ts - offset) / step) * step + offset : ts;
                map.set(t, closes[i]);
              }
            });
            output.get(symbol)[field] = [...map.entries()].sort((a, b) => a[0] - b[0]);
          }
          success = true;
        } catch (error) {
          if (attempt === 2) console.error(`Historical fetch failed: ${interval}, ${chunk[0]}..${chunk.at(-1)}: ${error.message}`);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return output;
}

function priorMaps(rows) {
  const grouped = new Map();
  const caps = new Map();
  const entries = [...rows].sort((a, b) => a.snapshot_at.localeCompare(b.snapshot_at));
  for (const row of entries) {
    if (!grouped.has(row.snapshot_at)) grouped.set(row.snapshot_at, new Map());
    grouped.get(row.snapshot_at).set(row.symbol, {
      positiveShort: Number(row.positive_short), positiveLong: Number(row.positive_long),
      negativeShort: Number(row.negative_short), negativeLong: Number(row.negative_long),
    });
    if (Number(row.market_cap) > 0) caps.set(row.symbol, Number(row.market_cap));
  }
  return { prior: [...grouped.values()], caps };
}

export function replayUniverse(config, source, plan, priorRows) {
  const { prior, caps } = priorMaps(priorRows);
  const build = (item) => {
    const historical = source.get(yahoo(item.symbol)) || {};
    const day = (historical.replayDay15m || []).filter(([ts]) => ts <= plan.cutoff).slice(-52);
    // Match live capture: require a real regular-session bar for each member,
    // even if an illiquid symbol did not trade on the exact cutoff interval.
    // A universe-level check below still requires the exact target bar.
    const open = Date.parse(plan.priorBefore) / 1000 + 9.5 * 3600;
    if (!day.some(([ts, price]) => ts >= open && Number.isFinite(price))) return null;
    return {
      symbol: item.symbol, security: item.security, sector: item.sector, subIndustry: item.subIndustry,
      // Earlier stored caps are a documented proxy, never today's quote/cap.
      marketCap: caps.get(item.symbol) || null,
      replayDay15m: day,
      replayWeekHourly: (historical.replayWeekHourly || []).filter(([ts]) => ts <= plan.cutoff).slice(-120),
      replayDaily: (historical.replayDaily || []).filter(([ts]) => ts <= plan.cutoff && ts >= plan.cutoff - 190 * 86400),
    };
  };
  const payload = {
    stocks: config.stocks.map(build).filter(Boolean),
    benchmarks: config.benchmarks.map(build).filter(Boolean),
  };
  requireCurrentCaptureCutoff(payload, plan);
  const result = buildSignalSnapshot(payload, plan.cutoff, prior);
  validateBackfillRows(result.rows, plan, config.stocks.length);
  return result.rows;
}

async function call(config, body) {
  const url = `https://dailyslop.ai/api/${config.endpoint}?mode=historical-backfill`;
  const result = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.CRON_SECRET}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  let payload;
  try { payload = await result.json(); }
  catch { throw new Error(`API HTTP ${result.status}: non-JSON response`); }
  if (!result.ok) throw new Error(`API HTTP ${result.status}: ${payload.error || "Request failed"}${payload.missing ? ": " + payload.missing.join(",") : ""}`);
  return payload;
}

const dry = process.argv.includes("--dry-run");
async function main() {
  if (!dry && !process.env.CRON_SECRET) throw new Error("CRON_SECRET required");
  const plans = backfillPlans();
  // The workflow begins on the deployment commit. Wait for the new production
  // route rather than racing Vercel's release.
  if (!dry) {
    for (let i = 0; ; i++) {
      try {
        const ready = await Promise.all(configs.map((config) => call(config, { action: "plan" })));
        if (ready.every((x) => x.backfillVersion === 1)) break;
      } catch (err) { console.log(`Waiting for production backfill route: ${err.message}`); }
      if (i >= 19) throw new Error("Production backfill deployment not ready after 10 minutes");
      await sleep(30000);
    }
  }
  const symbols = [...new Set(configs.flatMap((config) =>
    [...config.stocks, ...config.benchmarks].map((row) => yahoo(row.symbol))))];
  const source = await fetchHistorical(symbols);
  console.log(`Loaded historical replay inputs for ${symbols.length} unique symbols`);
  const failures = [];
  for (const config of configs) {
    const state = dry ? { sessions: [] } : await call(config, { action: "plan" });
    const existing = new Map(state.sessions.map((row) => [row.snapshot_at.slice(0, 10), row]));
    let written = 0, skipped = 0;
    for (const plan of plans) {
      const old = existing.get(plan.sessionDate);
      if (old && (plan.sessionDate !== "2026-12-24" || old.run_kind === "historical-repair")) {
        console.log(`${config.universe} ${plan.sessionDate}: existing, preserved`); skipped++; continue;
      }
      try {
        const prior = dry ? { rows: [] } : await call(config, { action: "prior", snapshotAt: plan.snapshotAt });
        const rows = replayUniverse(config, source, plan, prior.rows);
        if (dry) {
          console.log(`${config.universe} ${plan.sessionDate}: ${rows.length} reconstructed rows (dry run)`);
          if (plan.sessionDate === "2026-12-24") {
            const response = await fetch(`https://dailyslop.ai/api/${config.endpoint}?limit=1&compact=true`, {
              signal: AbortSignal.timeout(30000),
            });
            if (!response.ok) throw new Error("Could not compare existing Dec 24 coverage");
            const actual = (await response.json()).rows || [];
            const symbols = new Set(rows.map((row) => row.symbol));
            const missing = actual.filter((row) => row.snapshot_at === plan.snapshotAt && !symbols.has(row.symbol));
            console.log(`${config.universe} Dec 24 original coverage: ${actual.length - missing.length}/${actual.length}; missing: ${missing.map((row) => row.symbol).join(",") || "none"}`);
          }
        } else {
          const result = await call(config, { action: "write", snapshotAt: plan.snapshotAt, rows });
          if (result.skipped) skipped++;
          else written++;
          if (result.missingOriginalSymbols?.length) failures.push(`${config.universe} partial repair: preserved ${result.missingOriginalSymbols.join(",")}`);
          console.log(`${config.universe} ${plan.sessionDate}: ${JSON.stringify(result)}`);
        }
      } catch (error) {
        console.error(`${config.universe} ${plan.sessionDate}: ${error.message}`);
        failures.push(`${config.universe} ${plan.sessionDate}: ${error.message}`);
        // Preserve chronological classification: do not skip an unavailable
        // session and then calculate a later one on a knowingly incomplete base.
        if (!dry) break;
      }
    }
    if (!dry) {
      try {
        const result = await call(config, { action: "finalize" });
        console.log(`${config.universe} finalized; written=${written}, skipped=${skipped}: ${JSON.stringify(result)}`);
      } catch (error) { failures.push(`${config.universe} finalize: ${error.message}`); }
    }
  }
  if (failures.length) throw new Error(`Backfill incomplete: ${failures.join("; ")}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
