const db = require('../../../config/db');

const RETENTION_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

async function cleanOldEvents() {
  try {
    await db.query(`
      ALTER TABLE settings ADD COLUMN IF NOT EXISTS retention_events_days INTEGER DEFAULT 30;
      ALTER TABLE settings ADD COLUMN IF NOT EXISTS retention_fw_days INTEGER DEFAULT 30;
      ALTER TABLE settings ADD COLUMN IF NOT EXISTS last_cleanup_at TIMESTAMP;
      ALTER TABLE settings ADD COLUMN IF NOT EXISTS last_cleanup_count INTEGER DEFAULT 0;
    `).catch(() => {});

    const settingsRes = await db.query(
      'SELECT local_retention_days, retention_events_days, retention_fw_days FROM settings LIMIT 1'
    );
    if (settingsRes.rows.length === 0) return;
    
    const row = settingsRes.rows[0];
    const defaultDays = row.local_retention_days || 30;
    const evDays = row.retention_events_days || defaultDays;
    const fwDays = row.retention_fw_days || defaultDays;

    if (evDays <= 0 && fwDays <= 0) return;

    console.log(`[RetentionService] Cleaning up local events (Events: ${evDays}d, Firewall: ${fwDays}d)...`);

    const BATCH_SIZE = 10000;
    const batchedDelete = async (sql, days) => {
      let total = 0;
      while (true) {
        const result = await db.query(sql, [days, BATCH_SIZE]);
        const deleted = result.rowCount || 0;
        total += deleted;
        if (deleted < BATCH_SIZE) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      return total;
    };

    // Only delete events that have successfully been forwarded
    const deletedEvents = await batchedDelete(`
      DELETE FROM events
      WHERE id IN (
        SELECT id FROM events
        WHERE ts::timestamp < (NOW() - INTERVAL '1 day' * $1)
        AND (is_forwarded = TRUE OR is_forwarded IS NULL)
        LIMIT $2
      )
    `, evDays);

    const deletedFw = await batchedDelete(`
      DELETE FROM fw_events
      WHERE id IN (
        SELECT id FROM fw_events
        WHERE ts::timestamp < (NOW() - INTERVAL '1 day' * $1)
        AND (is_forwarded = TRUE OR is_forwarded IS NULL)
        LIMIT $2
      )
    `, fwDays).catch(() => 0);

    const totalCleaned = deletedEvents + deletedFw;
    if (totalCleaned > 0) {
      await db.query(
        'UPDATE settings SET last_cleanup_at = CURRENT_TIMESTAMP, last_cleanup_count = $1 WHERE id = 1',
        [totalCleaned]
      ).catch(() => {});
      console.log(`[RetentionService] Deleted ${totalCleaned} old forwarded records (${deletedEvents} events, ${deletedFw} firewall) from local database.`);
    }
  } catch (error) {
    console.error('[RetentionService] Failed to clean up old events:', error.message);
  }
}

function startRetentionService() {
  console.log('[RetentionService] Starting daily log retention cleaner...');
  setInterval(cleanOldEvents, RETENTION_CHECK_INTERVAL_MS);
  
  // First run 1 minute after boot
  setTimeout(cleanOldEvents, 60000);
}

module.exports = { startRetentionService };
