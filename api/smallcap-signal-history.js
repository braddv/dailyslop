import { withCaptureLease } from "./_lib/capture-lease.js";
import qqqHistoryHandler from "./_lib/qqq-signal-history.js";
import { neon } from "@neondatabase/serverless";
import { buildSignalSnapshot } from "./_lib/signals.js";
import { dailyCapturePlan, requireCurrentCaptureCutoff } from "./_lib/capture-session.js";
import { handleSignalBackfill } from "./_lib/signal-backfill.js";

const sql = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;
const OUTCOME_RESULT_LIMIT = 5000;
const OUTCOME_MATERIALIZATION_VERSION = 3;
let schemaPromise = null;

async function ensureSchema() {
  await sql`
    CREATE TABLE IF NOT EXISTS smallcap_signal_runs (
      snapshot_at TIMESTAMPTZ PRIMARY KEY,
      source_as_of TIMESTAMPTZ,
      run_kind TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS smallcap_signal_snapshots (
      snapshot_at TIMESTAMPTZ NOT NULL REFERENCES smallcap_signal_runs(snapshot_at) ON DELETE CASCADE,
      symbol TEXT NOT NULL,
      security TEXT,
      sector TEXT,
      sub_industry TEXT,
      market_cap BIGINT,
      is_sector BOOLEAN NOT NULL DEFAULT FALSE,
      positive_short DOUBLE PRECISION NOT NULL,
      positive_long DOUBLE PRECISION NOT NULL,
      negative_short DOUBLE PRECISION NOT NULL,
      negative_long DOUBLE PRECISION NOT NULL DEFAULT 0,
      buckets JSONB NOT NULL DEFAULT '[]'::jsonb,
      current_price DOUBLE PRECISION,
      return_1d DOUBLE PRECISION,
      return_1w DOUBLE PRECISION,
      return_1m DOUBLE PRECISION,
      distance_5d DOUBLE PRECISION,
      distance_20d DOUBLE PRECISION,
      PRIMARY KEY (snapshot_at, symbol)
    )
  `;
  await sql`
    ALTER TABLE smallcap_signal_snapshots
    ADD COLUMN IF NOT EXISTS negative_long DOUBLE PRECISION NOT NULL DEFAULT 0
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS smallcap_signal_snapshots_symbol_time_idx
    ON smallcap_signal_snapshots (symbol, snapshot_at DESC)
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS smallcap_signal_snapshots_sector_time_idx
    ON smallcap_signal_snapshots (sector, snapshot_at DESC)
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS smallcap_signal_outcomes (
      snapshot_at TIMESTAMPTZ NOT NULL,
      symbol TEXT NOT NULL,
      signal_type TEXT NOT NULL,
      security TEXT,
      sector TEXT,
      sub_industry TEXT,
      is_sector BOOLEAN NOT NULL DEFAULT FALSE,
      entry_price DOUBLE PRECISION,
      outcome_1_at TIMESTAMPTZ,
      outcome_1_price DOUBLE PRECISION,
      one_session_return DOUBLE PRECISION,
      outcome_3_at TIMESTAMPTZ,
      outcome_3_price DOUBLE PRECISION,
      three_session_return DOUBLE PRECISION,
      outcome_5_at TIMESTAMPTZ,
      outcome_5_price DOUBLE PRECISION,
      five_session_return DOUBLE PRECISION,
      outcome_10_at TIMESTAMPTZ,
      outcome_10_price DOUBLE PRECISION,
      ten_session_return DOUBLE PRECISION,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (snapshot_at, symbol, signal_type)
    )
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS smallcap_signal_outcomes_type_time_idx
    ON smallcap_signal_outcomes (signal_type, snapshot_at DESC)
  `;
  await sql`
    ALTER TABLE smallcap_signal_outcomes
    ADD COLUMN IF NOT EXISTS outcome_10_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS outcome_10_price DOUBLE PRECISION,
    ADD COLUMN IF NOT EXISTS ten_session_return DOUBLE PRECISION
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS smallcap_signal_outcome_state (
      id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
      last_snapshot_at TIMESTAMPTZ,
      materialization_version INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    ALTER TABLE smallcap_signal_outcome_state
    ADD COLUMN IF NOT EXISTS materialization_version INTEGER NOT NULL DEFAULT 0
  `;
  await sql`
    DELETE FROM smallcap_signal_runs r
    WHERE NOT EXISTS (
      SELECT 1 FROM smallcap_signal_snapshots s WHERE s.snapshot_at = r.snapshot_at
    )
  `;
}

