import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { dailyCapturePlan, requireCurrentCaptureCutoff } from "../api/_lib/capture-session.js";
import { withCaptureLease } from "../api/_lib/capture-lease.js";
import { buildSignalSnapshot } from "../api/_lib/signals.js";

const seconds = (iso) => Date.parse(iso) / 1000;
const planAt = (iso) => dailyCapturePlan(new Date(iso));
const cutoffISO = (plan) => new Date(plan.cutoff * 1000).toISOString();

test("regular, late, DST and early-close captures have one stable session cutoff", () => {
  for (const [now, expected, start] of [
    ["2026-12-23T19:15:00Z", "2026-12-23T19:00:00.000Z", "2026-12-23T05:00:00.000Z"],
    ["2026-12-23T23:55:00Z", "2026-12-23T19:00:00.000Z", "2026-12-23T05:00:00.000Z"],
    ["2026-08-10T18:15:00Z", "2026-08-10T18:00:00.000Z", "2026-08-10T04:00:00.000Z"],
    ["2026-12-24T22:27:00Z", "2026-12-24T18:00:00.000Z", "2026-12-24T05:00:00.000Z"],
    ["2026-11-27T22:27:00Z", "2026-11-27T18:00:00.000Z", "2026-11-27T05:00:00.000Z"],
    ["2028-07-03T18:15:00Z", "2028-07-03T17:00:00.000Z", "2028-07-03T04:00:00.000Z"],
  ]) {
    const plan = planAt(now);
    assert.equal(cutoffISO(plan), expected, now);
    assert.equal(plan.priorBefore, start, now);
  }
  assert.match(planAt("2026-12-23T18:15:00Z").skipReason, /Before/);
  assert.match(planAt("2026-08-10T01:00:00Z").skipReason, /closed/); // Sun ET
});

test("exchange holidays, including observed holidays, never schedule a capture", () => {
  for (const day of [
    "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03",
    "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07",
    "2026-11-26", "2026-12-25", "2026-12-26",
    "2027-01-01", "2027-06-18", "2027-07-05", "2027-12-24",
    "2028-01-17", "2028-04-14", "2028-06-19",
  ]) assert.match(planAt(`${day}T22:00:00Z`).skipReason, /closed/, day);
  // Unlike most observed holidays, NYSE does not close Dec 31 when Jan 1
  // falls on Saturday (2028).
  assert.equal(cutoffISO(planAt("2027-12-31T22:00:00Z")), "2027-12-31T19:00:00.000Z");
});

function points(count, end, spacing, slope) {
  return Array.from({ length: count }, (_, i) => [end - (count - 1 - i) * spacing, 100 + slope * i]);
}

function payloadAt(cutoff) {
  return {
    asOf: new Date((cutoff + 3600) * 1000).toISOString(),
    stocks: Array.from({ length: 12 }, (_, i) => {
      const slope = (i - 5) * 0.08 || 0.03;
      return {
        symbol: `S${i}`, security: `S${i}`, sector: "Information Technology",
        subIndustry: "Software", marketCap: 1000 + i,
        replayDay15m: points(52, cutoff, 900, slope),
        replayWeekHourly: points(100, cutoff, 3600, slope),
        replayDaily: points(190, cutoff, 86400, slope),
      };
    }),
    benchmarks: [],
  };
}

test("cutoff uses an actual finite bar at the intended time, never a prior day or partial window", () => {
  const plan = planAt("2026-12-24T22:27:00Z");
  assert.equal(requireCurrentCaptureCutoff(payloadAt(plan.cutoff), plan), plan.cutoff);
  assert.equal(requireCurrentCaptureCutoff(payloadAt(plan.cutoff + 900), plan), plan.cutoff);
  assert.throws(() => requireCurrentCaptureCutoff(payloadAt(plan.cutoff - 86400), plan), /Missing current-session/);
  assert.throws(() => requireCurrentCaptureCutoff(payloadAt(plan.cutoff - 900), plan), /Missing current-session/);
  const nullBar = payloadAt(plan.cutoff);
  for (const stock of nullBar.stocks) stock.replayDay15m.at(-1)[1] = null;
  assert.throws(() => requireCurrentCaptureCutoff(nullBar, plan), /Missing current-session/);
  // A stale longest series cannot suppress a valid bar in another stock.
  const payload = payloadAt(plan.cutoff);
  payload.stocks.unshift({ replayDay15m: points(150, plan.cutoff - 86400, 900, 0.1) });
  assert.equal(requireCurrentCaptureCutoff(payload, plan), plan.cutoff);
});

// Run the real API capture entry points in a VM, substituting only imports
// and external SQL/fetch boundaries. No network, credentials or real database.
function readHandler(path, bindings) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8")
    .replace(/^import [\s\S]*? from "[^"]+";\r?\n/gm, "")
    .replace("export default async function handler", "async function handler");
  return vm.runInNewContext(source + "\nhandler;", bindings, { filename: path });
}

