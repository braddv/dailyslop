import { dailyCapturePlan } from "./capture-session.js";

// Narrow, authenticated maintenance window for the confirmed November–December
// 2026 history gap. No arbitrary-date or arbitrary-table import is exposed.
export const BACKFILL_START = "2026-11-02";
export const BACKFILL_END = "2026-12-24";
const REPAIR_DATE = BACKFILL_END;
const VERSION = 1;
const CONFIG = {
  sp500: { prefix: "", size: 503 },
  qqq: { prefix: "qqq_", size: 101 },
  smallcap: { prefix: "smallcap_", size: 603 },
};
const BUCKETS = new Set(["acceleration", "leader", "pullback", "breakdown", "weakness", "laggard", "bounce", "breakout"]);
const numberOrNull = (n) => Number.isFinite(n) ? n : null;
const response = (status, body) => ({ status, body });

export function backfillPlans() {
  const plans = [];
  for (let date = new Date(BACKFILL_START + "T23:00:00Z");
    date <= new Date(BACKFILL_END + "T23:00:00Z");
    date.setUTCDate(date.getUTCDate() + 1)) {
    const plan = dailyCapturePlan(date);
    if (!plan.skipReason) plans.push({
      ...plan, snapshotAt: new Date(plan.cutoff * 1000).toISOString(),
    });
  }
  return plans;
}

export function validateBackfillRows(rows, plan, size) {
  if (!Array.isArray(rows) || rows.length > size + 20) throw new Error("Invalid row count");
  const seen = new Set();
  const result = rows.map((row) => {
    if (row.snapshotAt !== plan.snapshotAt || typeof row.symbol !== "string" ||
        !/^[A-Z0-9.\-^=]{1,20}$/.test(row.symbol) || seen.has(row.symbol) ||
        typeof row.isSector !== "boolean" || !Number.isFinite(row.currentPrice) || row.currentPrice <= 0 ||
        !Array.isArray(row.buckets) || row.buckets.some((bucket) => !BUCKETS.has(bucket))) {
      throw new Error("Invalid or duplicated point-in-time row");
    }
    seen.add(row.symbol);
    for (const field of ["positiveShort", "positiveLong", "negativeShort", "negativeLong"]) {
      if (!Number.isFinite(row[field]) || row[field] < 0 || row[field] > 100) throw new Error("Invalid signal score");
    }
    return {
      snapshot_at: plan.snapshotAt, symbol: row.symbol,
      security: String(row.security || row.symbol).slice(0, 250),
      sector: String(row.sector || "Unknown").slice(0, 150),
      sub_industry: String(row.subIndustry || "").slice(0, 150) || null,
      market_cap: Number.isFinite(row.marketCap) && row.marketCap > 0 ? Math.round(row.marketCap) : null,
      is_sector: row.isSector, positive_short: row.positiveShort, positive_long: row.positiveLong,
      negative_short: row.negativeShort, negative_long: row.negativeLong,
      buckets: row.buckets, current_price: row.currentPrice,
      return_1d: numberOrNull(row.return1d), return_1w: numberOrNull(row.return1w),
      return_1m: numberOrNull(row.return1m), distance_5d: numberOrNull(row.distance5d),
      distance_20d: numberOrNull(row.distance20d),
    };
  });
  const stocks = result.filter((row) => !row.is_sector);
  const scored = stocks.filter((row) => row.positive_short || row.positive_long || row.negative_short || row.negative_long);
  const minimum = Math.ceil(size * 0.9);
  if (stocks.length < minimum || scored.length < minimum) {
    throw new Error(`Insufficient historical coverage: ${stocks.length} stocks, ${scored.length} scored; minimum ${minimum}`);
  }
  return result;
}

