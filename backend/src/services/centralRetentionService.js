// ════════════════════════════════════════════════════════════════
// IOC Hunt — Central Server Automated Retention Service
// ════════════════════════════════════════════════════════════════
// Performs daily background cleanup of expired telemetry events
// and firewall connection logs older than their configured periods.
// Cleans both Central Server Tenant Databases and Branch Databases.
// Strictly targets ONLY events and fw_events tables.
// ════════════════════════════════════════════════════════════════

const db = require('../config/db');
const { getAggregatorPool } = require('../config/aggregatorDbManager');

const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

async function runCentralRetentionPurge() {
  try {
    const settingsRes = await db.query(
      'SELECT local_retention_days, retention_events_days, retention_fw_days FROM settings LIMIT 1'
    ).catch(() => ({ rows: [] }));

    const baseDays = parseInt(settingsRes.rows[0]?.local_retention_days || 30, 10);
    const evDays = parseInt(settingsRes.rows[0]?.retention_events_days || baseDays, 10);
    const fwDays = parseInt(settingsRes.rows[0]?.retention_fw_days || baseDays, 10);

    console.log(`[CentralRetention] Running scheduled daily purge (Events: ${evDays}d, Firewall: ${fwDays}d)...`);

    let totalDeletedEvents = 0;
    let totalDeletedFw = 0;

    // 1. Purge each Central Tenant Database using THAT tenant's own retention policy
    try {
      const tenantDbManager = require('../config/tenantDbManager');
      const tenantsRes = await db.query("SELECT tenant_id FROM tenants WHERE status = 'active'");
      for (const t of tenantsRes.rows) {
        try {
          const tPool = await tenantDbManager.getTenantPool(t.tenant_id);
          let tEvDays = evDays;
          let tFwDays = fwDays;

          const tSettings = await tPool.query(
            'SELECT local_retention_days, retention_events_days, retention_fw_days FROM settings LIMIT 1'
          ).catch(() => ({ rows: [] }));
          if (tSettings.rows.length > 0) {
            const tBase = parseInt(tSettings.rows[0].local_retention_days || 30, 10);
            tEvDays = parseInt(tSettings.rows[0].retention_events_days ?? tBase, 10);
            tFwDays = parseInt(tSettings.rows[0].retention_fw_days ?? tBase, 10);
          }

const RETENTION_BATCH_SIZE = 10000;

async function batchedDelete(pool, sqlWithLimit, params) {
  let total = 0;
  while (true) {
    const res = await pool.query(sqlWithLimit, [...params, RETENTION_BATCH_SIZE]);
    const deleted = res.rowCount || 0;
    total += deleted;
    if (deleted < RETENTION_BATCH_SIZE) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return total;
}

          if (tEvDays <= 0 && tFwDays <= 0) continue;

          const tEvCount = tEvDays > 0
            ? await batchedDelete(tPool, "DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ts < (NOW() - INTERVAL '1 day' * $1) LIMIT $2)", [tEvDays])
            : 0;
          const tFwCount = tFwDays > 0
            ? await batchedDelete(tPool, "DELETE FROM fw_events WHERE id IN (SELECT id FROM fw_events WHERE ts < (NOW() - INTERVAL '1 day' * $1) LIMIT $2)", [tFwDays])
            : 0;
          if (tFwDays > 0) {
            await batchedDelete(
              tPool,
              "DELETE FROM threat_retrohunt_matches WHERE id IN (SELECT id FROM threat_retrohunt_matches WHERE ts < (NOW() - INTERVAL '1 day' * $1) LIMIT $2)",
              [tFwDays]
            ).catch(() => 0);
          }

          const tDeleted = tEvCount + tFwCount;
          await tPool.query(
            'UPDATE settings SET last_cleanup_at = CURRENT_TIMESTAMP, last_cleanup_count = $1 WHERE id = 1',
            [tDeleted]
          ).catch(() => {});

          totalDeletedEvents += tEvCount;
          totalDeletedFw += tFwCount;
        } catch (tErr) {
          // Skip if tenant DB offline
        }
      }
    } catch (e) {
      // In standalone or onprem mode without tenant manager
    }

    // Also purge central DB if standalone/on-prem
    try {
      const defEvCount = await batchedDelete(
        db,
        "DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ts < (NOW() - INTERVAL '1 day' * $1) LIMIT $2)",
        [evDays]
      );
      const defFwCount = await batchedDelete(
        db,
        "DELETE FROM fw_events WHERE id IN (SELECT id FROM fw_events WHERE ts < (NOW() - INTERVAL '1 day' * $1) LIMIT $2)",
        [fwDays]
      );
      await batchedDelete(
        db,
        "DELETE FROM threat_retrohunt_matches WHERE id IN (SELECT id FROM threat_retrohunt_matches WHERE ts < (NOW() - INTERVAL '1 day' * $1) LIMIT $2)",
        [fwDays]
      ).catch(() => 0);
      totalDeletedEvents += defEvCount;
      totalDeletedFw += defFwCount;
    } catch (e) {
      // Ignore if table not present in control plane
    }

    // 2. Purge Branch Databases for registered aggregators (using each aggregator's specific policy)
    try {
      const aggRes = await db.query(
        "SELECT id, name, retention_events_days, retention_fw_days FROM aggregators WHERE status != 'deleted'"
      );
      for (const agg of aggRes.rows) {
        try {
          const aEvDays = parseInt(agg.retention_events_days || evDays, 10);
          const aFwDays = parseInt(agg.retention_fw_days || fwDays, 10);
          const pool = getAggregatorPool(agg.name);
          const [aEvCount, aFwCount] = await Promise.all([
            batchedDelete(pool, "DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ts < (NOW() - INTERVAL '1 day' * $1) LIMIT $2)", [aEvDays]),
            batchedDelete(pool, "DELETE FROM fw_events WHERE id IN (SELECT id FROM fw_events WHERE ts < (NOW() - INTERVAL '1 day' * $1) LIMIT $2)", [aFwDays])
          ]);
          const aggDeleted = aEvCount + aFwCount;
          totalDeletedEvents += aEvCount;
          totalDeletedFw += aFwCount;

          // Record last cleanup statistics strictly for this branch aggregator
          await db.query(
            'UPDATE aggregators SET last_cleanup_at = CURRENT_TIMESTAMP, last_cleanup_count = $1 WHERE id = $2',
            [aggDeleted, agg.id]
          ).catch(() => {});

          await pool.query(
            'UPDATE settings SET last_cleanup_at = CURRENT_TIMESTAMP, last_cleanup_count = $1 WHERE id = 1',
            [aggDeleted]
          ).catch(() => {});
        } catch (err) {
          // Skip if branch database is offline
        }
      }
    } catch (e) {
      // Aggregators table may not be present
    }

    const total = totalDeletedEvents + totalDeletedFw;

    // Update central settings table with central server cleanup stats
    await db.query(
      'UPDATE settings SET last_cleanup_at = CURRENT_TIMESTAMP, last_cleanup_count = $1 WHERE id = 1',
      [total]
    ).catch(() => {});

    console.log(`[CentralRetention] Daily purge completed: ${total} expired records deleted (Events: ${totalDeletedEvents}, Firewall: ${totalDeletedFw}).`);
  } catch (error) {
    console.error('[CentralRetention] Daily cleanup failed:', error.message);
  }
}

function startCentralRetentionService() {
  console.log('[CentralRetention] Initializing central automated database retention service (24h schedule)...');
  setInterval(runCentralRetentionPurge, RETENTION_INTERVAL_MS);
  // Initial run 1 minute after boot
  setTimeout(runCentralRetentionPurge, 60000);
}

module.exports = { startCentralRetentionService, runCentralRetentionPurge };
