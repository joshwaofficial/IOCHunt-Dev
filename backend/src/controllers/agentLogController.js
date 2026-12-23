// ════════════════════════════════════════════════════════════════
// IOC Hunt — Direct Agent Log Ingestion Controller
// ════════════════════════════════════════════════════════════════
// Accepts logs directly from endpoint agents (Scenario 2 or local branch)
// ════════════════════════════════════════════════════════════════


const sseBroadcaster = require('../services/sseBroadcaster');
const { detectNoise, classifySeverity, parseCategory, normalizeToUTC } = require('../utils/ingestHelpers');
const { isAggregator } = require('../config/appMode');
const syncService = require('../modules/aggregator/services/syncService');
const { publishToStream } = require('../services/redisIngestion');
const crypto = require('crypto');
const { isIdentifier, sanitizeText } = require('../utils/inputValidator');

const CENTRAL_CHATTER_PATTERNS = [
  /\bNo new lines\b/i,
  /\bTick\s*[—–-]/i,
  /\bNew lines:/i,
  /\bParsed events:/i,
  /\bShipped\s+\d+\s+event(?:\(s\)|s)?(?![a-z0-9_])/i,
  /\bShipping disabled\b/i
];

function isCentralChatter(tag, message) {
  if (String(tag || '').trim().toUpperCase() !== '[CENTRAL]') return false;
  const msg = String(message || '').trim();
  return CENTRAL_CHATTER_PATTERNS.some(re => re.test(msg));
}

function isGenericPolicyApplied(tag, message) {
  if (String(tag || '').trim().toUpperCase() !== '[POLICY]') return false;
  const msg = String(message || '').trim();
  return msg.startsWith('Applied machine-specific policy') || msg.startsWith('Applied group policy:');
}

function _normalizeOptionalStr(val, maxLen) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function _normalizeSha256(val) {
  if (typeof val !== 'string') return null;
  const clean = val.trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(clean) ? clean : null;
}

function _normalizeDomain(val) {
  if (typeof val !== 'string') return null;
  let d = val.trim().toLowerCase();
  if (!d) return null;
  if (d.startsWith('http://') || d.startsWith('https://')) {
    try { d = new URL(d).hostname.toLowerCase(); } catch (_) {}
  }
  return d ? d.slice(0, 255) : null;
}

