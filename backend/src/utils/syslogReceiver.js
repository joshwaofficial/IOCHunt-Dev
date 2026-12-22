const dgram = require('dgram');
const db = require('../config/db'); // Control plane database
const appMode = require('../config/appMode');
const { parseFwLog, batchIngestFw } = require('./fwWatcher');
const { publishToStream } = require('../services/redisIngestion');

const activeListeners = new Map(); // port -> socket

function startListenerOnPort(port, tenantId) {
  const p = Number(port);
  if (!p || isNaN(p)) return;
  if (activeListeners.has(p)) return;

  const syslogServer = dgram.createSocket('udp4');
  
  syslogServer.on('error', (err) => {
    console.error(`[SYSLOG-ERR] Port ${p}:`, err.message);
  });
  
  syslogServer.on('message', async (msg, rinfo) => {
    const rawText = msg.toString('utf8').trim();
    const lines = rawText.split(/\r?\n/);
    const rows = [];

    lines.forEach(line => {
      try { 
        const parsed = parseFwLog(line, rinfo.address, 'UTC'); 
        if (parsed) {
          parsed.raw = parsed.raw || line;
          rows.push(parsed);
        }
      } catch (e) {
        console.warn(`[SYSLOG] Parse error on port ${p} from ${rinfo.address}:`, e.message);
      }
    });
    
    if (rows.length) {
      console.log(`[SYSLOG] Received ${rows.length} firewall event(s) from ${rinfo.address} on port ${p} (Tenant: ${tenantId})`);
      
      if (appMode.isAggregator()) {
        try {
          await batchIngestFw(rows);
          try {
            const { triggerSync } = require('../modules/aggregator/services/syncService');
            triggerSync();
          } catch (_) {}
        } catch (dbErr) {
          console.error(`[SYSLOG] Direct DB insert failed on aggregator:`, dbErr.message);
        }
      } else {
        try {
          await publishToStream('ingest:syslog', tenantId, rows);
        } catch (e) {
          console.warn(`[SYSLOG] Redis stream publish error on port ${p}, falling back to direct DB insert:`, e.message);
          try {
            await batchIngestFw(rows, tenantId);
          } catch (dbErr) {
            console.error(`[SYSLOG] Direct DB insert failed:`, dbErr.message);
          }
        }
      }
    } else if (rawText.length > 0) {
      console.warn(`[SYSLOG] Received ${lines.length} line(s) from ${rinfo.address} on port ${p} but 0 parsed — raw preview: ${rawText.slice(0, 200)}`);
    }
  });
  
  try {
    syslogServer.bind(p, () => {
      console.log(`[SYSLOG] UDP listener bound on :${p} for tenant: ${tenantId}`);
      activeListeners.set(p, syslogServer);
    });
  } catch (err) {
    console.error(`[SYSLOG] Failed to bind port ${p}:`, err.message);
  }
}

async function initSyslogReceiver() {
  console.log('[SYSLOG] Starting multi-tenant syslog receiver...');
  
  // 1. Fetch active port mappings from the control plane
  let portMappings = [];
  try {
    const res = await db.query(
      'SELECT port, tenant_id FROM syslog_port_map WHERE enabled = TRUE AND protocol = $1',
      ['udp']
    );
    portMappings = res.rows || [];
  } catch (err) {
    console.warn('[SYSLOG] No control plane port mappings table or query error:', err.message);
  }

  // Ensure default port is ALWAYS bound (5516 for aggregator, 5515 for central default tenant)
  const isAgg = appMode.isAggregator();
  const defaultPort = Number(process.env.SYSLOG_PORT || (isAgg ? 5516 : 5515));
  const defaultTenant = process.env.TENANT_ID || (isAgg ? 'aggregator' : 'default');
  
  const hasDefaultPort = portMappings.some(m => Number(m.port) === defaultPort);
  if (!hasDefaultPort) {
    portMappings.unshift({ port: defaultPort, tenant_id: defaultTenant });
  }

  // Also bind any extra ports from env (e.g., SYSLOG_EXTRA_PORTS=9510,9511)
  const extraPorts = (process.env.SYSLOG_EXTRA_PORTS || '').split(',').filter(Boolean);
  for (const ep of extraPorts) {
    const epNum = Number(ep.trim());
    if (epNum && !portMappings.some(m => Number(m.port) === epNum)) {
      portMappings.push({ port: epNum, tenant_id: defaultTenant });
    }
  }

  // Start listener for each configured port
  for (const mapping of portMappings) {
    const port = Number(mapping.port);
    const tenantId = mapping.tenant_id || defaultTenant;
    startListenerOnPort(port, tenantId);
  }
}

async function closeSyslogReceiver() {
  for (const [port, listener] of activeListeners.entries()) {
    await new Promise((resolve) => {
      try {
        listener.close(() => resolve());
      } catch (_) {
        resolve();
      }
    });
    activeListeners.delete(port);
  }
}

module.exports = {
  initSyslogReceiver,
  startListenerOnPort,
  closeSyslogReceiver
};
