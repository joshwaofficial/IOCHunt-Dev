const Machine = require('../models/Machine');
const appMode = require('../config/appMode');
const { isIdentifier } = require('../utils/inputValidator');

/**
 * Get all machines/clients
 */
async function getAllMachines(req, res) {
  try {
    // If request comes from an agent key (e.g. Test Connection), only return connection confirmation (INT-PT-L-001)
    if (req.isAgentKey) {
      const reportedMachine = req.headers['x-machine-name'] || req.headers['x-hostname'] || null;
      return res.status(200).json({
        status: 'connected',
        machine: reportedMachine || 'ok',
        timestamp: Math.floor(Date.now() / 1000)
      });
    }

    const machines = await Machine.getAllMachines(req.queryTenant);
    return res.status(200).json({ data: machines });
  } catch (error) {
    console.error('[Machine Error] Failed to get machines:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * Get a specific machine's policy
 */
async function getMachinePolicy(req, res) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ error: 'Machine ID is required' });

    if (req.isAgentKey && req.boundMachine && req.boundMachine.toLowerCase() !== id.toLowerCase()) {
      return res.status(403).json({ error: 'Forbidden: Access to other machine policy denied' });
    }

    const policy = await Machine.getPolicy(req.queryTenant, id);
    return res.status(200).json({ data: policy || {} });
  } catch (error) {
    console.error('[Machine Error] Failed to get machine policy:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * Update a machine's policy (Admin only)
 */
async function updateMachinePolicy(req, res) {
  try {
    if (appMode.isAggregator()) {
      return res.status(403).json({ error: 'Policies are managed centrally. This instance is read-only.' });
    }
    const { id } = req.params;
    const policyData = req.body;

    if (!id || !policyData) {
      return res.status(400).json({ error: 'Machine ID and policy data are required' });
    }

    await Machine.updatePolicy(req.queryTenant, id, policyData);
    return res.status(200).json({ message: 'Policy updated successfully' });
  } catch (error) {
    console.error('[Machine Error] Failed to update policy:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * Get clients status and risk logic
 */
async function getClients(req, res) {
  try {
    if (!req.session || req.isAgentKey || req.authType === 'tenant_agent' || req.authType === 'aggregator_agent') {
      return res.status(403).json({ error: 'Forbidden: Authenticated user session required to view client directory' });
    }
    let from, to;
    if (req.query.from && req.query.to && req.query.from !== 'undefined' && req.query.to !== 'undefined') {
      from = req.query.from;
      to = req.query.to;
    } else if (req.query.hours === 'today' || req.query.range === 'today') {
      to = new Date().toISOString();
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      from = d.toISOString();
    } else {
      const rawHours = Number(req.query.hours);
      const hours = (!isNaN(rawHours) && rawHours > 0) ? rawHours : 168;
      to = new Date().toISOString();
      from = new Date(Date.now() - hours * 3600000).toISOString();
    }
    const now = Math.floor(Date.now() / 1000);

    let machinesQuery = 'SELECT * FROM machines ORDER BY last_seen DESC';
    const machinesRes = await req.queryTenant(machinesQuery);
    const machines = machinesRes.rows;

    const [incidentsRes, statsRes, policiesRes] = await Promise.all([
      req.queryTenant(
        `SELECT LOWER(e.machine) AS machine_key, COUNT(DISTINCT i.id) AS count
         FROM incidents i
         JOIN incident_events ie ON i.id = ie.incident_id
         JOIN events e ON ie.event_id = e.id
         WHERE i.status != 'resolved'
         GROUP BY LOWER(e.machine)`
      ),
      req.queryTenant(
        `SELECT
          LOWER(machine) AS machine_key,
          COUNT(*) AS total_recent,
          SUM(CASE WHEN LOWER(severity) = 'critical' THEN 1 ELSE 0 END) AS critical,
          SUM(CASE WHEN LOWER(severity) = 'high' THEN 1 ELSE 0 END) AS high,
          SUM(CASE WHEN category IN ('DOMAIN','ADCS') OR tag ILIKE '%DCSYNC%' OR tag ILIKE '%KERBEROAST%' OR tag ILIKE '%SPRAY%' OR tag ILIKE '%NTLM-BRUTE%' THEN 1 ELSE 0 END) AS ad_events
         FROM events
         WHERE ts >= $1
         GROUP BY LOWER(machine)`,
        [from]
      ),
      req.queryTenant(
        `SELECT LOWER(machine) AS machine_key, MAX(updated_at) AS updated_at
         FROM policies
         GROUP BY LOWER(machine)`
      )
    ]);

    const incidentMap = new Map();
    for (const r of incidentsRes.rows) {
      incidentMap.set(r.machine_key, parseInt(r.count || 0, 10));
    }

    const statsMap = new Map();
    for (const r of statsRes.rows) {
      statsMap.set(r.machine_key, r);
    }

    const policyMap = new Map();
    for (const r of policiesRes.rows) {
      policyMap.set(r.machine_key, r.updated_at || 0);
    }

    const clients = [];
    for (const m of machines) {
      const mKey = String(m.id || '').toLowerCase();
      const lastSeenEpoch = m.last_seen ? Math.floor(new Date(m.last_seen).getTime() / 1000) : 0;
      const diff = now - lastSeenEpoch;
      // Online strictly if last_seen was in the last 300 seconds (5m) and not in the future (allowing up to 30s clock skew)
      const isOnline = lastSeenEpoch > 0 && diff >= -30 && diff <= 300;

      const incidentsCount = incidentMap.get(mKey) || 0;
      const mStats = statsMap.get(mKey);
      const totalRecent = parseInt(mStats?.total_recent || 0, 10);
      const criticalCount = parseInt(mStats?.critical || 0, 10);
      const highCount = parseInt(mStats?.high || 0, 10);
      const adEventsCount = parseInt(mStats?.ad_events || 0, 10);

      const lastPolicyUpdate = policyMap.get(mKey) || 0;

      let pendingUpdates = false;
      if (lastPolicyUpdate > 0 && lastPolicyUpdate > lastSeenEpoch) {
        pendingUpdates = true;
      }

      let riskScore = 0;
      if (incidentsCount > 0) riskScore += 50;
      if (criticalCount > 0) riskScore += 30;
      if (highCount > 0) riskScore += 15;
      if (adEventsCount > 0) riskScore += 10;
      if (m.os && m.os.toLowerCase().includes('windows 7')) riskScore += 20;
      if (!isOnline && (now - lastSeenEpoch) > 86400 * 7) riskScore += 10;

      const finalRisk = Math.min(riskScore, 100);
      const riskLabel = finalRisk >= 75 ? 'Critical' : finalRisk >= 50 ? 'High' : finalRisk >= 25 ? 'Medium' : 'Low';
      const statusCol = isOnline ? '#22c55e' : '#64748b';

      clients.push({
        id: m.id,
        label: m.label || m.name || m.id,
        ip: m.ip || '-',
        os: m.os || 'unknown',
        status: isOnline ? 'Online' : 'Offline',
        statusCol: statusCol,
        last_seen_str: m.last_seen,
        total_recent: totalRecent,
        critical: criticalCount,
        high: highCount,
        ad_events: adEventsCount,
        risk: finalRisk,
        riskLabel: riskLabel,
        pending_updates: pendingUpdates,
        aggregator: m.aggregator_name || 'direct'
      });
    }

    res.json({ clients });
  } catch (error) {
    console.error('[Machine Error] Failed to get clients list:', error);
    res.status(500).json({ error: 'Server error' });
  }
}

const { getUtcDateAndMinute, emptyBitmap, decodeBitmap } = require('../utils/uptimeBitmap');

/**
 * Get daily minute-by-minute Online/Offline timeline for a machine
 * GET /api/machines/:id/uptime?date=YYYY-MM-DD
 */
async function getMachineUptime(req, res) {
  try {
    if (!req.session || req.isAgentKey || req.authType === 'tenant_agent' || req.authType === 'aggregator_agent') {
      return res.status(403).json({ error: 'Forbidden: Authenticated user session required to view machine uptime' });
    }
    const rawId = req.params.id;
    if (!isIdentifier(rawId, 1, 255)) {
      return res.status(400).json({ error: 'Invalid machine identifier' });
    }
    const machineId = rawId.trim();

    let dayDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    if (!dayDate) {
      dayDate = getUtcDateAndMinute(new Date()).dayDate;
    } else if (!/^\d{4}-\d{2}-\d{2}$/.test(dayDate)) {
      return res.status(400).json({ error: 'Invalid date format (expected YYYY-MM-DD)' });
    }

    let bitmapBuf = emptyBitmap();
    let recentDates = [];
    try {
      const [rowRes, datesRes] = await Promise.all([
        req.queryTenant(
          'SELECT bitmap FROM machine_daily_uptime WHERE LOWER(machine) = LOWER($1) AND day_date = $2::date LIMIT 1',
          [machineId, dayDate]
        ),
        req.queryTenant(
          'SELECT day_date FROM machine_daily_uptime WHERE LOWER(machine) = LOWER($1) ORDER BY day_date DESC LIMIT 14',
          [machineId]
        )
      ]);
      if (rowRes.rows.length > 0 && rowRes.rows[0].bitmap) {
        bitmapBuf = rowRes.rows[0].bitmap;
      }
      recentDates = (datesRes.rows || []).map(r => {
        const v = r.day_date;
        return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
      });
    } catch (dbErr) {
      // If table not created yet on an older DB, return empty timeline cleanly
      if (!String(dbErr.message || '').includes('machine_daily_uptime')) {
        throw dbErr;
      }
    }

    const decoded = decodeBitmap(bitmapBuf, dayDate);
    return res.json({
      machine: machineId,
      ...decoded,
      recentDates
    });
  } catch (error) {
    console.error('[Machine Error] Failed to get machine uptime:', error);
    res.status(500).json({ error: 'Server error' });
  }
}

module.exports = {
  getAllMachines,
  getMachinePolicy,
  updateMachinePolicy,
  getClients,
  getMachineUptime
};