export async function handleSignalBackfill(req, { sql, universe, authorized, ensureSchemaReady, finalize }) {
  if (req.method !== "POST") return response(405, { error: "POST required" });
  if (!authorized(req)) return response(401, { error: "Unauthorized" });
  const config = CONFIG[universe];
  if (!config) return response(400, { error: "Unknown universe" });
  // Table identifiers are fixed in CONFIG; all request values are parameters.
  const runs = config.prefix + "signal_runs";
  const snapshots = config.prefix + "signal_snapshots";
  const outcomes = config.prefix + "signal_outcomes";
  const plans = backfillPlans();
  const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
  const action = body.action;
  const plan = plans.find((p) => p.snapshotAt === body.snapshotAt);
  if (!["plan", "prior", "write", "finalize"].includes(action)) return response(400, { error: "Unknown backfill action" });
  if (["prior", "write"].includes(action) && !plan) return response(400, { error: "Not an approved trading-session cutoff" });
  await ensureSchemaReady();

  if (action === "plan") {
    const sessions = await sql(
      `SELECT r.snapshot_at, r.run_kind, COUNT(s.symbol)::int AS rows
       FROM ${runs} r JOIN ${snapshots} s USING (snapshot_at)
       WHERE r.snapshot_at >= $1 AND r.snapshot_at < $2
       GROUP BY r.snapshot_at, r.run_kind ORDER BY r.snapshot_at`,
      [plans[0].priorBefore, "2026-12-25T05:00:00.000Z"]
    );
    return response(200, { backfillVersion: VERSION, universe, plans, sessions });
  }
  if (action === "prior") {
    const rows = await sql(
      `WITH recent AS (SELECT snapshot_at FROM ${runs} WHERE snapshot_at < $1
        ORDER BY snapshot_at DESC LIMIT 5)
       SELECT s.snapshot_at, s.symbol, s.positive_short, s.positive_long, s.negative_short,
              s.negative_long, s.market_cap, s.is_sector
       FROM ${snapshots} s JOIN recent r USING (snapshot_at) ORDER BY s.snapshot_at ASC`,
      [plan.priorBefore]
    );
    return response(200, { rows });
  }
  if (action === "finalize") {
    // Remove derived events that no longer exist after a historical insertion
    // or repair. Existing materialization then refreshes the surviving outcomes.
    await sql(`WITH ordered AS (
      SELECT snapshot_at, symbol, buckets,
        LAG(buckets) OVER (PARTITION BY symbol ORDER BY snapshot_at) AS previous_buckets
      FROM ${snapshots}
    )
    DELETE FROM ${outcomes} o USING ordered s
    WHERE o.snapshot_at = s.snapshot_at AND o.symbol = s.symbol
      AND o.snapshot_at >= $1
      AND (s.previous_buckets IS NULL OR NOT (s.buckets ? o.signal_type)
        OR s.previous_buckets ? o.signal_type)`, [plans[0].priorBefore]);
    return response(200, { success: true, ...(await finalize(plans[0].priorBefore)) });
  }

  const repair = plan.sessionDate === REPAIR_DATE;
  const existing = await sql(
    `SELECT snapshot_at, run_kind FROM ${runs}
     WHERE (snapshot_at AT TIME ZONE 'America/New_York')::date = $1::date`,
    [plan.sessionDate]
  );
  // Existing genuine snapshots (notably Dec 3) are never overwritten.
  if (existing.length && !repair) return response(200, { skipped: true, reason: "Existing session" });
  if (repair && (existing.length !== 1 || new Date(existing[0].snapshot_at).toISOString() !== plan.snapshotAt)) {
    return response(409, { error: "Repair requires the exact existing December 24 snapshot" });
  }
  if (repair && existing[0].run_kind === "historical-repair") {
    return response(200, { skipped: true, reason: "Already repaired" });
  }

  let records;
  try { records = validateBackfillRows(body.rows, plan, config.size); }
  catch (error) { return response(400, { error: error.message }); }

  let missingOriginalSymbols = [];
  if (repair) {
    const originals = await sql(`SELECT symbol FROM ${snapshots} WHERE snapshot_at = $1`, [plan.snapshotAt]);
    const replacement = new Set(records.map((row) => row.symbol));
    missingOriginalSymbols = originals.filter((row) => !replacement.has(row.symbol)).map((row) => row.symbol);
    if (missingOriginalSymbols.length > originals.length * 0.05) {
      return response(409, { error: "Repair would lose too much original symbol coverage; original preserved", missing: missingOriginalSymbols });
    }
    // For a small number of unavailable names, retain their exact original
    // rows and report the partial repair rather than deleting or fabricating them.
  }
  const rowUpdate = repair
    ? `DO UPDATE SET security=EXCLUDED.security, sector=EXCLUDED.sector,
       sub_industry=EXCLUDED.sub_industry, market_cap=EXCLUDED.market_cap, is_sector=EXCLUDED.is_sector,
       positive_short=EXCLUDED.positive_short, positive_long=EXCLUDED.positive_long,
       negative_short=EXCLUDED.negative_short, negative_long=EXCLUDED.negative_long,
       buckets=EXCLUDED.buckets, current_price=EXCLUDED.current_price, return_1d=EXCLUDED.return_1d,
       return_1w=EXCLUDED.return_1w, return_1m=EXCLUDED.return_1m,
       distance_5d=EXCLUDED.distance_5d, distance_20d=EXCLUDED.distance_20d`
    : "DO NOTHING";
  const queries = [];
  if (repair) {
    // Keep the exact prior run and rows in the database before changing them.
    queries.push(sql(`CREATE TABLE IF NOT EXISTS signal_historical_repair_backups (
      universe TEXT NOT NULL, snapshot_at TIMESTAMPTZ NOT NULL,
      original_run JSONB NOT NULL, original_rows JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (universe, snapshot_at))`));
    queries.push(sql(`INSERT INTO signal_historical_repair_backups(universe,snapshot_at,original_run,original_rows)
      SELECT $1,r.snapshot_at,to_jsonb(r),(SELECT jsonb_agg(to_jsonb(s) ORDER BY s.symbol)
        FROM ${snapshots} s WHERE s.snapshot_at=r.snapshot_at)
      FROM ${runs} r WHERE r.snapshot_at=$2 ON CONFLICT DO NOTHING`, [universe, plan.snapshotAt]));
    // Keep the existing macro context unchanged; it was observed, not reconstructed.
  }
  const runKind = repair
    ? (missingOriginalSymbols.length ? "historical-repair-partial" : "historical-repair")
    : "historical-backfill";
  queries.push(sql(`INSERT INTO ${runs}(snapshot_at,source_as_of,run_kind) VALUES ($1,NOW(),$2)
    ON CONFLICT(snapshot_at) ${repair ? "DO UPDATE SET source_as_of=EXCLUDED.source_as_of, run_kind=EXCLUDED.run_kind" : "DO NOTHING"}`,
    [plan.snapshotAt, runKind]));
  queries.push(sql(`INSERT INTO ${snapshots} (
      snapshot_at,symbol,security,sector,sub_industry,market_cap,is_sector,
      positive_short,positive_long,negative_short,negative_long,buckets,current_price,
      return_1d,return_1w,return_1m,distance_5d,distance_20d)
    SELECT x.snapshot_at,x.symbol,x.security,x.sector,x.sub_industry,x.market_cap,x.is_sector,
      x.positive_short,x.positive_long,x.negative_short,x.negative_long,x.buckets,x.current_price,
      x.return_1d,x.return_1w,x.return_1m,x.distance_5d,x.distance_20d
    FROM jsonb_to_recordset($1::jsonb) AS x(snapshot_at TIMESTAMPTZ,symbol TEXT,security TEXT,sector TEXT,
      sub_industry TEXT,market_cap BIGINT,is_sector BOOLEAN,positive_short DOUBLE PRECISION,
      positive_long DOUBLE PRECISION,negative_short DOUBLE PRECISION,negative_long DOUBLE PRECISION,
      buckets JSONB,current_price DOUBLE PRECISION,return_1d DOUBLE PRECISION,return_1w DOUBLE PRECISION,
      return_1m DOUBLE PRECISION,distance_5d DOUBLE PRECISION,distance_20d DOUBLE PRECISION)
    ON CONFLICT(snapshot_at,symbol) ${rowUpdate}`, [JSON.stringify(records)]));
  await sql.transaction(queries);
  const [saved] = await sql(`SELECT count(*)::int AS count FROM ${snapshots} WHERE snapshot_at=$1`, [plan.snapshotAt]);
  return response(200, {
    success: true, snapshotAt: plan.snapshotAt, runKind, rowsSaved: Number(saved.count),
    ...(repair ? { missingOriginalSymbols } : {}),
  });
}