function harness(universe, now, payload, priorRows = [], { failAfterSave = false } = {}) {
  const calls = { queries: [], fetches: [], saved: [] };
  let stored = [...priorRows];
  const leases = new Map();
  const sql = async (strings, ...params) => {
    const query = strings.join("?").replace(/\s+/g, " ").trim();
    calls.queries.push({ query, params });
    if (/^INSERT INTO daily_signal_capture_leases/.test(query)) {
      const [universe, snapshotAt, token] = params;
      const key = universe + snapshotAt;
      if (leases.has(key)) return [];
      leases.set(key, { token, completed_at: null });
      return [{ lease_token: token }];
    }
    if (/^SELECT completed_at FROM daily_signal_capture_leases/.test(query)) {
      return [leases.get(params[0] + params[1])].filter(Boolean);
    }
    if (/^UPDATE daily_signal_capture_leases/.test(query)) {
      leases.get(params[0] + params[1]).completed_at = now;
      return [];
    }
    if (/^DELETE FROM daily_signal_capture_leases/.test(query)) {
      leases.delete(params[0] + params[1]);
      return [];
    }
    if (/^SELECT COUNT\(\*\) AS count FROM .*signal_snapshots WHERE snapshot_at =/.test(query)) {
      return [{ count: stored.filter((row) => row.snapshot_at === params[0]).length }];
    }

    if (/^WITH recent AS \( SELECT snapshot_at FROM .*_?signal_runs/.test(query)
        && query.includes("JOIN recent r USING (snapshot_at)") &&
        query.includes("s.positive_short")) {
      assert.match(query, /WHERE snapshot_at < \?/);
      const before = params[0];
      return stored.filter((row) => row.snapshot_at < before)
        .sort((a, b) => a.snapshot_at.localeCompare(b.snapshot_at));
    }
    if (failAfterSave && calls.saved.length && query.startsWith("SELECT MAX(snapshot_at) AS snapshot_at")) {
      failAfterSave = false;
      throw new Error("Injected outcome refresh failure");
    }
    if (/^INSERT INTO .*signal_snapshots/.test(query)) {
      const rows = JSON.parse(params[0]);
      calls.saved.push(rows);
      stored = stored.filter((row) => !rows.some((r) =>
        r.snapshot_at === row.snapshot_at && r.symbol === row.symbol)).concat(rows);
    }
    return []; // schema/outcome queries are no-op fixtures, never real writes
  };
  sql.transaction = async (queries) => Promise.all(queries);
  const bindings = {
    neon: () => sql,
    dailyCapturePlan: () => planAt(now),
    requireCurrentCaptureCutoff, buildSignalSnapshot, withCaptureLease,
    process: { env: { DATABASE_URL: "mock", VERCEL: "1", VERCEL_ENV: "production", CRON_SECRET: "test" } },
    console: { error() {} },
    fetch: async (url) => {
      calls.fetches.push(url);
      if (url.includes("/api/intermarket")) return { ok: false, status: 503 };
      return { ok: true, json: async () => payload };
    },
  };
  let handler;
  if (universe === "qqq") {
    const qqqHistoryHandler = readHandler("../api/_lib/qqq-signal-history.js", bindings);
    handler = readHandler("../api/smallcap-signal-history.js", { ...bindings, qqqHistoryHandler });
  } else {
    handler = readHandler(
      universe === "smallcap" ? "../api/smallcap-signal-history.js" : "../api/signal-history.js",
      bindings
    );
  }
  const invoke = async (authorization = "Bearer test") => {
    const res = {
      setHeader() {},
      status(code) { this.code = code; return this; },
      json(body) { this.body = JSON.parse(JSON.stringify(body)); return this; },
    };
    await handler({
      method: "GET", query: { mode: "capture", ...(universe === "qqq" ? { universe } : {}) },
      headers: { host: "localhost", authorization },
    }, res);
    return res;
  };
  return { calls, invoke };
}

for (const universe of ["sp500", "qqq", "smallcap"]) {
  test(`${universe}: holiday and pre-window routes skip without fetching or touching SQL`, async () => {
    for (const now of ["2026-12-25T22:26:00Z", "2026-12-24T18:15:00Z"]) {
      const { calls, invoke } = harness(universe, now, payloadAt(seconds("2026-12-24T18:00:00Z")));
      const res = await invoke();
      assert.equal(res.code, 200);
      assert.equal(res.body.skipped, true);
      assert.equal(calls.queries.length, 0);
      assert.equal(calls.fetches.length, 0);
    }
  });

  test(`${universe}: stale or incomplete same-day data never writes a signal snapshot`, async () => {
    const now = "2026-12-28T22:26:00Z";
    for (const cutoff of ["2026-12-24T18:00:00Z", "2026-12-28T18:45:00Z"]) {
      const { calls, invoke } = harness(universe, now, payloadAt(seconds(cutoff)));
      const res = await invoke();
      assert.equal(res.code, 500);
      assert.match(res.body.error, /Missing current-session capture bar/);
      assert.equal(calls.saved.length, 0);
      assert.ok(calls.queries.some(({ query }) => query.startsWith("DELETE FROM daily_signal_capture_leases")));
    }
  });

  test(`${universe}: a late regular-session capture still writes the 2 p.m. Eastern cutoff`, async () => {
    const now = "2026-12-28T22:26:00Z";
    const plan = planAt(now);
    const { calls, invoke } = harness(universe, now, payloadAt(plan.cutoff + 900));
    const res = await invoke();
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.sessions, ["2026-12-28T19:00:00.000Z"]);
    assert.equal(calls.saved.length, 1);
  });

  test(`${universe}: late early-close capture saves once and same-session retry skips`, async () => {
    const now = "2026-12-24T22:27:00Z";
    const plan = planAt(now);
    const priorRows = ["2026-12-22T19:00:00.000Z", "2026-12-23T19:00:00.000Z", "2026-12-24T17:45:00.000Z"]
      .flatMap((date, i) => Array.from({ length: 12 }, (_, j) => ({
        snapshot_at: date, symbol: `S${j}`, positive_short: i === 2 ? 90 : 40,
        positive_long: i === 2 ? 90 : 40, negative_short: 0, negative_long: 0,
      })));
    const { calls, invoke } = harness(universe, now, payloadAt(plan.cutoff), priorRows);
    const first = await invoke();
    const retry = await invoke();
    for (const res of [first, retry]) {
      assert.equal(res.code, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.sessions, ["2026-12-24T18:00:00.000Z"]);
    }
    assert.equal(first.body.rowsSaved, 12);
    assert.equal(retry.body.rowsSaved, 0);
    assert.equal(retry.body.existingRows, 12);
    assert.equal(retry.body.skipped, true);
    assert.equal(calls.saved.length, 1);
    const priorQueries = calls.queries.filter(({ query }) => query.includes("WHERE snapshot_at < ?"));
    assert.equal(priorQueries.length, 1);
    assert.ok(priorQueries.every(({ params }) => params[0] === "2026-12-24T05:00:00.000Z"));
  });
}

