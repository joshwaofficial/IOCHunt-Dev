const { getRedisClient } = require('../config/redisClient');
const tenantDbManager = require('../config/tenantDbManager');
const { classifySeverity, STRUCTURED_EVENT_COLUMNS, normalizeStructuredFields } = require('../utils/ingestHelpers');

function toUtcSql(val) {
  if (!val) return new Date().toISOString().slice(0, 19).replace('T', ' ');
  let d;
  if (val instanceof Date) {
    d = val;
  } else if (typeof val === 'string') {
    const trimmed = val.trim();
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
      return trimmed.replace('T', ' ');
    }
    d = new Date(trimmed);
  } else {
    d = new Date(val);
  }
  if (isNaN(d.getTime())) {
    return new Date().toISOString().slice(0, 19).replace('T', ' ');
  }
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

// Dedicated Redis connection for bulkWorker to ensure blocking stream operations (XREADGROUP ... BLOCK)
// do not freeze the shared Redis TCP socket used by auth, rate limiting, and HTTP handlers.
const redis = getRedisClient().duplicate();
redis.on('error', (err) => {
  console.error('[BulkWorker Redis Error]', err.message);
});

// ════════════════════════════════════════════════════════════════
// 🥇 Level-1 In-Memory Threat Cache (500+ Endpoints, 5 Nanosecond Speed)
// ════════════════════════════════════════════════════════════════
const threatCache = {
  ips: new Set(),
  domains: new Set(),
  hashes: new Set(),
  lastLoaded: null
};

async function reloadThreatCache() {
  try {
    const sharedRedis = getRedisClient();
    const [ips, domains, hashes] = await Promise.all([
      sharedRedis.smembers('threat:ips'),
      sharedRedis.smembers('threat:domains'),
      sharedRedis.smembers('threat:hashes')
    ]);

    threatCache.ips = new Set(ips);
    threatCache.domains = new Set(domains);
    threatCache.hashes = new Set(hashes);
    threatCache.lastLoaded = new Date();

    console.log(`[ThreatCache] In-memory cache loaded: ${ips.length} IPs, ${domains.length} Domains, ${hashes.length} Hashes (~8 MB RAM).`);
  } catch (err) {
    console.warn('[ThreatCache] Could not reload threat cache:', err.message);
  }
}

// Initial load + periodic 30-minute fallback refresh
reloadThreatCache();
setInterval(reloadThreatCache, 30 * 60 * 1000);

const { getUtcDateAndMinute, setMinuteBit, emptyBitmap } = require('../utils/uptimeBitmap');
const uptimeTableReady = new Set();

