import { randomUUID } from "node:crypto";

// Both GitHub and Vercel enter through the same guard. A database lease
// prevents concurrent writers, and a durable completion marker suppresses
// later duplicate triggers. Leases outlive the 60-second function timeout.
export async function withCaptureLease({ sql, universe, plan, ensureSchemaReady, countRows, repairDerived, run }) {
  const snapshotAt = new Date(plan.cutoff * 1000).toISOString();
  const token = randomUUID();
  await ensureSchemaReady();
  // Serialize first-time DDL across the three concurrently scheduled universes.
  await sql.transaction([
    sql`SELECT pg_advisory_xact_lock(145753171, 1)`,
    sql`
    CREATE TABLE IF NOT EXISTS daily_signal_capture_leases (
      universe TEXT NOT NULL,
      snapshot_at TIMESTAMPTZ NOT NULL,
      lease_token TEXT NOT NULL,
      lease_until TIMESTAMPTZ NOT NULL,
      completed_at TIMESTAMPTZ,
      PRIMARY KEY (universe, snapshot_at)
    )
    `,
  ]);
  const [claimed] = await sql`
    INSERT INTO daily_signal_capture_leases (universe, snapshot_at, lease_token, lease_until)
    VALUES (${universe}, ${snapshotAt}, ${token}, NOW() + INTERVAL '3 minutes')
    ON CONFLICT (universe, snapshot_at) DO UPDATE SET
      lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until
    WHERE daily_signal_capture_leases.completed_at IS NULL
      AND daily_signal_capture_leases.lease_until <= NOW()
    RETURNING lease_token
  `;
  if (!claimed) {
    const [state] = await sql`
      SELECT completed_at FROM daily_signal_capture_leases
      WHERE universe = ${universe} AND snapshot_at = ${snapshotAt}
    `;
    if (state?.completed_at) {
      const existing = await countRows(snapshotAt);
      if (existing <= 0) throw new Error("Completed capture has no snapshot rows; historical repair required");
      return alreadyCaptured(snapshotAt, existing);
    }
    // A concurrent invocation is not a verified capture. Return non-2xx so
    // callers can retry/report instead of marking an unverified run green.
    return { status: 409, body: { error: "Capture already in progress", sessions: [snapshotAt] } };
  }
  try {
    const existing = await countRows(snapshotAt);
    let result;
    if (existing > 0) {
      // Handles snapshots created before this guard, or a prior attempt that
      // persisted its atomic row insert but failed while refreshing outcomes.
      // Never recalculate the snapshot prices or scores in this path.
      await repairDerived();
      result = alreadyCaptured(snapshotAt, existing);
    } else {
      result = await run();
      if (result.status !== 200 || !result.body.success || !(result.body.rowsSaved > 0)) {
        throw new Error("Capture did not save any new snapshot rows");
      }
    }
    await sql`
      UPDATE daily_signal_capture_leases SET completed_at = NOW()
      WHERE universe = ${universe} AND snapshot_at = ${snapshotAt} AND lease_token = ${token}
    `;
    return result;
  } catch (error) {
    await sql`
      DELETE FROM daily_signal_capture_leases
      WHERE universe = ${universe} AND snapshot_at = ${snapshotAt}
        AND lease_token = ${token} AND completed_at IS NULL
    `;
    throw error;
  }
}

function alreadyCaptured(snapshotAt, count) {
  return {
    status: 200,
    body: {
      skipped: true, reason: "Snapshot already captured", mode: "capture",
      sessions: [snapshotAt], rowsSaved: 0, existingRows: count,
    },
  };
}
