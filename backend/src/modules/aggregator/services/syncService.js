const db = require('../../../config/db');
const axios = require('axios');
const zlib = require('zlib');
const appMode = require('../../../config/appMode');
const { createCentralHttpsAgent, decryptCentralKey } = require('../utils/centralTls');

const BATCH_SIZE = 500; // Limit batch size to prevent query timeouts and excessive sequential DB inserts
const SYNC_INTERVAL_MS = 10000; // 10s Sweeper Fallback
const DEBOUNCE_DELAY_MS = 2000; // 2s Debounce

let isSyncing = false;
let debounceTimer = null;

async function syncQueueToCentral() {
  if (isSyncing) return;
  isSyncing = true;

  let client;
  try {
    const settingsRes = await db.query('SELECT central_server_url, central_api_key FROM settings LIMIT 1');
    if (settingsRes.rows.length === 0) {
      console.log('[SyncService] Aborted: settings table is empty. Node not paired?');
      return;
    }
    
    const { central_server_url, central_api_key: storedCentralKey } = settingsRes.rows[0];
    const central_api_key = decryptCentralKey(storedCentralKey);
    if (!central_server_url || !central_api_key) {
      console.log('[SyncService] Aborted: missing central_server_url or central_api_key in settings.');
      return;
    }

    client = await db.connect();

    let hasMore = true;
    while (hasMore) {
      // 1. Grab un-forwarded events (up to 10,000)
      const eventsRes = await client.query(
        'SELECT * FROM events WHERE is_forwarded = FALSE ORDER BY id ASC LIMIT $1',
        [BATCH_SIZE]
      );
      const events = eventsRes.rows;

      // 2. Grab un-forwarded firewall events
      const fwEventsRes = await client.query(
        'SELECT * FROM fw_events WHERE is_forwarded = FALSE ORDER BY id ASC LIMIT $1',
        [BATCH_SIZE]
      );
      const fw_events = fwEventsRes.rows;

      // We used to break early here if no events, but we MUST proceed to fetch policy updates.
      // The loop will naturally terminate at the bottom since events.length < BATCH_SIZE.

      // 3. Prepare unique machine details
      // Always sync all registered machines from this aggregator node so Central Server
      // receives accurate heartbeats, status, and metadata even when no new security events occur.
      const machinesRes = await client.query('SELECT * FROM machines');
      const machines = machinesRes.rows.map(m => ({
        id: m.id,
        name: m.name || m.id,
        label: m.label || m.name || m.id,
        aggregator_name: m.aggregator_name || process.env.AGGREGATOR_NAME || 'aggregator',
        first_seen: m.first_seen ? new Date(m.first_seen).toISOString() : (m.last_seen ? new Date(m.last_seen).toISOString() : new Date().toISOString()),
        last_seen: m.last_seen ? new Date(m.last_seen).toISOString() : new Date().toISOString(),
        os: m.os || 'unknown',
        ip: m.ip || '',
        user: m.user || 'system',
        event_count: m.event_count || 0,
        agent_version: m.agent_version || ''
      }));

      const agentCountRes = await client.query('SELECT COUNT(*) FROM machines');
      const totalAgents = parseInt(agentCountRes.rows[0].count, 10);

      const policiesRes = await client.query('SELECT machine, current_json, applied_at FROM policies WHERE applied_at IS NOT NULL');
      const policies = policiesRes.rows;

      console.log(`[SyncService] Found ${events.length} events, ${fw_events.length} fw_events, ${policies.length} policies to push.`);

      const payload = {
        events: events.map(e => {
          const item = {
            machine: e.machine,
            label: e.machine,
            tag: e.tag,
            severity: e.severity,
            category: e.category,
            message: e.message,
            ts: e.ts,
            is_noise: e.is_noise,
            is_alert: e.is_alert || false
          };
          for (const key of [
            'pid', 'ppid', 'user_name', 'process_name', 'parent_name',
            'exe_path', 'cmdline', 'sha256', 'signer',
            'src_ip', 'src_port', 'dst_ip', 'dst_port',
            'protocol', 'domain', 'file_path', 'action_taken', 'os_name'
          ]) {
            if (e[key] !== null && e[key] !== undefined && e[key] !== '') {
              item[key] = e[key];
            }
          }
          return item;
        }),
        fw_events: fw_events.map(e => ({
          ts: e.ts,
          devname: e.devname,
          src_ip: e.src_ip,
          src_port: e.src_port,
          dst_ip: e.dst_ip,
          dst_port: e.dst_port,
          action: e.action,
          service: e.service,
          policy: e.policy,
          proto: e.proto,
          src_country: e.src_country,
          dst_country: e.dst_country,
          sent_bytes: e.sent_bytes,
          rcv_bytes: e.rcv_bytes,
          duration: e.duration,
          session_id: e.session_id,
          severity: e.severity,
          raw: e.raw,
          fw_user: e.fw_user || '',
          fw_ui: e.fw_ui || '',
          msg: e.msg || '',
          subtype: e.subtype || '',
          log_type: e.log_type || '',
          cfgpath: e.cfgpath || '',
          cfgobj: e.cfgobj || '',
          cfgattr: e.cfgattr || '',
          logdesc: e.logdesc || ''
        })),
        machines,
        policies,
        total_agents: totalAgents
      };

      // 4. Compress payload
      const rawJson = JSON.stringify(payload);
      const gzipped = zlib.gzipSync(Buffer.from(rawJson, 'utf-8'));

      // 5. Send to central server
      console.log(`[SyncService] POSTing to ${central_server_url}/api/ingest/batch ...`);
      const res = await axios.post(`${central_server_url}/api/ingest/batch`, gzipped, {
        headers: {
          'x-aggregator-key': central_api_key,
          'Content-Type': 'application/octet-stream'
        },
        httpsAgent: createCentralHttpsAgent(),
        timeout: 60000 // IMPORTANT: Prevent infinite hanging if IP is wrong
      });
      console.log(`[SyncService] Success! Got response status ${res.status}.`);

      // 5.5 Process returned policy updates from central server
      if (res.data && res.data.sync_data) {
        const { global_policies, pol_groups, machine_groups } = res.data.sync_data;
        console.log(`[SyncService] Received ${global_policies ? global_policies.length : 0} global policies from central hub.`);

        
        if (pol_groups && pol_groups.length > 0) {
          for (const pg of pol_groups) {
            await client.query(`
              INSERT INTO pol_groups (id, name, policy_json, updated_at)
              VALUES ($1, $2, $3, $4)
              ON CONFLICT(id) DO UPDATE SET
                name = EXCLUDED.name,
                policy_json = EXCLUDED.policy_json,
                updated_at = EXCLUDED.updated_at
            `, [pg.id, pg.name, pg.policy_json, pg.updated_at]);
          }
        }
        
        if (Array.isArray(machine_groups)) {
          await client.query('TRUNCATE machine_groups');
          for (const mg of machine_groups) {
            await client.query(`
              INSERT INTO machine_groups (machine, group_id)
              VALUES ($1, $2)
              ON CONFLICT DO NOTHING
            `, [mg.machine, mg.group_id]);
          }
        }
        
        if (global_policies && global_policies.length > 0) {
          for (const p of global_policies) {
            const existingRes = await client.query('SELECT machine FROM policies WHERE LOWER(machine) = LOWER($1) LIMIT 1', [p.machine]);
            const targetMachine = existingRes.rows[0]?.machine || p.machine;

            await client.query(`
              INSERT INTO policies (machine, policy_json, updated_at)
              VALUES ($1, $2, $3)
              ON CONFLICT(machine) DO UPDATE SET
                policy_json = EXCLUDED.policy_json,
                applied_at = CASE WHEN EXCLUDED.updated_at > policies.updated_at THEN NULL ELSE policies.applied_at END,
                updated_at = EXCLUDED.updated_at
            `, [targetMachine, p.policy_json, p.updated_at]);
          }
        }
      }

      // 6. Mark as forwarded and persist real last_sync_at timestamp
      if (events.length > 0) {
        const eventIds = events.map(e => e.id);
        await client.query('UPDATE events SET is_forwarded = TRUE WHERE id = ANY($1)', [eventIds]);
      }
      if (fw_events.length > 0) {
        const fwEventIds = fw_events.map(e => e.id);
        await client.query('UPDATE fw_events SET is_forwarded = TRUE WHERE id = ANY($1)', [fwEventIds]);
      }
      await client.query('ALTER TABLE settings ADD COLUMN IF NOT EXISTS last_sync_at TIMESTAMP').catch(() => {});
      await client.query('UPDATE settings SET last_sync_at = CURRENT_TIMESTAMP').catch(() => {});

      // If we pulled less than BATCH_SIZE, the database is completely drained!
      if (events.length < BATCH_SIZE && fw_events.length < BATCH_SIZE) {
        hasMore = false;
      } else {
        // 7. Event loop breathing pause
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  } catch (error) {
    const errorMsg = error.response && error.response.data ? JSON.stringify(error.response.data) : error.message;
    console.error('[SyncService] Sync batch failed (stopping drain loop):', errorMsg);
  } finally {
    if (client) client.release();
    isSyncing = false;
  }
}

// Event-driven trigger with 2-second debounce
function triggerSync() {
  if (!appMode.isAggregator()) return;
  if (debounceTimer) {
    clearTimeout(debounceTimer);
  }
  debounceTimer = setTimeout(() => {
    syncQueueToCentral();
  }, DEBOUNCE_DELAY_MS);
}

let syncIntervalHandle = null;

function startSyncService() {
  console.log('[SyncService] Starting background log forwarding queue & 10s sweeper...');
  syncIntervalHandle = setInterval(syncQueueToCentral, SYNC_INTERVAL_MS);
  setTimeout(syncQueueToCentral, 2000);
}

async function stopSyncService() {
  if (syncIntervalHandle) {
    clearInterval(syncIntervalHandle);
    syncIntervalHandle = null;
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  const deadline = Date.now() + 8000;
  while (isSyncing && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

module.exports = { startSyncService, stopSyncService, triggerSync, syncQueueToCentral };
