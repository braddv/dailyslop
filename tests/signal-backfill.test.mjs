import test from "node:test";
import assert from "node:assert/strict";
import { backfillPlans, validateBackfillRows, handleSignalBackfill } from "../api/_lib/signal-backfill.js";
import { replayUniverse } from "../scripts/backfill-signals.mjs";

const plans = backfillPlans();
const dec3 = plans.find((p) => p.sessionDate === "2026-12-03");
const dec24 = plans.at(-1);

function fixtureRows(plan, size = 101) {
  return Array.from({ length: size }, (_, i) => ({
    snapshotAt: plan.snapshotAt, symbol: `S${i}`, security: `S${i}`, sector: "Technology",
    subIndustry: "Software", isSector: false, marketCap: 1000, currentPrice: 10 + i,
    positiveShort: 60, positiveLong: 65, negativeShort: 40, negativeLong: 35,
    buckets: ["leader"], return1d: 2, return1w: 2, return1m: 3, distance5d: 2, distance20d: 5,
  }));
}

test("approved window includes 38 trading dates only; Thanksgiving and Christmas are closed", () => {
  assert.equal(plans.length, 38);
  assert.equal(plans[0].sessionDate, "2026-11-02");
  assert.equal(dec24.snapshotAt, "2026-12-24T18:00:00.000Z");
  assert.equal(plans.find((p) => p.sessionDate === "2026-11-27").snapshotAt, "2026-11-27T18:00:00.000Z");
  assert(!plans.some((p) => p.sessionDate === "2026-11-26" || p.sessionDate === "2026-12-25"));
});

test("row validation rejects stale, duplicates, out-of-range scores and inadequate coverage", () => {
  const rows = fixtureRows(dec24);
  assert.equal(validateBackfillRows(rows, dec24, 101).length, 101);
  assert.throws(() => validateBackfillRows(fixtureRows(dec3), dec24, 101), /Invalid/);
  assert.throws(() => validateBackfillRows(rows.slice(0, 90), dec24, 101), /Insufficient/);
  assert.throws(() => validateBackfillRows([...rows, rows[0]], dec24, 101), /duplicated/);
  assert.throws(() => validateBackfillRows([{ ...rows[0], positiveLong: 101 }, ...rows.slice(1)], dec24, 101), /score/);
});

function harness({ existing = [], originals = [], auth = true } = {}) {
  const calls = { schema: 0, statements: [], transactions: [], finalized: [] };
  // Neon queries are lazy; validation and prechecks use await, writes use a transaction.
  const sql = (query, params = []) => ({
    query, params,
    then(resolve) {
      calls.statements.push({ query, params });
      if (query.includes("WHERE (snapshot_at AT TIME ZONE")) return Promise.resolve(resolve(existing));
      if (query.includes("SELECT symbol FROM")) return Promise.resolve(resolve(originals));
      if (query.includes("SELECT count(*)")) return Promise.resolve(resolve([{ count: 101 }]));
      return Promise.resolve(resolve([]));
    },
  });
  sql.transaction = async (queries) => { calls.transactions.push(queries); return []; };
  const invoke = (body, method = "POST") => handleSignalBackfill({ body, method }, {
    sql, universe: "qqq", authorized: () => auth,
    ensureSchemaReady: async () => { calls.schema++; },
    finalize: async (from) => { calls.finalized.push(from); return { outcomesRefreshed: true }; },
  });
  return { calls, invoke };
}

test("unauthorized, GET and out-of-window writes never touch SQL", async () => {
  const a = harness({ auth: false });
  assert.equal((await a.invoke({ action: "plan" })).status, 401);
  const b = harness();
  assert.equal((await b.invoke({ action: "plan" }, "GET")).status, 405);
  assert.equal((await b.invoke({ action: "write", snapshotAt: "2026-12-25T19:00:00.000Z" })).status, 400);
  for (const h of [a, b]) assert.equal(h.calls.schema, 0);
});

test("Dec 3 existing good session is preserved; missing date writes atomically with a reconstruction label", async () => {
  const existing = harness({ existing: [{ snapshot_at: dec3.snapshotAt, run_kind: "capture" }] });
  assert.equal((await existing.invoke({ action: "write", snapshotAt: dec3.snapshotAt })).body.skipped, true);
  assert.equal(existing.calls.transactions.length, 0);
  const missing = harness();
  const res = await missing.invoke({ action: "write", snapshotAt: dec3.snapshotAt, rows: fixtureRows(dec3) });
  assert.equal(res.body.runKind, "historical-backfill");
  assert.equal(missing.calls.transactions.length, 1);
  const [run, rows] = missing.calls.transactions[0];
  assert.deepEqual(run.params, [dec3.snapshotAt, "historical-backfill"]);
  assert.match(rows.query, /ON CONFLICT\(snapshot_at,symbol\) DO NOTHING/);
});

