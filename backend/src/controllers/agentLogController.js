// ════════════════════════════════════════════════════════════════
// IOC Hunt — Direct Agent Log Ingestion Controller
// ════════════════════════════════════════════════════════════════
// Accepts logs directly from endpoint agents (Scenario 2 or local branch)
// ════════════════════════════════════════════════════════════════


const sseBroadcaster = require('../services/sseBroadcaster');
const { detectNoise, classifySeverity, parseCategory, normalizeToUTC, STRUCTURED_EVENT_COLUMNS, normalizeStructuredFields } = require('../utils/ingestHelpers');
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

async function persistDirectToPostgres(req, machine, safeLabel, clientIp, aggregatorName, isAggNode, rows, agentVersion = '') {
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
          const sf = normalizeStructuredFields(e);
          const basePlaceholders = Array.from({ length: 9 }, () => `$${pIdx++}`).join(', ');
          const fwdPlaceholder = `$${pIdx++}`;
          const colPlaceholders = STRUCTURED_EVENT_COLUMNS.map(() => `$${pIdx++}`).join(', ');
          insertValues.push(`(${basePlaceholders}, (EXTRACT(EPOCH FROM NOW())::INTEGER), ${fwdPlaceholder}, ${colPlaceholders})`);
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
            ...STRUCTURED_EVENT_COLUMNS.map(c => sf[c])
          );
        }

        await client.query(`
          INSERT INTO events (aggregator_name, machine, label, ts, tag, severity, category, message, is_noise, received, is_forwarded, ${STRUCTURED_EVENT_COLUMNS.join(', ')})
          VALUES ${insertValues.join(', ')}
        `, insertParams);
      }
    }

    await client.query(`
      INSERT INTO machines (id, aggregator_name, name, label, last_seen, event_count, ip, agent_version)
      VALUES ($1, $2, $3, $4, NOW(), $5, $6, $7)
      ON CONFLICT(id) DO UPDATE SET
        aggregator_name = EXCLUDED.aggregator_name,
        label           = EXCLUDED.label,
        last_seen       = NOW(),
        event_count     = machines.event_count + EXCLUDED.event_count,
        ip              = EXCLUDED.ip,
        agent_version   = CASE WHEN EXCLUDED.agent_version != '' THEN EXCLUDED.agent_version ELSE machines.agent_version END
    `, [machine, aggregatorName, machine, safeLabel || machine, uniqueRows.length, clientIp, agentVersion || '']);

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
    const { machine, label, events, agent_version } = req.body;
    const safeAgentVersion = typeof agent_version === 'string' ? sanitizeText(agent_version).trim().slice(0, 32) : '';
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
        const sf = normalizeStructuredFields(e);
        return {
          aggregator_name: aggregatorName,
          machine,
          label: safeLabel || machine,
          ts: normalizeToUTC(e.ts, displayTimezone),
          tag: rawTag,
          severity: sev,
          category: typeof e.category === 'string' ? e.category.slice(0, 64) : parseCategory(rawTag, rawMsg),
          message: rawMsg,
          is_noise: detectNoise(rawTag, rawMsg, sev),
          is_forwarded: !isAggNode,
          ...sf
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
      agent_version: safeAgentVersion,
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
      const persistedRows = await persistDirectToPostgres(req, machine, safeLabel, clientIp, aggregatorName, isAggNode, uniqueRows, safeAgentVersion);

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