for (const universe of ["sp500", "qqq", "smallcap"]) {
  test(`${universe}: concurrent triggers cannot both write; retry confirms saved count`, async () => {
    const now = "2026-12-28T21:23:00Z";
    const plan = planAt(now);
    const { invoke, calls } = harness(universe, now, payloadAt(plan.cutoff));
    const [a,b] = await Promise.all([invoke(), invoke()]);
    assert.deepEqual([a.code,b.code].sort(), [200,409]);
    assert.equal(calls.saved.length, 1);
    const retry = await invoke();
    assert.equal(retry.body.existingRows, 12);
    assert.equal(calls.saved.length, 1);
  });

  test(`${universe}: existing snapshot without lease is preserved without fetching live prices`, async () => {
    const now = "2026-12-28T21:23:00Z";
    const plan = planAt(now);
    const priorRows = [{ snapshot_at: cutoffISO(plan), symbol: "OLD" }];
    const { invoke, calls } = harness(universe, now, payloadAt(plan.cutoff), priorRows);
    const res = await invoke();
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.equal(res.body.existingRows, 1);
    assert.equal(calls.saved.length, 0);
    assert.equal(calls.fetches.length, 0);
  });
}

test("Vercel backup uses three authenticated existing capture routes after the target in both timezones", () => {
  const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  const expected = {
    "/api/cron-sp500-capture": "/api/signal-history?mode=capture",
    "/api/cron-qqq-capture": "/api/smallcap-signal-history?universe=qqq&mode=capture",
    "/api/cron-smallcap-capture": "/api/smallcap-signal-history?mode=capture",
  };
  for (const [path, destination] of Object.entries(expected)) {
    assert.equal(config.crons.find((job) => job.path === path)?.schedule, "23 20 * * 1-5");
    assert.equal(config.rewrites.find((rule) => rule.source === path)?.destination, destination);
    assert.ok(config.rewrites.findIndex((rule) => rule.source === path) <
      config.rewrites.findIndex((rule) => rule.source === "/api/:path*"));
  }
  assert.equal(cutoffISO(planAt("2026-12-28T20:23:00Z")), "2026-12-28T19:00:00.000Z");
  assert.equal(cutoffISO(planAt("2026-08-10T20:23:00Z")), "2026-08-10T18:00:00.000Z");
});

for (const universe of ["sp500", "qqq", "smallcap"]) {
  test(`${universe}: cron routes require the existing bearer secret before SQL`, async () => {
    const now = "2026-12-28T21:23:00Z";
    const { calls, invoke } = harness(universe, now, payloadAt(planAt(now).cutoff));
    assert.equal((await invoke("Bearer wrong")).code, 401);
    assert.equal(calls.queries.length, 0);
    assert.equal(calls.fetches.length, 0);
  });

  test(`${universe}: failed derived refresh can retry without rewriting prices`, async () => {
    const now = "2026-12-28T21:23:00Z";
    const { calls, invoke } = harness(universe, now, payloadAt(planAt(now).cutoff), [], { failAfterSave: true });
    const first = await invoke();
    assert.equal(first.code, 500, JSON.stringify(first.body));
    assert.equal(calls.saved.length, 1);
    const retry = await invoke();
    assert.equal(retry.code, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.existingRows, 12);
    assert.equal(calls.saved.length, 1);
  });
}
