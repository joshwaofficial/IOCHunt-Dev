const syncService = require("../modules/aggregator/services/syncService");

// ════════════════════════════════════════════════════════════════
// IOC Hunt — Ingestion Controller (Central Server Hub)
// ════════════════════════════════════════════════════════════════
// Receives batched, gzipped log streams from branch aggregators
// ════════════════════════════════════════════════════════════════

const zlib = require('zlib');
const crypto = require('crypto');
const sseBroadcaster = require('../services/sseBroadcaster');
const { publishToStream } = require('../services/redisIngestion');
const { normalizeToUTC, normalizeStructuredFields } = require('../utils/ingestHelpers');
const { isString, isPositiveInteger, parseSafeInt, isIdentifier, isEnum } = require('../utils/inputValidator');

const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

const batchIngest = async (req, res) => {
  try {
    // 1. Verify aggregator API key
    const rawApiKey = req.headers['x-aggregator-key'] || req.headers['x-api-key'];
    if (!isString(rawApiKey, 1, 256)) return res.status(401).json({ error: 'Missing or invalid API key header' });
    const apiKey = rawApiKey.trim();

    let isAggregatorClient = false;
    let aggregatorName = null;
    let aggResult = await req.queryControlPlane(
      'SELECT tenant_id as id, company_name, status FROM tenants WHERE api_key_hash = $1',
      [hash(apiKey)]
    );

    if (aggResult.rows.length === 0) {
      aggResult = await req.queryControlPlane(
        'SELECT name as id, display_name, tenant_id, status FROM aggregators WHERE api_key_hash = $1',
        [hash(apiKey)]
      );
      if (aggResult.rows.length > 0) {
        isAggregatorClient = true;
        aggregatorName = aggResult.rows[0].id;
      }
    }

    if (aggResult.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid API key' });
    }

    const tenant = aggResult.rows[0];
    if (tenant.status !== 'active') {
      return res.status(403).json({ error: 'Account is not active' });
    }
    
    // For aggregators: resolve to the owning tenant so logs and policies route to the dedicated DB
    // For tenants: use the tenant_id directly
    if (isAggregatorClient) {
      req.tenantId = tenant.tenant_id || 'default';
    } else {
      req.tenantId = tenant.id;
    }

    // 2. Decompress gzip with size limits to prevent zip bombs
    if (!Buffer.isBuffer(req.body)) {
      return res.status(400).json({ error: 'Payload must be a binary gzip stream' });
    }
    if (req.body.length > 25 * 1024 * 1024) {
      return res.status(413).json({ error: 'Payload exceeds maximum compressed size of 25MB' });
    }

    let raw;
    try {
      raw = zlib.gunzipSync(req.body, { maxOutputLength: 100 * 1024 * 1024 });
    } catch (e) {
      return res.status(400).json({ error: 'Invalid gzip payload or uncompressed size exceeded' });
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return res.status(400).json({ error: 'Payload is not valid JSON' });
    }

    if (!data || typeof data !== 'object') {
      return res.status(400).json({ error: 'JSON payload must be an object' });
    }

    if (!Array.isArray(data.events) || !Array.isArray(data.machines)) {
      return res.status(400).json({ error: 'Payload must contain events[] and machines[] arrays' });
    }

    if (data.events.length > 10000 || data.machines.length > 5000) {
      return res.status(400).json({ error: 'Batch limits exceeded (max 10000 events, 5000 machines)' });
    }

    // 3. Bulk insert events (explicitly tagged with _type for deterministic bulkWorker routing)
    if (data.events.length > 0) {
      await publishToStream('ingest:agent', req.tenantId, data.events.map(e => {
        let sev = e.severity;
        const tag = (e.tag || '').toUpperCase();
        const msg = (e.message || '').toUpperCase();
        if (tag.includes('BEHAVIORAL-IOC') || msg.includes('BEHAVIORAL-IOC') || tag.includes('BEHAVIORAL')) {
          sev = 'medium';
        }
        return {
          ...e,
          ...normalizeStructuredFields(e),
          _type: 'event',
          severity: sev,
          aggregator_name: isAggregatorClient ? aggregatorName : (e.aggregator_name || 'direct'),
          ts: normalizeToUTC(e.ts) || new Date()
        };
      }));
    }

    // 4. Ingest firewall events (route via ingest:syslog + explicit _type tag)
    if (data.fw_events && data.fw_events.length > 0) {
      await publishToStream('ingest:syslog', req.tenantId, data.fw_events.map(e => ({
        ...e,
        _type: 'fw_event',
        aggregator_name: isAggregatorClient ? aggregatorName : (e.aggregator_name || 'direct'),
        ts: normalizeToUTC(e.ts) || new Date()
      })));
    }

    // 5. Ingest machines (explicitly tagged with _type: 'machine')
    if (data.machines && data.machines.length > 0) {
      await publishToStream('ingest:agent', req.tenantId, data.machines.map(m => ({
        ...m,
        _type: 'machine',
        aggregator_name: isAggregatorClient ? aggregatorName : (m.aggregator_name || 'direct')
      })));
    }

    // 5.5 Process machine policies (current_json from agent) in a single batched upsert
    if (data.policies && data.policies.length > 0) {
      const tenantPool = await req.getTenantPool();
      const client = await tenantPool.connect();
      try {
        await client.query('BEGIN');
        const existingPoliciesRes = await client.query('SELECT machine FROM policies');
        const existingMachineMap = new Map();
        for (const row of existingPoliciesRes.rows) {
          if (row.machine) {
            existingMachineMap.set(row.machine.toLowerCase(), row.machine);
          }
        }

        const dedupedPolicies = new Map();
        for (const p of data.policies) {
          if (!p || !p.machine) continue;
          const canonical = existingMachineMap.get(String(p.machine).toLowerCase()) || p.machine;
          dedupedPolicies.set(canonical, {
            machine: canonical,
            current_json: p.current_json,
            applied_at: p.applied_at
          });
        }

        const policyRows = Array.from(dedupedPolicies.values());
        const CHUNK_SIZE = 1000;
        for (let i = 0; i < policyRows.length; i += CHUNK_SIZE) {
          const slice = policyRows.slice(i, i + CHUNK_SIZE);
          const vals = [];
          const params = [];
          let pIdx = 1;
          for (const p of slice) {
            vals.push(`($${pIdx++}, '{}', $${pIdx++}, $${pIdx++})`);
            params.push(p.machine, p.current_json, p.applied_at);
          }
          await client.query(`
            INSERT INTO policies (machine, policy_json, current_json, applied_at)
            VALUES ${vals.join(', ')}
            ON CONFLICT (machine) DO UPDATE SET
              current_json = EXCLUDED.current_json,
              applied_at = CASE WHEN COALESCE(policies.updated_at, 0) > COALESCE(EXCLUDED.applied_at, 0) THEN policies.applied_at ELSE EXCLUDED.applied_at END
          `, params);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    // 7. Update aggregator heartbeat in control plane registry
    const totalAgents = data.total_agents !== undefined ? data.total_agents : data.machines.length;
    if (isAggregatorClient && aggregatorName) {
      await req.queryControlPlane(
        'UPDATE aggregators SET last_sync = NOW(), agent_count = $1 WHERE name = $2',
        [totalAgents, aggregatorName]
      ).catch((hbErr) => {
        console.warn('[IngestController] Failed to update aggregator heartbeat:', hbErr.message);
      });
    }

    // 8. SSE Broadcast (scoped to tenant with accurate aggregator_name & display name)
    data.events.forEach(e => {
      if (e.severity === 'critical' || e.severity === 'high') {
        sseBroadcaster.broadcast(
          'new_event',
          { ...e, aggregator_name: isAggregatorClient ? aggregatorName : (e.aggregator_name || 'direct') },
          req.tenantId
        );
      }
    });

    sseBroadcaster.broadcast('aggregator_update', {
      name: isAggregatorClient ? (tenant.display_name || aggregatorName) : (tenant.company_name || tenant.id),
      aggregator_name: isAggregatorClient ? aggregatorName : 'direct',
      last_sync: new Date(),
      agent_count: totalAgents
    }, req.tenantId);

    // 9. Fetch global policies and groups to send back to aggregator
    const globalPoliciesRes = await req.queryTenant('SELECT machine, policy_json, updated_at FROM policies WHERE policy_json IS NOT NULL');
    const polGroupsRes = await req.queryTenant('SELECT id, name, policy_json, updated_at FROM pol_groups');
    const machineGroupsRes = await req.queryTenant('SELECT machine, group_id FROM machine_groups');

    console.log(`[IngestController] Sending ${globalPoliciesRes.rows.length} policies down to aggregator`);

    res.json({
      success: true,
      ingested: data.events.length,
      sync_data: {
        global_policies: globalPoliciesRes.rows,
        pol_groups: polGroupsRes.rows,
        machine_groups: machineGroupsRes.rows
      }
    });
  } catch (error) {
    console.error('[Ingest Batch Error]', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const ingestEvents = async (req, res) => {
  try {
    const authHeader = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing or invalid Authorization header' });
    }
    const apiKey = authHeader.split(' ')[1];
    if (!apiKey) {
      return res.status(401).json({ error: 'Invalid Authorization header format' });
    }

    const aggResult = await req.queryControlPlane(
      'SELECT * FROM tenants WHERE api_key_hash = $1 AND status = $2',
      [hash(apiKey.trim()), 'active']
    );

    if (aggResult.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid API key' });
    }

    const tenant = aggResult.rows[0];
    req.tenantId = tenant.tenant_id;

    const { machine, label, events } = req.body;
    if (!isIdentifier(machine, 1, 128)) {
      return res.status(400).json({ error: 'Invalid machine identifier' });
    }
    if (!Array.isArray(events)) {
      return res.status(400).json({ error: 'Payload must contain events[] array' });
    }
    const MAX_EVENTS_BATCH = 25000;
    if (events.length > MAX_EVENTS_BATCH) {
      return res.status(400).json({ error: `Exceeded maximum events per batch (${MAX_EVENTS_BATCH})` });
    }

    const safeLabel = typeof label === 'string' ? label.slice(0, 128) : machine;

    if (events.length > 0) {
      await publishToStream('ingest:agent', tenant.tenant_id, events.map(e => {
        let sev = e.severity;
        const tag = (e.tag || '').toUpperCase();
        const msg = (e.message || '').toUpperCase();
        if (tag.includes('BEHAVIORAL-IOC') || msg.includes('BEHAVIORAL-IOC') || tag.includes('BEHAVIORAL')) {
          sev = 'medium';
        }
        return {
          ...e,
          severity: sev,
          machine,
          label: safeLabel,
          aggregator_name: 'direct',
          ts: normalizeToUTC(e.ts) || new Date()
        };
      }));
    }

    events.forEach(e => {
      if (!e.is_noise) {
        sseBroadcaster.broadcast('new_event', { ...e, machine, label: safeLabel, aggregator_name: 'direct' }, tenant.tenant_id);
      }
    });

    res.json({ success: true, ingested: events.length });
  } catch (error) {
    console.error('[Ingest Events Error]', error);
    res.status(500).json({ error: 'Server error' });
  }
};

const getAggregatorIncidents = async (req, res) => {
  try {
    const { aggregator_name, severity, status, limit = 50 } = req.query;
    let queryText = 'SELECT * FROM incidents WHERE 1=1';
    const params = [];
    let pIdx = 1;

    if (aggregator_name) {
      if (!isString(aggregator_name, 1, 64)) {
        return res.status(400).json({ error: 'Invalid aggregator_name' });
      }
      queryText += ` AND aggregator_name = $${pIdx++}`;
      params.push(aggregator_name.trim());
    }
    if (severity) {
      const validSeverities = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFORMATIONAL'];
      const sevUpper = String(severity).toUpperCase().trim();
      if (!validSeverities.includes(sevUpper)) {
        return res.status(400).json({ error: 'Invalid severity value' });
      }
      queryText += ` AND severity = $${pIdx++}`;
      params.push(sevUpper);
    }
    if (status) {
      const validStatuses = ['OPEN', 'INVESTIGATING', 'RESOLVED', 'CLOSED'];
      const statUpper = String(status).toUpperCase().trim();
      if (!validStatuses.includes(statUpper)) {
        return res.status(400).json({ error: 'Invalid status value' });
      }
      queryText += ` AND status = $${pIdx++}`;
      params.push(statUpper);
    }

    const safeLimit = parseSafeInt(limit, 50, 1, 500);
    queryText += ` ORDER BY created_at DESC LIMIT $${pIdx}`;
    params.push(safeLimit);

    const result = await req.queryTenant(queryText, params);
    res.json({ incidents: result.rows });
  } catch (error) {
    console.error('[Get Aggregator Incidents Error]', error);
    res.status(500).json({ error: 'Failed to retrieve aggregator incidents' });
  }
};

const getAggregatorIncidentSummary = async (req, res) => {
  try {
    const result = await req.queryTenant(`
      SELECT 
        COUNT(*) as total,
        COUNT(CASE WHEN status = 'OPEN' THEN 1 END) as open,
        COUNT(CASE WHEN status = 'INVESTIGATING' THEN 1 END) as investigating,
        COUNT(CASE WHEN status = 'RESOLVED' THEN 1 END) as resolved,
        COUNT(CASE WHEN severity = 'CRITICAL' THEN 1 END) as critical,
        COUNT(CASE WHEN severity = 'HIGH' THEN 1 END) as high
      FROM incidents
    `);
    res.json(result.rows[0] || {});
  } catch (error) {
    console.error('[Incident Summary Error]', error);
    res.status(500).json({ error: 'Failed to retrieve incident summary' });
  }
};

const getAggregatorIncident = async (req, res) => {
  try {
    if (!isPositiveInteger(req.params.id)) {
      return res.status(400).json({ error: 'Invalid incident ID' });
    }
    const incidentId = parseInt(req.params.id, 10);

    const result = await req.queryTenant('SELECT * FROM incidents WHERE id = $1', [incidentId]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Incident not found' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('[Get Incident Error]', error);
    res.status(500).json({ error: 'Failed to retrieve incident' });
  }
};

module.exports = {
  batchIngest,
  ingestEvents,
  getAggregatorIncidents,
  getAggregatorIncidentSummary,
  getAggregatorIncident
};