async function ensureUptimeTable(pool, tenantId) {
  if (uptimeTableReady.has(tenantId)) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS machine_daily_uptime (
      machine VARCHAR(255) NOT NULL,
      day_date DATE NOT NULL,
      bitmap BYTEA NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (machine, day_date)
    );
    CREATE INDEX IF NOT EXISTS idx_machine_daily_uptime_day ON machine_daily_uptime (day_date DESC);
  `);
  uptimeTableReady.add(tenantId);
}

async function recordUptimeHeartbeats(pool, tenantId, machineIds, nowDate = new Date()) {
  if (!Array.isArray(machineIds) || machineIds.length === 0) return;
  const uniqueIds = Array.from(new Set(machineIds.filter(Boolean)));
  if (uniqueIds.length === 0) return;

  await ensureUptimeTable(pool, tenantId);
  const { dayDate, minuteIndex } = getUtcDateAndMinute(nowDate);
  const initialBitmap = setMinuteBit(emptyBitmap(), minuteIndex);

  const vals = [];
  const params = [dayDate, minuteIndex];
  let pIdx = 3;
  for (const id of uniqueIds) {
    vals.push(`($${pIdx++}, $1::date, $${pIdx++}::bytea, NOW())`);
    params.push(id, initialBitmap);
  }

  await pool.query(`
    INSERT INTO machine_daily_uptime (machine, day_date, bitmap, updated_at)
    VALUES ${vals.join(', ')}
    ON CONFLICT (machine, day_date) DO UPDATE SET
      bitmap = set_bit(machine_daily_uptime.bitmap, $2, 1),
      updated_at = NOW()
  `, params);
}

const STREAM_KEYS = ['ingest:syslog', 'ingest:agent'];
const CONSUMER_GROUP = 'bulk_inserters';
const CONSUMER_NAME = `worker-${process.pid}`;

async function initGroups() {
  for (const streamKey of STREAM_KEYS) {
    try {
      await redis.xgroup('CREATE', streamKey, CONSUMER_GROUP, '0', 'MKSTREAM');
      console.log(`[BulkWorker] Created consumer group for ${streamKey}`);
    } catch (err) {
      if (!err.message.includes('BUSYGROUP')) {
        console.error(`[BulkWorker] Error creating group for ${streamKey}:`, err.message);
      }
    }
  }
}

async function processBatch(streamKey, messages) {
  if (!messages || messages.length === 0) return;

  // Group messages by tenant_id and track ackable message IDs per tenant
  const tenantGroups = {};
  const ackedMessageIds = [];

  for (const [msgId, fields] of messages) {
    let tenantId = null;
    let payloadStr = null;

    for (let i = 0; i < fields.length; i += 2) {
      if (fields[i] === 'tenant_id') tenantId = fields[i + 1];
      if (fields[i] === 'payload') payloadStr = fields[i + 1];
    }

    if (!tenantId || !payloadStr) {
      ackedMessageIds.push(msgId);
      continue;
    }

    try {
      const payload = JSON.parse(payloadStr);
      if (!tenantGroups[tenantId]) {
        tenantGroups[tenantId] = { events: [], fw_events: [], machines: [], msgIds: [] };
      }
      tenantGroups[tenantId].msgIds.push(msgId);
      
      // Determine event type: prefer explicit _type tag, fallback to field sniffing for in-flight legacy messages
      if (payload._type === 'fw_event' || (!payload._type && (streamKey === 'ingest:syslog' || (payload.src_ip && payload.action && (payload.dst_ip || payload.devname || payload.proto))))) {
        tenantGroups[tenantId].fw_events.push(payload);
      } else if (payload._type === 'agent_heartbeat' || payload._type === 'machine' || (!payload._type && (payload.os || payload.first_seen))) {
        tenantGroups[tenantId].machines.push(payload);
      } else {
        tenantGroups[tenantId].events.push(payload);
      }
    } catch (e) {
      console.error(`[BulkWorker] Error parsing payload for msg ${msgId}:`, e.message);
      ackedMessageIds.push(msgId);
    }
  }

  const { isOnPrem, isAggregator } = require('../config/appMode');
  const db = require('../config/db');
  const aggMode = isAggregator();

  // Insert into tenant databases
  for (const [tenantId, data] of Object.entries(tenantGroups)) {
    let pool;
    if (aggMode || isOnPrem() || tenantId === 'default' || tenantId === 'iochunt-default') {
      pool = db;
    } else {
      try {
        pool = await tenantDbManager.getTenantPool(tenantId);
      } catch (err) {
        console.error(`[BulkWorker] Could not get pool for tenant ${tenantId}:`, err.message);
        continue;
      }
    }

    const client = await pool.connect();
    try {
      // Load this tenant's own whitelist before BEGIN so missing table never aborts the transaction
      const tenantWlIps = new Set();
      const tenantWlDomains = new Set();
      const tenantWlHashes = new Set();
      try {
        const wlRes = await client.query('SELECT ioc_type, ioc_value FROM threat_intel_whitelist');
        for (const row of (wlRes.rows || [])) {
          const val = (row.ioc_value || '').trim();
          if (!val) continue;
          if (row.ioc_type === 'ip') tenantWlIps.add(val);
          else if (row.ioc_type === 'domain') tenantWlDomains.add(val.toLowerCase());
          else if (row.ioc_type === 'sha256') tenantWlHashes.add(val.toLowerCase());
        }
      } catch (_) {}

      await client.query('BEGIN');
      
      if (data.events.length > 0) {
        const eventValues = [];
        const eventParams = [];
        let pIdx = 1;
        for (const event of data.events) {
          const rawTag = (event.tag || '').toUpperCase();
          const rawMsg = (event.message || '').toUpperCase();
          let sev = event.severity;
          if (!sev || sev === 'info') {
            sev = classifySeverity(event.tag, event.message);
          }
          if (rawTag.includes('BEHAVIORAL-IOC') || rawMsg.includes('BEHAVIORAL-IOC') || rawTag.includes('BEHAVIORAL')) {
            sev = 'medium';
          }

          // 🎯 Real-Time Threat Hunting SHA256, IP & Domain Check (5 Nanoseconds)
          const sf = normalizeStructuredFields(event);
          const rawHash = sf.sha256 || '';
          let matchedHash = null;
          if (rawHash && threatCache.hashes.has(rawHash) && !tenantWlHashes.has(rawHash)) {
            matchedHash = rawHash;
          } else if (event.message && threatCache.hashes.size > 0) {
            const hashMatch = event.message.match(/\b([a-f0-9]{64})\b/i);
            const candidateHash = hashMatch ? hashMatch[1].toLowerCase() : null;
            if (candidateHash && threatCache.hashes.has(candidateHash) && !tenantWlHashes.has(candidateHash)) {
              matchedHash = candidateHash;
            }
          }

          if (matchedHash) {
            sev = 'critical';
            event.tag = 'MALWARE-EXE-DETECTED';
            event.is_alert = true;
            event.message = `[THREAT DANGER] Process hash (${matchedHash}) matches known malware binary! ${event.message || ''}`;
          } else {
            const dstIp = sf.dst_ip && sf.dst_ip.includes(':') && !sf.dst_ip.includes('::') ? sf.dst_ip.split(':')[0] : sf.dst_ip;
            const srcIp = sf.src_ip && sf.src_ip.includes(':') && !sf.src_ip.includes('::') ? sf.src_ip.split(':')[0] : sf.src_ip;
            const isDstBad = dstIp && !tenantWlIps.has(dstIp) && !tenantWlIps.has(sf.dst_ip)
              ? (threatCache.ips.has(dstIp) || threatCache.ips.has(sf.dst_ip))
              : false;
            const isSrcBad = srcIp && !tenantWlIps.has(srcIp) && !tenantWlIps.has(sf.src_ip)
              ? (threatCache.ips.has(srcIp) || threatCache.ips.has(sf.src_ip))
              : false;
            const isDomainBad = sf.domain && !tenantWlDomains.has(sf.domain)
              ? threatCache.domains.has(sf.domain)
              : false;

            if (isDstBad || isSrcBad || isDomainBad) {
              const hit = isDstBad ? dstIp : (isSrcBad ? srcIp : sf.domain);
              sev = 'critical';
              event.tag = isDomainBad ? 'THREAT-DOMAIN-DETECTED' : 'THREAT-IP-DETECTED';
              event.is_alert = true;
              event.message = `[THREAT DANGER] Endpoint matched known malicious indicator (${hit})! ${event.message || ''}`;
            }
          }

          event.severity = sev; // Store computed severity back on event object
          const isForwarded = event.is_forwarded !== undefined ? Boolean(event.is_forwarded) : !aggMode;
          const basePlaceholders = Array.from({ length: 11 }, () => `$${pIdx++}`).join(', ');
          const sfPlaceholders = STRUCTURED_EVENT_COLUMNS.map(() => `$${pIdx++}`).join(', ');
          eventValues.push(`(${basePlaceholders}, ${sfPlaceholders})`);
          eventParams.push(
            event.aggregator_name || 'syslog',
            event.machine || 'unknown',
            event.label || event.machine || 'unknown',
            event.tag || '',
            sev || 'info',
            event.category || '',
            event.message || '',
            event.ts || new Date(),
            Boolean(event.is_noise),
            Boolean(event.is_alert),
            isForwarded,
            ...STRUCTURED_EVENT_COLUMNS.map(c => sf[c])
          );
        }
        await client.query(`
          INSERT INTO events (aggregator_name, machine, label, tag, severity, category, message, ts, is_noise, is_alert, is_forwarded, ${STRUCTURED_EVENT_COLUMNS.join(', ')})
          VALUES ${eventValues.join(', ')}
        `, eventParams);
      }

      if (data.fw_events && data.fw_events.length > 0) {
        const fwValues = [];
        const fwParams = [];
        let pIdx = 1;
        for (const event of data.fw_events) {
          // 🎯 Real-Time Threat Hunting IP & Domain Check (5 Nanoseconds)
          const rawDst = (event.dst_ip || '').trim();
          const dstIp = rawDst.includes(':') && !rawDst.includes('::') ? rawDst.split(':')[0] : rawDst;

          const rawSrc = (event.src_ip || '').trim();
          const srcIp = rawSrc.includes(':') && !rawSrc.includes('::') ? rawSrc.split(':')[0] : rawSrc;

          let rawDomain = (event.domain || event.cfgobj || '').toLowerCase().trim();
          if (rawDomain.startsWith('http://') || rawDomain.startsWith('https://')) {
            try { rawDomain = new URL(rawDomain).hostname.toLowerCase(); } catch (_) {}
          }
          if (rawDomain && !event.cfgobj) {
            event.cfgobj = rawDomain;
          }

          const isDstBad = dstIp && !tenantWlIps.has(dstIp) && !tenantWlIps.has(rawDst)
            ? (threatCache.ips.has(dstIp) || threatCache.ips.has(rawDst))
            : false;
          const isSrcBad = srcIp && !tenantWlIps.has(srcIp) && !tenantWlIps.has(rawSrc)
            ? (threatCache.ips.has(srcIp) || threatCache.ips.has(rawSrc))
            : false;
          const isDomainBad = rawDomain && !tenantWlDomains.has(rawDomain)
            ? threatCache.domains.has(rawDomain)
            : false;

          if (isDstBad || isSrcBad || isDomainBad) {
            const hit = isDstBad ? dstIp : (isSrcBad ? srcIp : rawDomain);
            event.severity = 'critical';
            event.logdesc = `[THREAT DANGER] Matched Known Threat: ${hit}`;
            event.msg = `CRITICAL THREAT: Connection to verified malicious indicator (${hit})! ${event.msg || ''}`;
            if (isDomainBad && hit) {
              event.cfgobj = hit;
            }
          }

          fwValues.push(`($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++})`);
          fwParams.push(
            event.aggregator_name || 'syslog',
            event.ts || new Date(),
            event.devname || '',
            event.src_ip || '',
            event.src_port || 0,
            event.dst_ip || '',
            event.dst_port || 0,
            event.action || '',
            event.service || '',
            event.policy || '',
            event.proto || '',
            (event.src_country || '').slice(0, 100),
            (event.dst_country || '').slice(0, 100),
            event.sent_bytes || 0,
            event.rcv_bytes || 0,
            event.duration || 0,
            event.session_id || '',
            event.severity || 'info',
            event.raw || '',
            event.fw_user || '',
            event.fw_ui || '',
            event.msg || '',
            event.subtype || '',
            event.log_type || '',
            event.cfgpath || '',
            event.cfgobj || '',
            event.cfgattr || '',
            event.logdesc || ''
          );
        }
        await client.query(`
          INSERT INTO fw_events (
            aggregator_name, ts, devname, src_ip, src_port, dst_ip, dst_port, 
            action, service, policy, proto, src_country, dst_country, 
            sent_bytes, rcv_bytes, duration, session_id, severity, raw,
            fw_user, fw_ui, msg, subtype, log_type, cfgpath, cfgobj, cfgattr, logdesc
          )
          VALUES ${fwValues.join(', ')}
        `, fwParams);
      }

      if (data.machines && data.machines.length > 0) {
        const hbMap = new Map();
        const snapMap = new Map();

        for (const m of data.machines) {
          if (m._type === 'agent_heartbeat') {
            const id = m.id || m.name;
            if (!id) continue;
            const prev = hbMap.get(id);
            hbMap.set(id, {
              id,
              aggregator_name: m.aggregator_name || 'direct',
              name: m.name || id,
              label: m.label || m.name || id,
              event_count_delta: (prev ? prev.event_count_delta : 0) + (m.event_count_delta || 0),
              ip: m.ip || prev?.ip || '',
              agent_version: (typeof m.agent_version === 'string' && m.agent_version.trim()) ? m.agent_version.trim().slice(0, 32) : (prev?.agent_version || '')
            });
          } else {
            const id = m.id || m.name || m.ip;
            if (!id) continue;
            const prev = snapMap.get(id);
            const firstSeenStr = toUtcSql(m.first_seen);
            const lastSeenStr = toUtcSql(m.last_seen);
            snapMap.set(id, {
              id,
              aggregator_name: m.aggregator_name || 'syslog',
              name: m.name || id,
              label: m.label || m.name || id,
              first_seen: prev && prev.first_seen < firstSeenStr ? prev.first_seen : firstSeenStr,
              last_seen: prev && prev.last_seen > lastSeenStr ? prev.last_seen : lastSeenStr,
              os: m.os || prev?.os || 'unknown',
              ip: m.ip || prev?.ip || '',
              user: m.user || prev?.user || 'system',
              event_count: Math.max(prev ? prev.event_count : 1, m.event_count || 1),
              agent_version: (typeof m.agent_version === 'string' && m.agent_version.trim()) ? m.agent_version.trim().slice(0, 32) : (prev?.agent_version || '')
            });
          }
        }

        const hbRows = Array.from(hbMap.values());
        if (hbRows.length > 0) {
          const vals = [];
          const params = [];
          let pIdx = 1;
          for (const m of hbRows) {
            vals.push(`($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, NOW(), $${pIdx++}, $${pIdx++}, $${pIdx++})`);
            params.push(m.id, m.aggregator_name, m.name, m.label, m.event_count_delta, m.ip, m.agent_version || '');
          }
          await client.query(`
            INSERT INTO machines (id, aggregator_name, name, label, last_seen, event_count, ip, agent_version)
            VALUES ${vals.join(', ')}
            ON CONFLICT (id) DO UPDATE SET
              aggregator_name = EXCLUDED.aggregator_name,
              label           = EXCLUDED.label,
              last_seen       = NOW(),
              event_count     = machines.event_count + EXCLUDED.event_count,
              ip              = EXCLUDED.ip,
              agent_version   = CASE WHEN EXCLUDED.agent_version != '' THEN EXCLUDED.agent_version ELSE machines.agent_version END
          `, params);
        }

        const snapRows = Array.from(snapMap.values());
        if (snapRows.length > 0) {
          const vals = [];
          const params = [];
          let pIdx = 1;
          for (const m of snapRows) {
            vals.push(`($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++})`);
            params.push(m.id, m.aggregator_name, m.name, m.label, m.first_seen, m.last_seen, m.os, m.ip, m.user, m.event_count, m.agent_version || '');
          }
          await client.query(`
            INSERT INTO machines (id, aggregator_name, name, label, first_seen, last_seen, os, ip, "user", event_count, agent_version)
            VALUES ${vals.join(', ')}
            ON CONFLICT (id) DO UPDATE SET
              aggregator_name = EXCLUDED.aggregator_name,
              last_seen = EXCLUDED.last_seen,
              ip = CASE WHEN EXCLUDED.ip != '' THEN EXCLUDED.ip ELSE machines.ip END,
              "user" = EXCLUDED."user",
              label = EXCLUDED.label,
              event_count = GREATEST(machines.event_count, EXCLUDED.event_count),
              agent_version = CASE WHEN EXCLUDED.agent_version != '' THEN EXCLUDED.agent_version ELSE machines.agent_version END
            WHERE machines.last_seen IS NULL OR EXCLUDED.last_seen >= machines.last_seen
          `, params);
        }
      }

      await client.query('COMMIT');
      if (Array.isArray(data.msgIds)) {
        ackedMessageIds.push(...data.msgIds);
      }

      // Record daily 1,440-bit minute uptime after COMMIT (non-blocking; never fails event ingestion)
      if (data.machines && data.machines.length > 0) {
        const hbIds = [];
        const snapshotIds = [];
        const nowMs = Date.now();
        for (const m of data.machines) {
          if (!m) continue;
          const mId = m.id || m.name;
          if (!mId) continue;
          if (m._type === 'agent_heartbeat') {
            hbIds.push(mId);
          } else if (m.last_seen) {
            const seenMs = new Date(m.last_seen).getTime();
            if (!isNaN(seenMs) && Math.abs(nowMs - seenMs) <= 5 * 60 * 1000) {
              snapshotIds.push({ id: mId, ts: new Date(seenMs) });
            }
          }
        }
        if (hbIds.length > 0) {
          recordUptimeHeartbeats(pool, tenantId, hbIds).catch(err => {
            console.warn(`[BulkWorker] Uptime bitmap update skipped for tenant "${tenantId}":`, err.message);
          });
        }
        if (snapshotIds.length > 0) {
          // Group snapshots by UTC day+minute for minimal queries
          const byMinute = new Map();
          for (const s of snapshotIds) {
            const { dayDate, minuteIndex } = getUtcDateAndMinute(s.ts);
            const key = `${dayDate}|${minuteIndex}`;
            if (!byMinute.has(key)) byMinute.set(key, { ts: s.ts, ids: [] });
            byMinute.get(key).ids.push(s.id);
          }
          for (const group of byMinute.values()) {
            recordUptimeHeartbeats(pool, tenantId, group.ids, group.ts).catch(err => {
              console.warn(`[BulkWorker] Snapshot uptime bitmap skipped for tenant "${tenantId}":`, err.message);
            });
          }
        }
      }

      if (aggMode && (data.events.length > 0 || (data.fw_events && data.fw_events.length > 0))) {
        try {
          const syncService = require('../modules/aggregator/services/syncService');
          syncService.triggerSync();
        } catch (_) {}
      }

      // Buffer critical severity logs for SOC email notification background worker
      // Skip on Aggregator nodes because criticalAlertWorker does not run in aggregator mode
      const criticalEvents = aggMode ? [] : data.events.filter(e => String(e.severity).toLowerCase() === 'critical');

      if (criticalEvents.length > 0) {
        try {
          const pipeline = redis.pipeline();
          for (const ce of criticalEvents) {
            pipeline.rpush(`critical_alert_buffer:${tenantId}`, JSON.stringify({
              machine: ce.machine || ce.label || 'unknown',
              label: ce.label || ce.machine || 'unknown',
              tag: ce.tag || 'CRITICAL',
              category: ce.category || 'SECURITY',
              message: ce.message || '',
              severity: 'critical',
              ts: ce.ts || new Date()
            }));
          }
          await pipeline.exec();
          console.log(`[BulkWorker] Buffered ${criticalEvents.length} critical log(s) for tenant "${tenantId}" alert worker`);
        } catch (bufErr) {
          console.error(`[BulkWorker] Error buffering critical logs for tenant "${tenantId}":`, bufErr.message);
        }
      }
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`[BulkWorker] Transaction error for tenant ${tenantId}:`, err.message);
    } finally {
      client.release();
    }
  }

  // Acknowledge and delete ONLY successfully committed (or unparseable) messages so failed batches are never lost
  // and processed entries do not accumulate indefinitely in Redis RAM.
  if (ackedMessageIds.length > 0) {
    await redis.xack(streamKey, CONSUMER_GROUP, ...ackedMessageIds);
    await redis.xdel(streamKey, ...ackedMessageIds);
  }
}

let isShuttingDown = false;
let activeLoopPromise = null;

async function startWorker() {
  await initGroups();
  console.log(`[BulkWorker] Started consumer ${CONSUMER_NAME}`);

  activeLoopPromise = (async () => {
    while (!isShuttingDown) {
      try {
        // Read up to 100 messages from each stream, blocking for up to 5 seconds
        const streamsArgs = [];
        STREAM_KEYS.forEach(k => streamsArgs.push(k));
        STREAM_KEYS.forEach(() => streamsArgs.push('>')); // '>' means messages never delivered to other consumers in group

        const result = await redis.xreadgroup(
          'GROUP', CONSUMER_GROUP, CONSUMER_NAME,
          'COUNT', 100,
          'BLOCK', 5000,
          'STREAMS',
          ...streamsArgs
        );

        if (result) {
          for (const [streamKey, messages] of result) {
            await processBatch(streamKey, messages);
          }
        }
      } catch (err) {
        if (isShuttingDown) break;
        console.error('[BulkWorker] Read error:', err.message);
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }
  })();

  await activeLoopPromise;
}

async function stopWorker() {
  isShuttingDown = true;
  try {
    if (activeLoopPromise) {
      await Promise.race([
        activeLoopPromise,
        new Promise((resolve) => setTimeout(resolve, 6000))
      ]);
    }
  } finally {
    try { await redis.quit(); } catch (_) { try { redis.disconnect(); } catch (_) {} }
  }
}

module.exports = {
  startWorker,
  stopWorker,
  reloadThreatCache,
  processBatch
};