function ensureSchemaReady() {
  if (!schemaPromise) {
    schemaPromise = ensureSchema().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

async function refreshSignalOutcomes(force = false) {
  const [latest] = await sql`
    SELECT MAX(snapshot_at) AS snapshot_at
    FROM smallcap_signal_snapshots
  `;
  if (!latest?.snapshot_at) return { refreshed: false, snapshotAt: null };
  const [state] = await sql`
    SELECT last_snapshot_at, materialization_version
    FROM smallcap_signal_outcome_state
    WHERE id = TRUE
  `;
  if (
    !force &&
    state?.last_snapshot_at &&
    Number(state.materialization_version) === OUTCOME_MATERIALIZATION_VERSION &&
    new Date(state.last_snapshot_at).getTime() === new Date(latest.snapshot_at).getTime()
  ) {
    return { refreshed: false, snapshotAt: latest.snapshot_at };
  }
  await sql`
    INSERT INTO smallcap_signal_outcomes (
      snapshot_at, symbol, signal_type, security, sector, sub_industry, is_sector,
      entry_price, outcome_1_at, outcome_1_price, one_session_return,
      outcome_3_at, outcome_3_price, three_session_return,
      outcome_5_at, outcome_5_price, five_session_return,
      outcome_10_at, outcome_10_price, ten_session_return, updated_at
    )
    WITH ordered AS (
      SELECT
        s.snapshot_at,
        s.symbol,
        s.security,
        s.sector,
        s.sub_industry,
        s.is_sector,
        s.buckets,
        s.current_price,
        LAG(s.buckets) OVER (
          PARTITION BY s.symbol
          ORDER BY s.snapshot_at
        ) AS previous_buckets,
        LEAD(s.snapshot_at, 1) OVER (
          PARTITION BY s.symbol
          ORDER BY s.snapshot_at
        ) AS outcome_1_at,
        LEAD(s.current_price, 1) OVER (
          PARTITION BY s.symbol
          ORDER BY s.snapshot_at
        ) AS outcome_1_price,
        LEAD(s.snapshot_at, 3) OVER (
          PARTITION BY s.symbol
          ORDER BY s.snapshot_at
        ) AS outcome_3_at,
        LEAD(s.current_price, 3) OVER (
          PARTITION BY s.symbol
          ORDER BY s.snapshot_at
        ) AS outcome_3_price,
        LEAD(s.snapshot_at, 5) OVER (
          PARTITION BY s.symbol
          ORDER BY s.snapshot_at
        ) AS outcome_5_at,
        LEAD(s.current_price, 5) OVER (
          PARTITION BY s.symbol
          ORDER BY s.snapshot_at
        ) AS outcome_5_price,
        LEAD(s.snapshot_at, 10) OVER (
          PARTITION BY s.symbol
          ORDER BY s.snapshot_at
        ) AS outcome_10_at,
        LEAD(s.current_price, 10) OVER (
          PARTITION BY s.symbol
          ORDER BY s.snapshot_at
        ) AS outcome_10_price
      FROM smallcap_signal_snapshots s
    ),
    events AS (
      SELECT
        o.*,
        signal.signal_type
      FROM ordered o
      CROSS JOIN LATERAL (
        VALUES
          ('pullback'),
          ('acceleration'),
          ('leader'),
          ('breakdown'),
          ('bounce'),
          ('weakness'),
          ('laggard'),
          ('breakout')
      ) AS signal(signal_type)
      WHERE
        o.previous_buckets IS NOT NULL
        AND o.buckets ? signal.signal_type
        AND NOT (o.previous_buckets ? signal.signal_type)
    )
    SELECT
      e.snapshot_at,
      e.symbol,
      e.signal_type,
      e.security,
      e.sector,
      e.sub_industry,
      e.is_sector,
      e.current_price,
      e.outcome_1_at,
      e.outcome_1_price,
      CASE
        WHEN e.current_price > 0 AND e.outcome_1_price IS NOT NULL
        THEN ((e.outcome_1_price / e.current_price) - 1) * 100
        ELSE NULL
      END,
      e.outcome_3_at,
      e.outcome_3_price,
      CASE
        WHEN e.current_price > 0 AND e.outcome_3_price IS NOT NULL
        THEN ((e.outcome_3_price / e.current_price) - 1) * 100
        ELSE NULL
      END,
      e.outcome_5_at,
      e.outcome_5_price,
      CASE
        WHEN e.current_price > 0 AND e.outcome_5_price IS NOT NULL
        THEN ((e.outcome_5_price / e.current_price) - 1) * 100
        ELSE NULL
      END,
      e.outcome_10_at,
      e.outcome_10_price,
      CASE
        WHEN e.current_price > 0 AND e.outcome_10_price IS NOT NULL
        THEN ((e.outcome_10_price / e.current_price) - 1) * 100
        ELSE NULL
      END,
      NOW()
    FROM events e
    ON CONFLICT (snapshot_at, symbol, signal_type)
    DO UPDATE SET
      security = EXCLUDED.security,
      sector = EXCLUDED.sector,
      sub_industry = EXCLUDED.sub_industry,
      is_sector = EXCLUDED.is_sector,
      entry_price = EXCLUDED.entry_price,
      outcome_1_at = EXCLUDED.outcome_1_at,
      outcome_1_price = EXCLUDED.outcome_1_price,
      one_session_return = EXCLUDED.one_session_return,
      outcome_3_at = EXCLUDED.outcome_3_at,
      outcome_3_price = EXCLUDED.outcome_3_price,
      three_session_return = EXCLUDED.three_session_return,
      outcome_5_at = EXCLUDED.outcome_5_at,
      outcome_5_price = EXCLUDED.outcome_5_price,
      five_session_return = EXCLUDED.five_session_return,
      outcome_10_at = EXCLUDED.outcome_10_at,
      outcome_10_price = EXCLUDED.outcome_10_price,
      ten_session_return = EXCLUDED.ten_session_return,
      updated_at = NOW()
  `;
  await sql`
    INSERT INTO smallcap_signal_outcome_state (
      id, last_snapshot_at, materialization_version, updated_at
    )
    VALUES (
      TRUE, ${latest.snapshot_at}, ${OUTCOME_MATERIALIZATION_VERSION}, NOW()
    )
    ON CONFLICT (id)
    DO UPDATE SET
      last_snapshot_at = EXCLUDED.last_snapshot_at,
      materialization_version = EXCLUDED.materialization_version,
      updated_at = NOW()
  `;
  return { refreshed: true, snapshotAt: latest.snapshot_at };
}

function storedRows(rows) {
  return rows.map((row) => ({
    snapshot_at: row.snapshotAt,
    symbol: row.symbol,
    security: row.security || null,
    sector: row.sector || null,
    sub_industry: row.subIndustry || null,
    market_cap: Number.isFinite(Number(row.marketCap)) ? Math.round(Number(row.marketCap)) : null,
    is_sector: row.isSector,
    positive_short: row.positiveShort,
    positive_long: row.positiveLong,
    negative_short: row.negativeShort,
    negative_long: row.negativeLong,
    buckets: row.buckets,
    current_price: row.currentPrice,
    return_1d: row.return1d,
    return_1w: row.return1w,
    return_1m: row.return1m,
    distance_5d: row.distance5d,
    distance_20d: row.distance20d,
  }));
}

async function persistSnapshot(rows, sourceAsOf, kind) {
  if (!rows.length) return;
  const snapshotAt = rows[0].snapshotAt;
  await sql`
    INSERT INTO smallcap_signal_runs (snapshot_at, source_as_of, run_kind)
    VALUES (${snapshotAt}, ${sourceAsOf}, ${kind})
    ON CONFLICT (snapshot_at)
    DO UPDATE SET source_as_of = EXCLUDED.source_as_of, run_kind = EXCLUDED.run_kind
  `;
  const records = JSON.stringify(storedRows(rows));
  await sql`
    INSERT INTO smallcap_signal_snapshots (
      snapshot_at, symbol, security, sector, sub_industry, market_cap, is_sector,
      positive_short, positive_long, negative_short, negative_long, buckets, current_price,
      return_1d, return_1w, return_1m, distance_5d, distance_20d
    )
    SELECT
      x.snapshot_at, x.symbol, x.security, x.sector, x.sub_industry, x.market_cap,
      x.is_sector, x.positive_short, x.positive_long, x.negative_short, x.negative_long, x.buckets,
      x.current_price, x.return_1d, x.return_1w, x.return_1m, x.distance_5d,
      x.distance_20d
    FROM jsonb_to_recordset(${records}::jsonb) AS x(
      snapshot_at TIMESTAMPTZ,
      symbol TEXT,
      security TEXT,
      sector TEXT,
      sub_industry TEXT,
      market_cap BIGINT,
      is_sector BOOLEAN,
      positive_short DOUBLE PRECISION,
      positive_long DOUBLE PRECISION,
      negative_short DOUBLE PRECISION,
      negative_long DOUBLE PRECISION,
      buckets JSONB,
      current_price DOUBLE PRECISION,
      return_1d DOUBLE PRECISION,
      return_1w DOUBLE PRECISION,
      return_1m DOUBLE PRECISION,
      distance_5d DOUBLE PRECISION,
      distance_20d DOUBLE PRECISION
    )
    ON CONFLICT (snapshot_at, symbol)
    DO UPDATE SET
      positive_short = EXCLUDED.positive_short,
      positive_long = EXCLUDED.positive_long,
      negative_short = EXCLUDED.negative_short,
      negative_long = EXCLUDED.negative_long,
      buckets = EXCLUDED.buckets,
      current_price = EXCLUDED.current_price,
      return_1d = EXCLUDED.return_1d,
      return_1w = EXCLUDED.return_1w,
      return_1m = EXCLUDED.return_1m,
      distance_5d = EXCLUDED.distance_5d,
      distance_20d = EXCLUDED.distance_20d
  `;
}

function requestOrigin(req) {
  // Vercel cron can arrive via a deployment hostname protected from
  // server-to-server fetches. Use the same public production origin as GitHub.
  if (process.env.VERCEL_ENV === "production") return "https://dailyslop.ai";
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const protocol = req.headers["x-forwarded-proto"] || (String(host).includes("localhost") ? "http" : "https");
  return `${protocol}://${host}`;
}

async function fetchMarketPayload(req, refresh) {
  const response = await fetch(`${requestOrigin(req)}/api/smallcaps${refresh ? "?refresh=true" : ""}`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Market data refresh failed with ${response.status}`);
  return response.json();
}

function authorized(req) {
  if (!process.env.VERCEL || process.env.VERCEL_ENV === "development") return true;
  return Boolean(process.env.CRON_SECRET) &&
    req.headers.authorization === `Bearer ${process.env.CRON_SECRET}`;
}

async function priorSnapshotsBefore(snapshotAt, limit = 5) {
  const rows = await sql`
    WITH recent AS (
      SELECT snapshot_at
      FROM smallcap_signal_runs
      WHERE snapshot_at < ${snapshotAt}
      ORDER BY snapshot_at DESC
      LIMIT ${limit}
    )
    SELECT s.snapshot_at, s.symbol, s.positive_short, s.positive_long, s.negative_short, s.negative_long
    FROM smallcap_signal_snapshots s
    JOIN recent r USING (snapshot_at)
    ORDER BY s.snapshot_at ASC
  `;
  const grouped = new Map();
  rows.forEach((row) => {
    const key = new Date(row.snapshot_at).toISOString();
    if (!grouped.has(key)) grouped.set(key, new Map());
    grouped.get(key).set(row.symbol, {
      positiveShort: Number(row.positive_short),
      positiveLong: Number(row.positive_long),
      negativeShort: Number(row.negative_short),
      negativeLong: Number(row.negative_long),
    });
  });
  return [...grouped.values()];
}

async function capture(req) {
  if (!authorized(req)) return { status: 401, body: { error: "Unauthorized" } };
  const plan = dailyCapturePlan();
  if (plan.skipReason) {
    return { status: 200, body: { skipped: true, reason: plan.skipReason } };
  }
  return withCaptureLease({
    sql, universe: "smallcap", plan, ensureSchemaReady,
    countRows: async (snapshotAt) => {
      const [row] = await sql`SELECT COUNT(*) AS count FROM smallcap_signal_snapshots WHERE snapshot_at = ${snapshotAt}`;
      return Number(row?.count || 0);
    },
    repairDerived: async () => {
      await refreshSignalOutcomes(true);
    },
    run: () => captureNewSnapshot(req, plan),
  });
}

async function captureNewSnapshot(req, plan) {
  const payload = await fetchMarketPayload(req, true);
  const cutoffs = [requireCurrentCaptureCutoff(payload, plan)];
  const prior = await priorSnapshotsBefore(plan.priorBefore);
  let saved = 0;
  for (const cutoff of cutoffs) {
    const result = buildSignalSnapshot(payload, cutoff, prior);
    await persistSnapshot(result.rows, payload.asOf, "capture");
    prior.push(result.snapshot);
    if (prior.length > 5) prior.shift();
    saved += result.rows.length;
  }
  const outcomes = await refreshSignalOutcomes(true);
  return {
    status: 200,
    body: {
      success: true,
      mode: "capture",
      sessions: cutoffs.map((cutoff) => new Date(cutoff * 1000).toISOString()),
      rowsSaved: saved,
      outcomesRefreshed: outcomes.refreshed,
    },
  };
}

async function history(req) {
  const limit = Math.min(30, Math.max(1, Number(req.query?.limit) || 10));
  const includeOutcomes = String(req.query?.includeOutcomes || "").toLowerCase() === "true";
  const compact = String(req.query?.compact || "").toLowerCase() === "true";
  const rows = compact
    ? await sql`
        WITH recent AS (
          SELECT snapshot_at
          FROM smallcap_signal_runs
          ORDER BY snapshot_at DESC
          LIMIT ${limit}
        )
        SELECT
          s.snapshot_at, s.symbol, s.is_sector, s.positive_short, s.positive_long,
          s.negative_short, s.negative_long
        FROM smallcap_signal_snapshots s
        JOIN recent r USING (snapshot_at)
        ORDER BY s.snapshot_at DESC, s.symbol ASC
      `
    : await sql`
        WITH recent AS (
          SELECT snapshot_at, source_as_of, run_kind
          FROM smallcap_signal_runs
          ORDER BY snapshot_at DESC
          LIMIT ${limit}
        )
        SELECT
          s.snapshot_at, r.source_as_of, r.run_kind, s.symbol, s.security, s.sector,
          s.sub_industry, s.market_cap, s.is_sector, s.positive_short, s.positive_long,
          s.negative_short, s.negative_long, s.buckets, s.current_price, s.return_1d, s.return_1w,
          s.return_1m, s.distance_5d, s.distance_20d
        FROM smallcap_signal_snapshots s
        JOIN recent r USING (snapshot_at)
        ORDER BY s.snapshot_at DESC, s.symbol ASC
      `;
  const response = {
    sessions: [...new Set(rows.map((row) => new Date(row.snapshot_at).toISOString()))],
    rows,
  };
  if (!includeOutcomes) return response;
  await refreshSignalOutcomes();
  const [outcomeCount] = await sql`
    SELECT COUNT(*)::int AS total
    FROM smallcap_signal_outcomes
  `;
  const outcomes = await sql`
    SELECT
      snapshot_at, symbol, security, sector, sub_industry, is_sector, entry_price,
      outcome_1_at, outcome_1_price, one_session_return,
      outcome_3_at, outcome_3_price, three_session_return,
      outcome_5_at, outcome_5_price, five_session_return,
      outcome_10_at, outcome_10_price, ten_session_return, signal_type
    FROM smallcap_signal_outcomes
    ORDER BY snapshot_at DESC, symbol ASC
    LIMIT ${OUTCOME_RESULT_LIMIT}
  `;
  const outcomeTotal = Number(outcomeCount?.total) || 0;
  return {
    ...response,
    outcomes,
    outcomeTotal,
    outcomesTruncated: outcomes.length < outcomeTotal,
  };
}

export default async function handler(req, res) {
  if (String(req.query?.universe || "").toLowerCase() === "qqq") return qqqHistoryHandler(req, res);
  res.setHeader("Cache-Control", "no-store, max-age=0");
  if (!sql) {
    return res.status(503).json({ error: "DATABASE_URL is not configured" });
  }
  try {
    const mode = String(req.query?.mode || "").toLowerCase();
    if (mode === "historical-backfill") {
      const result = await handleSignalBackfill(req, {
        sql, universe: "smallcap", authorized, ensureSchemaReady,
        finalize: async () => {
          const outcomes = await refreshSignalOutcomes(true);
          return { outcomesRefreshed: outcomes.refreshed };
        },
      });
      return res.status(result.status).json(result.body);
    }
    if (mode === "capture") {
      const result = await capture(req);
      return res.status(result.status).json(result.body);
    }
    await ensureSchemaReady();
    if (req.method !== "GET") return res.status(405).json({ error: "Method Not Allowed" });
    return res.status(200).json(await history(req));
  } catch (error) {
    console.error("Signal history error:", error);
    return res.status(500).json({ error: error.message });
  }
}