function dedupeBatchInMemory(rows) {
  const seen = new Set();
  const unique = [];
  for (const r of rows) {
    const msgHash = crypto.createHash('md5').update(r.message).digest('hex');
    const key = `${r.ts}|${r.tag}|${msgHash}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(r);
    }
  }
  return unique;
}

async function persistDirectToPostgres(req, machine, safeLabel, clientIp, aggregatorName, isAggNode, rows) {
  const tenantPool = await req.getTenantPool();
  const client = await tenantPool.connect();

  let uniqueRows = [];
  try {
    if (rows.length > 0) {
      const timestamps = rows.map(r => r.ts).filter(Boolean);
      const existingSet = new Set();

      const toIsoDate = (val) => {
        try {
          const d = new Date(val);
          return isNaN(d.getTime()) ? String(val || '') : d.toISOString();
        } catch (_) {
          return String(val || '');
        }
      };

      if (timestamps.length > 0) {
        const minTs = timestamps.reduce((a, b) => a < b ? a : b);
        const maxTs = timestamps.reduce((a, b) => a > b ? a : b);

        try {
          const existingRes = await client.query(
            'SELECT ts, tag, md5(message) as msg_hash FROM events WHERE machine=$1 AND ts >= $2 AND ts <= $3',
            [machine, minTs, maxTs]
          );
          for (const er of existingRes.rows) {
            existingSet.add(`${toIsoDate(er.ts)}|${er.tag}|${er.msg_hash}`);
          }
        } catch (_) {}
      }

      for (const r of rows) {
        const msgHash = crypto.createHash('md5').update(r.message).digest('hex');
        const key = `${toIsoDate(r.ts)}|${r.tag}|${msgHash}`;
        if (!existingSet.has(key)) {
          existingSet.add(key);
          uniqueRows.push(r);
        }
      }
    }

    await client.query('BEGIN');

    if (uniqueRows.length > 0) {
      const CHUNK_SIZE = 1000;
      for (let i = 0; i < uniqueRows.length; i += CHUNK_SIZE) {
        const slice = uniqueRows.slice(i, i + CHUNK_SIZE);
        const insertValues = [];
        const insertParams = [];
        let pIdx = 1;

        for (const e of slice) {
          insertValues.push(`($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, (EXTRACT(EPOCH FROM NOW())::INTEGER), $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++})`);
          insertParams.push(
            aggregatorName,
            e.machine,
            safeLabel || e.machine,
            e.ts,
            e.tag,
            e.severity,
            e.category,
            e.message,
            e.is_noise,
            !isAggNode,
            e.event_source || null,
            e.file_path || null,
            e.sha256 || null,
            e.source_url || null,
            e.domain || null,
            e.signer || null,
            e.user_name || null
          );
        }

        await client.query(`
          INSERT INTO events (
            aggregator_name, machine, label, ts, tag, severity, category, message, is_noise, received, is_forwarded,
            event_source, file_path, sha256, source_url, domain, signer, user_name
          )
          VALUES ${insertValues.join(', ')}
        `, insertParams);
      }
    }

    await client.query(`
      INSERT INTO machines (id, aggregator_name, name, label, last_seen, event_count, ip)
      VALUES ($1, $2, $3, $4, NOW(), $5, $6)
      ON CONFLICT(id) DO UPDATE SET
        aggregator_name = EXCLUDED.aggregator_name,
        label           = EXCLUDED.label,
        last_seen       = NOW(),
        event_count     = machines.event_count + EXCLUDED.event_count,
        ip              = EXCLUDED.ip
    `, [machine, aggregatorName, machine, safeLabel || machine, uniqueRows.length, clientIp]);

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  return uniqueRows;
}

async function ingestAgentLogs(req, res) {
  try {
    const { machine, label, events } = req.body;
    if (!isIdentifier(machine, 1, 128)) {
      return res.status(400).json({ error: 'Invalid machine identifier' });
    }

    // Zero-Trust Machine Identity Enforcement (INT-PT-H-003 & INT-PT-H-004)
    if (req.isAgentKey && req.boundMachine && req.boundMachine.toUpperCase() !== 'UNNAMED-ENDPOINT') {
      if (req.boundMachine.toLowerCase() !== machine.trim().toLowerCase()) {
        try {
          const { logSecurityEvent, SEVERITY } = require('../services/auditLogService');
          const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
            .split(',')[0].trim().replace(/^::ffff:/, '').slice(0, 45);
          logSecurityEvent({
            event: 'AGENT_MACHINE_SPOOF_ATTEMPT',
            severity: SEVERITY.CRITICAL,
            ip: clientIp,
            tenantId: req.tenantId || 'unknown',
            detail: {
              reason: `Machine identity mismatch: Key bound to '${req.boundMachine}', but submitted logs for '${machine}'`,
              reportedMachine: machine,
              boundMachine: req.boundMachine,
              path: req.originalUrl || req.url
            }
          });
        } catch (_) {}
        return res.status(403).json({
          error: 'Forbidden: Machine identity mismatch. This agent key is permanently bound to another endpoint.'
        });
      }
    }

    if (!Array.isArray(events)) {
      return res.status(400).json({ error: 'events must be an array' });
    }
    const MAX_BATCH_EVENTS = 25000;
    if (events.length > MAX_BATCH_EVENTS) {
      return res.status(400).json({ error: `Exceeded maximum events per batch (${MAX_BATCH_EVENTS})` });
    }

    const safeLabel = typeof label === 'string' ? sanitizeText(label).slice(0, 128) : machine;

    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
      .split(',')[0].trim().replace(/^::ffff:/, '').slice(0, 45);

    const displayTimezone = 'UTC';
    const isAggNode = isAggregator();
    const aggregatorName = isAggNode ? (process.env.AGGREGATOR_NAME || process.env.INSTANCE_NAME || 'aggregator') : 'direct';

    const rows = events
      .filter(e => {
        if (!e || typeof e !== 'object' || !e.ts || typeof e.message !== 'string') return false;
        const rawTag = typeof e.tag === 'string' ? e.tag.slice(0, 128) : '';
        const rawMsg = String(e.message).slice(0, 2000);
        return !isCentralChatter(rawTag, rawMsg);
      })
      .map(e => {
        const rawMsg = String(e.message).slice(0, 2000);
        const rawTag = typeof e.tag === 'string' ? e.tag.slice(0, 128) : '';
        const sev = classifySeverity(rawTag, rawMsg);
        const rawSeverity = typeof e.severity === 'string' ? e.severity.trim().toLowerCase() : '';
        const allowedSev = new Set(['info', 'low', 'medium', 'high', 'critical']);
        const finalSev = (sev === 'info' && allowedSev.has(rawSeverity)) ? rawSeverity : sev;
        const sourceUrl = _normalizeOptionalStr(e.source_url, 500);
        const domain = _normalizeDomain(e.domain || sourceUrl);
        return {
          aggregator_name: aggregatorName,
          machine,
          label: safeLabel || machine,
          ts: normalizeToUTC(e.ts, displayTimezone),
          tag: rawTag,
          severity: finalSev,
          category: typeof e.category === 'string' ? e.category.slice(0, 64) : parseCategory(rawTag, rawMsg),
          message: rawMsg,
          is_noise: detectNoise(rawTag, rawMsg, finalSev),
          is_forwarded: !isAggNode,
          event_source: _normalizeOptionalStr(e.event_source, 32),
          file_path: _normalizeOptionalStr(e.file_path, 500),
          sha256: _normalizeSha256(e.sha256 || e.file_hash),
          source_url: sourceUrl,
          domain,
          signer: _normalizeOptionalStr(e.signer, 128),
          user_name: _normalizeOptionalStr(e.user_name || e.user, 128)
        };
      });

    const tenantId = req.tenantId || (isAggNode ? 'aggregator' : 'default');

    let filteredRows = rows;
    if (rows.some(e => isGenericPolicyApplied(e.tag, e.message))) {
      let allowPolicyApplied = false;
      try {
        const { getRedisClient, isRedisConnected } = require('../config/redisClient');
        if (isRedisConnected()) {
          const consumed = await getRedisClient().del(`policy_changed:${tenantId}:${machine.toLowerCase()}`);
          allowPolicyApplied = Number(consumed) > 0;
        }
      } catch (_) {}
      if (!allowPolicyApplied) {
        filteredRows = rows.filter(e => !isGenericPolicyApplied(e.tag, e.message));
      }
    }

    const uniqueRows = dedupeBatchInMemory(filteredRows);

    let queuedViaRedis = false;
    const heartbeatItem = {
      _type: 'agent_heartbeat',
      id: machine,
      aggregator_name: aggregatorName,
      name: machine,
      label: safeLabel || machine,
      ip: clientIp,
      event_count_delta: uniqueRows.length
    };
    const streamItems = uniqueRows.length > 0
      ? [...uniqueRows, heartbeatItem]
      : [heartbeatItem];

    try {
      await publishToStream('ingest:agent', tenantId, streamItems);
      queuedViaRedis = true;
    } catch (redisErr) {
      console.warn(`[AgentLogController] Redis Stream unavailable, falling back to direct Postgres write: ${redisErr.message}`);
      const persistedRows = await persistDirectToPostgres(req, machine, safeLabel, clientIp, aggregatorName, isAggNode, uniqueRows);

      // Buffer critical severity logs only on fallback path (bulkWorker handles it on Redis path)
      // Skip on Aggregator nodes because criticalAlertWorker does not run in aggregator mode
      const criticalEvents = isAggNode ? [] : persistedRows.filter(e => String(e.severity).toLowerCase() === 'critical');
      if (criticalEvents.length > 0) {
        try {
          const { getRedisClient } = require('../config/redisClient');
          const redis = getRedisClient();
          const pipeline = redis.pipeline();
          for (const ce of criticalEvents) {
            pipeline.rpush(`critical_alert_buffer:${tenantId}`, JSON.stringify({
              machine: ce.machine,
              label: safeLabel || ce.machine,
              tag: ce.tag || 'CRITICAL',
              category: ce.category || 'SECURITY',
              message: ce.message || '',
              severity: 'critical',
              ts: ce.ts || new Date()
            }));
          }
          await pipeline.exec();
        } catch (_) {}
      }

      if (persistedRows.length > 0) {
        syncService.triggerSync();
      }
    }

    // Realtime SSE broadcast for analysts (scoped to this tenant)
    if (uniqueRows.length > 0) {
      const sseTenant = req.tenantId || 'default';
      for (const e of uniqueRows) {
        if (!e.is_noise) {
          sseBroadcaster.broadcast('new_event', { ...e, label: safeLabel || machine, aggregator_name: aggregatorName }, sseTenant);
        }
      }
    }

    return res.json({ success: true, processed: uniqueRows.length, queued: queuedViaRedis });
  } catch (error) {
    console.error('[Agent Ingest Error]', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

module.exports = {
  ingestAgentLogs,
  isCentralChatter
};