test("repair preserves original immutable backup and refuses insufficient original symbol coverage", async () => {
  const original = { snapshot_at: dec24.snapshotAt, run_kind: "capture" };
  const bad = harness({ existing: [original], originals: [{ symbol: "NOTINREPLAY" }] });
  assert.equal((await bad.invoke({ action: "write", snapshotAt: dec24.snapshotAt, rows: fixtureRows(dec24) })).status, 409);
  assert.equal(bad.calls.transactions.length, 0);
  const good = harness({ existing: [original], originals: [{ symbol: "S1" }] });
  const res = await good.invoke({ action: "write", snapshotAt: dec24.snapshotAt, rows: fixtureRows(dec24) });
  assert.equal(res.body.runKind, "historical-repair");
  const [, backup, run, rows] = good.calls.transactions[0];
  assert.match(backup.query, /jsonb_agg\(to_jsonb\(s\)/);
  assert.match(backup.query, /ON CONFLICT DO NOTHING/);
  assert.match(run.query, /DO UPDATE/);
  assert.match(rows.query, /DO UPDATE/);
  const partial = harness({ existing: [original], originals: [
    ...fixtureRows(dec24).map((row) => ({ symbol: row.symbol })), { symbol: "UNAVAILABLE" },
  ] });
  const partialResult = await partial.invoke({ action: "write", snapshotAt: dec24.snapshotAt, rows: fixtureRows(dec24) });
  assert.equal(partialResult.body.runKind, "historical-repair-partial");
  assert.deepEqual(partialResult.body.missingOriginalSymbols, ["UNAVAILABLE"]);
  assert.match(partial.calls.transactions[0][1].query, /ON CONFLICT DO NOTHING/);
  const retry = harness({ existing: [{ ...original, run_kind: "historical-repair" }] });
  assert.equal((await retry.invoke({ action: "write", snapshotAt: dec24.snapshotAt })).body.skipped, true);
  assert.equal(retry.calls.transactions.length, 0);
});

test("prior and finalize are explicitly date bounded", async () => {
  const h = harness();
  await h.invoke({ action: "prior", snapshotAt: dec24.snapshotAt });
  assert.match(h.calls.statements[0].query, /WHERE snapshot_at < \$1/);
  assert.deepEqual(h.calls.statements[0].params, [dec24.priorBefore]);
  await h.invoke({ action: "finalize" });
  assert.match(h.calls.statements[1].query, /o.snapshot_at >= \$1/);
  assert.deepEqual(h.calls.finalized, [plans[0].priorBefore]);
});

test("historical replay discards post-cutoff bars and capitalizations, and refuses stale prices", () => {
  const config = { stocks: Array.from({ length: 12 }, (_, i) => ({
    symbol: `S${i}`, security: `Stock ${i}`, marketCap: 999999999, sector: "Technology",
  })), benchmarks: [] };
  const points = (count, step, slope) => Array.from({ length: count }, (_, i) =>
    [dec24.cutoff - (count - 1 - i) * step, 100 + slope * i]);
  const source = new Map(config.stocks.map((stock, i) => [stock.symbol, {
    replayDay15m: points(52, 900, (i - 5) * .08),
    replayWeekHourly: points(100, 3600, (i - 5) * .08),
    replayDaily: points(190, 86400, (i - 5) * .08),
  }]));
  const base = replayUniverse(config, source, dec24, []);
  assert(base.every((row) => row.marketCap === null));
  const future = new Map([...source].map(([symbol, data]) => [symbol, {
    replayDay15m: [...data.replayDay15m, [dec24.cutoff + 900, 10000]],
    replayWeekHourly: [...data.replayWeekHourly, [dec24.cutoff + 3600, 10000]],
    replayDaily: [...data.replayDaily, [dec24.cutoff + 86400, 10000]],
  }]));
  assert.deepEqual(replayUniverse(config, future, dec24, []), base);
  const stale = new Map([...source].map(([symbol, data]) =>
    [symbol, { ...data, replayDay15m: data.replayDay15m.slice(0, -1) }]));
  assert.throws(() => replayUniverse(config, stale, dec24, []), /Missing current-session/);
});
