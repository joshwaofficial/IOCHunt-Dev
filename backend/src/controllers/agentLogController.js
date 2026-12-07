// ════════════════════════════════════════════════════════════════
// IOC Hunt — Direct Agent Log Ingestion Controller
// ════════════════════════════════════════════════════════════════
// Accepts logs directly from endpoint agents (Scenario 2 or local branch)
// ════════════════════════════════════════════════════════════════


const sseBroadcaster = require('../services/sseBroadcaster');
const { detectNoise, classifySeverity, parseCategory, normalizeToUTC } = require('../utils/ingestHelpers');
const { isAggregator } = require('../config/appMode');
const syncService = require('../modules/aggregator/services/syncService');
const crypto = require('crypto');
const { isIdentifier, isString, sanitizeText } = require('../utils/inputValidator');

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
    const aggregatorName = isAggNode ? (process.env.INSTANCE_NAME || 'aggregator') : 'direct';

    const rows = events
      .filter(e => e && typeof e === 'object' && e.ts && typeof e.message === 'string')
      .map(e => {
        const rawMsg = String(e.message).slice(0, 2000);
        const rawTag = typeof e.tag === 'string' ? e.tag.slice(0, 128) : '';
        const sev = classifySeverity(rawTag, rawMsg);
        return {
          machine,
          ts: normalizeToUTC(e.ts, displayTimezone),
          tag: rawTag,
          severity: sev,
          category: typeof e.category === 'string' ? e.category.slice(0, 64) : parseCategory(rawTag, rawMsg),
          message: rawMsg,
          is_noise: detectNoise(rawTag, rawMsg, sev),
        };
      });

    const tenantPool = await req.getTenantPool();
    const client = await tenantPool.connect();
    
    let uniqueRows = [];
    try {
      // 1. Optimized bulk deduplication using timestamp window and hash lookup (single round-trip query)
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

      if (uniqueRows.length > 0) {
        await client.query('BEGIN');
        
        // 2. Bulk insert events in safe chunks of 1000 to respect Postgres 65535 parameter limit
        const CHUNK_SIZE = 1000;
        for (let i = 0; i < uniqueRows.length; i += CHUNK_SIZE) {
          const slice = uniqueRows.slice(i, i + CHUNK_SIZE);
          const insertValues = [];
          const insertParams = [];
          let pIdx = 1;
          
          for (const e of slice) {
            insertValues.push(`($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, (EXTRACT(EPOCH FROM NOW())::INTEGER), $${pIdx++})`);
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
              !isAggNode
            );
          }

          await client.query(`
            INSERT INTO events (aggregator_name, machine, label, ts, tag, severity, category, message, is_noise, received, is_forwarded)
            VALUES ${insertValues.join(', ')}
          `, insertParams);
        }

        await client.query(`
          INSERT INTO machines (id, aggregator_name, name, label, last_seen, event_count, ip)
          VALUES ($1, $2, $3, $4, NOW(), $5, $6)
          ON CONFLICT(id) DO UPDATE SET
            label       = EXCLUDED.label,
            last_seen   = NOW(),
            event_count = machines.event_count + EXCLUDED.event_count,
            ip          = EXCLUDED.ip
        `, [machine, aggregatorName, machine, safeLabel || machine, uniqueRows.length, clientIp]);

        await client.query('COMMIT');

        // Buffer critical severity logs for SOC email notification background worker
        const criticalEvents = uniqueRows.filter(e => String(e.severity).toLowerCase() === 'critical');
        if (criticalEvents.length > 0) {
          try {
            const { getRedisClient } = require('../config/redisClient');
            const redis = getRedisClient();
            const tenantId = req.tenantId || 'default';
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
            console.log(`[AgentLogController] Buffered ${criticalEvents.length} critical log(s) for tenant "${tenantId}" alert worker`);
          } catch (bufErr) {
            console.error(`[AgentLogController] Error buffering critical logs:`, bufErr.message);
          }
        }
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    if (uniqueRows.length > 0) {
      // Realtime SSE broadcast for analysts (scoped to this tenant)
      const sseTenant = req.tenantId || 'default';
      for (const e of uniqueRows) {
        if (!e.is_noise) {
          sseBroadcaster.broadcast('new_event', { ...e, label: safeLabel || machine, aggregator_name: aggregatorName }, sseTenant);
        }
      }

      // TRIGGER EVENT-DRIVEN SYNC (After successful DB commit)
      syncService.triggerSync();
    }

    return res.json({ success: true, processed: uniqueRows.length });
  } catch (error) {
    console.error('[Agent Ingest Error]', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

module.exports = {
  ingestAgentLogs
};
