const Event = require('../models/Event');
const appMode = require('../config/appMode');
const { parseAdEvent, parseMaliciousEvent, parseUsbEvent, parseUserEvent, parseNetworkEvent } = require('../utils/eventParsers');
const { parseSafeInt } = require('../utils/inputValidator');

/**
 * Resolves the effective aggregator to query based on user role and request query parameters.
 * - On an Aggregator node: returns query.aggregator or null (the isolated local DB holds only this node's events)
 * - On Central Server: Admins can view all (null) or filter by query.aggregator
 * - If Aggregator Admin on Central Server: Can ONLY view their own aggregator_name
 */
function getEffectiveAggregator(req) {
  if (appMode.isAggregator()) {
    return req.query.aggregator || null;
  }
  if (req.session && req.session.role?.toUpperCase() === 'AGGREGATOR_ADMIN' && req.session.aggregator_name) {
    return req.session.aggregator_name;
  }
  return req.query.aggregator || null;
}

const getEvents = async (req, res) => {
  try {
    const {
      machine,
      hours,
      from,
      to,
      severity,
      category,
      search,
      q,
      show_noise,
      limit = 50,
      offset = 0,
      hourOfDay
    } = req.query;

    const aggregator = getEffectiveAggregator(req);
    
    let whereClauses = [];
    const params = [];

    // Noise filtering
    if (show_noise !== '1' && show_noise !== 'true') {
      whereClauses.push('is_noise = false');
    }
    
    // Aggregator / Branch
    if (aggregator) {
      params.push(aggregator);
      whereClauses.push(`aggregator_name = $${params.length}`);
    }
    
    // Machine
    if (machine && machine !== 'All Machines' && machine !== 'all' && machine !== '') {
      params.push(machine);
      whereClauses.push(`(machine = $${params.length} OR label = $${params.length})`);
    }
    
    // Time Filtering
    if (from) {
      params.push(from);
      whereClauses.push(`ts >= $${params.length}`);
    } else if (hours === 'today' || req.query.range === 'today') {
      params.push(todayStartString());
      whereClauses.push(`ts >= $${params.length}`);
    } else if (hours && Number(hours) > 0) {
      const hoursNum = Number(hours);
      const computedFrom = hoursAgoUTC(hoursNum);
      params.push(computedFrom);
      whereClauses.push(`ts >= $${params.length}`);
    }

    if (to) {
      params.push(to);
      whereClauses.push(`ts <= $${params.length}`);
    } else if (hours === 'today' || req.query.range === 'today') {
      params.push(nowUTC());
      whereClauses.push(`ts <= $${params.length}`);
    }
    
    // Severity
    if (severity && severity !== 'All Severities' && severity !== 'all' && severity !== '') {
      params.push(severity.toLowerCase());
      whereClauses.push(`LOWER(severity) = $${params.length}`);
    }
    
    // Category (flexible case-insensitive match on category or tag)
    if (category && category !== 'All Categories' && category !== 'all' && category !== '') {
      params.push(`%${category}%`);
      whereClauses.push(`(category ILIKE $${params.length} OR tag ILIKE $${params.length})`);
    }

    // Search query across fields
    const queryTerm = search || q;
    if (queryTerm && queryTerm.trim() !== '') {
      params.push(`%${queryTerm.trim()}%`);
      const pIdx = params.length;
      whereClauses.push(`(
        message ILIKE $${pIdx} OR 
        tag ILIKE $${pIdx} OR 
        machine ILIKE $${pIdx} OR 
        label ILIKE $${pIdx} OR 
        category ILIKE $${pIdx} OR
        aggregator_name ILIKE $${pIdx}
      )`);
    }
    
    if (hourOfDay) {
      if (hourOfDay.includes('-') || hourOfDay.includes(' ')) {
        params.push(hourOfDay);
        whereClauses.push(`TO_CHAR(ts::timestamp, 'YYYY-MM-DD HH24:00') = $${params.length}`);
      } else {
        const cleanHour = String(hourOfDay).split(':')[0].padStart(2, '0');
        params.push(cleanHour);
        whereClauses.push(`TO_CHAR(ts::timestamp, 'HH24') = $${params.length}`);
      }
    }
    
    const whereString = whereClauses.length > 0 ? 'WHERE ' + whereClauses.join(' AND ') : '';

    
    // Get total count
    const countQuery = `SELECT COUNT(*) FROM events ${whereString}`;
    const countRes = await req.queryTenant(countQuery, params);
    const total = parseInt(countRes.rows[0].count, 10);
    
    // Get paginated events
    const safeLimit = parseSafeInt(limit, 50, 1, 1000);
    const safeOffset = parseSafeInt(offset, 0, 0);

    params.push(safeLimit);
    const limitIdx = params.length;
    params.push(safeOffset);
    const offsetIdx = params.length;
    
    const query = `SELECT * FROM events ${whereString} ORDER BY ts DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`;
    
    const result = await req.queryTenant(query, params);
    const sanitizedRows = (result.rows || []).map(row => {
      if (row.ts) {
        const d = new Date(row.ts);
        const now = new Date();
        const diffMs = d.getTime() - now.getTime();
        if (diffMs > 2 * 60 * 1000) {
          const diffMins = diffMs / (60 * 1000);
          if (diffMins >= 270 && diffMins <= 360) {
            // Adjust erroneous +5h30m (330 mins) double offset
            row.ts = new Date(d.getTime() - 330 * 60 * 1000).toISOString();
          } else {
            row.ts = now.toISOString();
          }
        }
      }
      return row;
    });

    res.json({ events: sanitizedRows, total });
  } catch (error) {
    console.error('[Dashboard] getEvents error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

const getMachines = async (req, res) => {
  try {
    const aggregator = getEffectiveAggregator(req);

    
    let query = 'SELECT * FROM machines';
    const params = [];
    
    if (aggregator) {
      query += ' WHERE aggregator_name = $1';
      params.push(aggregator);
    }
    
    const result = await req.queryTenant(query, params);
    res.json(result.rows);
  } catch (error) {
    console.error('[Dashboard] getMachines error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

function nowUTC() {
  const d = new Date();
  return d.getUTCFullYear() + '-' +
    String(d.getUTCMonth() + 1).padStart(2, '0') + '-' +
    String(d.getUTCDate()).padStart(2, '0') + ' ' +
    String(d.getUTCHours()).padStart(2, '0') + ':' +
    String(d.getUTCMinutes()).padStart(2, '0') + ':' +
    String(d.getUTCSeconds()).padStart(2, '0');
}

function hoursAgoUTC(hours) {
  const d = new Date(Date.now() - hours * 3600000);
  return d.getUTCFullYear() + '-' +
    String(d.getUTCMonth() + 1).padStart(2, '0') + '-' +
    String(d.getUTCDate()).padStart(2, '0') + ' ' +
    String(d.getUTCHours()).padStart(2, '0') + ':' +
    String(d.getUTCMinutes()).padStart(2, '0') + ':' +
    String(d.getUTCSeconds()).padStart(2, '0');
}

function todayStartString() {
  const d = new Date();
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0') + ' 00:00:00';
}

function resolveTimeRange(req, defaultHours = 168) {
  let from = req.query.from;
  let to = req.query.to;
  const hoursParam = req.query.hours || req.query.range;

  if (from && to && from !== 'undefined' && to !== 'undefined') {
    return { from, to };
  }

  if (hoursParam === 'today' || req.query.range === 'today' || req.query.duration === 'today') {
    return {
      from: from && from !== 'undefined' ? from : todayStartString(),
      to: to && to !== 'undefined' ? to : nowUTC()
    };
  }

  const hours = Number(hoursParam || defaultHours);
  return {
    from: from && from !== 'undefined' ? from : hoursAgoUTC(isNaN(hours) ? defaultHours : hours),
    to: to && to !== 'undefined' ? to : nowUTC()
  };
}

const crypto = require('crypto');

async function buildChains(req, from, to, machine, aggregator) {
  let params = [from, to];
  let pIdx = 3;
  let where = "WHERE ts>=$1 AND ts<=$2 AND is_noise=false";
  
  if (machine) {
    where += ` AND machine=$${pIdx}`;
    params.push(machine);
    pIdx++;
  }
  
  if (aggregator) {
    where += ` AND aggregator_name=$${pIdx}`;
    params.push(aggregator);
    pIdx++;
  }
  const eventsRes = await req.queryTenant(`SELECT e.*, i.id as incident_id, i.assigned_to as incident_assigned_to, i.status as incident_status
     FROM events e
     LEFT JOIN incident_events ie ON ie.event_id = e.id
     LEFT JOIN incidents i ON i.id = ie.incident_id
     ${where.replace(/ts/g, 'e.ts').replace(/message/g, 'e.message').replace(/tag/g, 'e.tag').replace(/machine/g, 'e.machine').replace(/aggregator_name/g, 'e.aggregator_name')} AND e.is_noise=false AND e.severity IN ('critical','high','medium') ORDER BY e.machine,e.ts`, params
  );
  const events = eventsRes.rows;

  const chains = [];
  let current = null;
  const WINDOW_MS = 90000;

  for (const e of events) {
    const eMs = new Date(e.ts).getTime();
    if (!current || e.machine !== current.machine ||
      eMs - new Date(current.events[current.events.length - 1].ts).getTime() > WINDOW_MS) {
      if (current && current.events.length >= 2) chains.push(current);
      current = {
        id: crypto.randomUUID().slice(0, 8),
        machine: e.machine,
        events: [e],
        severity: e.severity,
        start: e.ts,
        end: e.ts,
      };
    } else {
      current.events.push(e);
      current.end = e.ts;
      if (e.severity === 'critical') current.severity = 'critical';
      else if (e.severity === 'high' && current.severity !== 'critical') current.severity = 'high';
    }
  }
  if (current && current.events.length >= 2) chains.push(current);
  return chains.slice(0, 50);
}

const getStats = async (req, res) => {
  try {
    const aggregator = getEffectiveAggregator(req);
    const machine = req.query.machine || '';
    const { from, to } = resolveTimeRange(req, 24);

    
    let nw = "WHERE ts>=$1 AND ts<=$2 AND is_noise=false";
    const bp = [from, to];
    let pIdx = 3;
    
    if (machine) {
      nw += ` AND machine=$${pIdx}`;
      bp.push(machine);
      pIdx++;
    }
    
    if (aggregator) {
      nw += ` AND aggregator_name=$${pIdx}`;
      bp.push(aggregator);
      pIdx++;
    }

    let machinesQuery = 'SELECT * FROM machines';
    const machinesParams = [];
    if (aggregator) {
      machinesQuery += ' WHERE aggregator_name=$1';
      machinesParams.push(aggregator);
    }
    machinesQuery += ' ORDER BY last_seen DESC';
    
    const [
      totalRes,
      bySevRes,
      byCatRes,
      byMachineRes,
      byMachineSevRes,
      machinesRes,
      hourlyRes,
      criticalRes,
      criticalStatsRes,
      chains
    ] = await Promise.all([
      req.queryTenant('SELECT COUNT(*) AS n FROM events ' + nw, bp),
      req.queryTenant('SELECT severity,COUNT(*) AS n FROM events ' + nw + ' GROUP BY severity', bp),
      req.queryTenant('SELECT category,COUNT(*) AS n FROM events ' + nw + ' GROUP BY category ORDER BY n DESC', bp),
      req.queryTenant('SELECT machine,COUNT(*) AS n,MAX(ts) AS last_seen FROM events ' + nw + ' GROUP BY machine ORDER BY n DESC', bp),
      req.queryTenant("SELECT machine,severity,COUNT(*) AS n FROM events " + nw + " AND severity IN ('critical','high') GROUP BY machine,severity", bp),
      req.queryTenant(machinesQuery, machinesParams),
      req.queryTenant("SELECT TO_CHAR(ts::timestamp, 'YYYY-MM-DD HH24:00') AS hour,severity,COUNT(*) AS n FROM events " + nw + " GROUP BY hour,severity ORDER BY hour", bp),
      req.queryTenant("SELECT * FROM events " + nw.replace('WHERE', "WHERE severity = 'critical' AND") + " ORDER BY ts DESC LIMIT 20", bp),
      req.queryTenant("SELECT COALESCE(category, tag, 'Unknown') as type, COUNT(*) as n FROM events " + nw.replace('WHERE', "WHERE severity = 'critical' AND") + " GROUP BY type", bp),
      buildChains(req, from, to, machine, aggregator)
    ]);

    const total = parseInt(totalRes.rows[0]?.n || 0, 10);
    const bySev = bySevRes.rows;
    const byCat = byCatRes.rows;
    const byMachine = byMachineRes.rows;
    const byMachineSev = byMachineSevRes.rows;
    let machines = machinesRes.rows || [];

    // Ensure every machine that has events is represented and has an accurate last_seen timestamp
    const machineMap = new Map();
    machines.forEach(m => {
      const key = m.name || m.id || m.machine;
      if (key) machineMap.set(key, { ...m });
    });

    byMachine.forEach(bm => {
      if (bm.machine) {
        if (!machineMap.has(bm.machine)) {
          machineMap.set(bm.machine, {
            id: bm.machine,
            name: bm.machine,
            last_seen: bm.last_seen
          });
        } else if (bm.last_seen) {
          const existing = machineMap.get(bm.machine);
          if (!existing.last_seen || new Date(bm.last_seen) > new Date(existing.last_seen)) {
            existing.last_seen = bm.last_seen;
          }
        }
      }
    });

    machines = Array.from(machineMap.values());
    const hourly = hourlyRes.rows;
    const critical = criticalRes.rows;
    const criticalStats = criticalStatsRes.rows;
    const totalCritical = criticalStats.reduce((sum, row) => sum + parseInt(row.n, 10), 0);

    res.json({ total, bySev, byCat, byMachine, byMachineSev, machines, hourly, critical, criticalStats, totalCritical, chains });
  } catch (error) {
    console.error('[Dashboard] getStats error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};


const getADAttacks = async (req, res) => {
  try {
    const aggregator = getEffectiveAggregator(req);
    const machine = req.query.machine || '';
    const { from, to } = resolveTimeRange(req, 168);
    const source = (req.query.source || '').toLowerCase();
    const action = (req.query.action || '').toLowerCase();
    const isPrivileged = req.query.isPrivileged === 'true';
    const excludeSystem = req.query.excludeSystem === 'true';
    const page = parseSafeInt(req.query.page, 1, 1, 10000);
    const limit = parseSafeInt(req.query.limit, 10, 1, 500);
    const search = req.query.search ? req.query.search.toLowerCase() : '';
    const actor = (req.query.actor || '').toLowerCase();
    const attackType = (req.query.attackType || '').toLowerCase();
    const sort = req.query.sort || 'newest';
    const severity = (req.query.severity || 'all').toLowerCase();
    const protocol = (req.query.protocol || '').toLowerCase();
    const tactic = (req.query.tactic || '').toLowerCase();
    const incidentLink = req.query.incidentLink || 'all';

    const rows = await Event.getAdAttacks(req, aggregator, machine, 3000, from, to);
    let events = rows.map(r => {
      const ad = parseAdEvent(r.machine, r.tag, r.message, r.severity);
      if (!ad) return null;
      return { ...ad, ts: r.ts, machine: r.machine, tag: r.tag, id: r.id, aggregator_name: r.aggregator_name, incident_id: r.incident_id, incident_assigned_to: r.incident_assigned_to, incident_status: r.incident_status };
    }).filter(Boolean);

    if (machine) {
      events = events.filter(a => a.machine === machine || a.target_machine === machine || a.actor === machine || a.remote_ip === machine);
    }
    if (search) {
      events = events.filter(a => Object.values(a).some(v => v !== null && v !== undefined && String(v).toLowerCase().includes(search)));
    }
    if (severity !== 'all') {
      events = events.filter(a => (a.severity || 'info').toLowerCase() === severity);
    }
    if (source) {
      events = events.filter(a => (a.source || '').toLowerCase().includes(source));
    }
    if (action) {
      events = events.filter(a => (a.action || '').toLowerCase().includes(action));
    }
    if (excludeSystem) {
      events = events.filter(a => !/\b(system|SYSTEM)\b/.test(a.process || '') && !/\b(system|SYSTEM)\b/.test(a.machine || ''));
    }
    if (incidentLink === 'unassigned') {
      events = events.filter(a => !a.incident_id);
    } else if (incidentLink === 'linked') {
      events = events.filter(a => !!a.incident_id);
    }
    if (actor) {
      events = events.filter(a => (a.actor || '').toLowerCase().includes(actor));
    }
    if (attackType) {
      events = events.filter(a => (a.attack_type || '').toLowerCase().includes(attackType));
    }
    if (protocol) {
      events = events.filter(a => (a.protocol || '').toLowerCase().includes(protocol));
    }
    if (tactic) {
      events = events.filter(a => (a.tactic || '').toLowerCase().includes(tactic));
    }
    if (isPrivileged) {
      events = events.filter(a => !!a.is_privileged);
    }
    if (excludeSystem) {
      events = events.filter(a => !/\b(system|SYSTEM)\b/.test(a.actor) && !a.actor.endsWith('$') && !/\b(system|SYSTEM)\b/.test(a.target_machine));
    }
    if (sort === 'oldest') {
      events.sort((a, b) => new Date(a.ts) - new Date(b.ts));
    } else if (sort === 'severity') {
      const sevMap = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
      events.sort((a, b) => sevMap[(b.severity || 'info').toLowerCase()] - sevMap[(a.severity || 'info').toLowerCase()]);
    } else {
      events.sort((a, b) => new Date(b.ts) - new Date(a.ts));
    }

    const total = events.length;
    const critical = events.filter(a => (a.severity || '').toLowerCase() === 'critical').length;
    const high = events.filter(a => (a.severity || '').toLowerCase() === 'high').length;

    const offset = (page - 1) * limit;
    const paginatedEvents = events.slice(offset, offset + limit);

    return res.status(200).json({ events: paginatedEvents, stats: { total, critical, high } });
  } catch (error) {
    console.error('[Dashboard] Failed to get AD attacks:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

const getMaliciousEvents = async (req, res) => {
  try {
    const aggregator = getEffectiveAggregator(req);
    const machine = req.query.machine || '';
    const search = (req.query.search || '').toLowerCase();
    const processFilter = (req.query.process || '').toLowerCase();
    const sort = req.query.sort || 'newest';
    const severity = (req.query.severity || 'all').toLowerCase();
    const source = (req.query.source || '').toLowerCase();
    const action = (req.query.action || '').toLowerCase();
    const actor = (req.query.actor || '').toLowerCase();
    const attackType = (req.query.attackType || '').toLowerCase();
    const incidentLink = req.query.incidentLink || 'all';
    const excludeSystem = req.query.excludeSystem === 'true';
    const page = parseSafeInt(req.query.page, 1, 1, 10000);
    const limit = parseSafeInt(req.query.limit, 10, 1, 500);
    const { from, to } = resolveTimeRange(req, 168);

    const rows = await Event.getMaliciousEvents(req, aggregator, machine, 3000, from, to);
    let events = rows.map(r => {
      const parsed = parseMaliciousEvent(r);
      if (!parsed) return null;
      return { ...parsed, id: r.id, aggregator_name: r.aggregator_name, incident_id: r.incident_id, incident_assigned_to: r.incident_assigned_to, incident_status: r.incident_status };
    }).filter(Boolean);

    if (machine) {
      events = events.filter(a => a.machine === machine || a.target_machine === machine || a.actor === machine);
    }
    if (search) {
      events = events.filter(a => Object.values(a).some(v => v !== null && v !== undefined && String(v).toLowerCase().includes(search)));
    }
    if (severity !== 'all') {
      events = events.filter(a => (a.severity || 'info').toLowerCase() === severity);
    }
    if (processFilter) {
      events = events.filter(a => (a.process || '').toLowerCase().includes(processFilter));
    }
    if (source) {
      events = events.filter(a => (a.source || '').toLowerCase().includes(source));
    }
    if (action) {
      events = events.filter(a => (a.action || '').toLowerCase().includes(action));
    }
    if (actor) {
      events = events.filter(a => (a.actor || '').toLowerCase().includes(actor));
    }
    if (attackType) {
      events = events.filter(a => (a.attack_type || '').toLowerCase().includes(attackType));
    }
    if (incidentLink === 'unassigned') {
      events = events.filter(a => !a.incident_id);
    } else if (incidentLink === 'linked') {
      events = events.filter(a => !!a.incident_id);
    }
    if (excludeSystem) {
      events = events.filter(a => !/\b(system|SYSTEM)\b/.test(a.actor || '') && !(a.actor || '').endsWith('$') && !/\b(system|SYSTEM)\b/.test(a.target_machine || ''));
    }

    if (sort === 'oldest') {
      events.sort((a, b) => new Date(a.ts) - new Date(b.ts));
    } else if (sort === 'severity') {
      const sevMap = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
      events.sort((a, b) => sevMap[(b.severity || 'info').toLowerCase()] - sevMap[(a.severity || 'info').toLowerCase()]);
    } else {
      events.sort((a, b) => new Date(b.ts) - new Date(a.ts));
    }

    const total = events.length;
    const critical = events.filter(a => (a.severity || '').toLowerCase() === 'critical').length;
    const high = events.filter(a => (a.severity || '').toLowerCase() === 'high').length;

    const offset = (page - 1) * limit;
    const paginatedEvents = events.slice(offset, offset + limit);

    return res.status(200).json({ events: paginatedEvents, stats: { total, critical, high } });
  } catch (error) {
    console.error('[Dashboard] Failed to get malicious events:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

const getUsbEvents = async (req, res) => {
  try {
    const aggregator = getEffectiveAggregator(req);
    const machine = req.query.machine || '';
    const { from, to } = resolveTimeRange(req, 168);
    const rows = await Event.getUsbEvents(req, aggregator, machine, 500, from, to);
    const out = rows.map(r => ({ ...parseUsbEvent(r), aggregator_name: r.aggregator_name })).filter(Boolean);
    return res.status(200).json({ events: out, stats: { total: out.length } });
  } catch (error) {
    console.error('[Dashboard] Failed to get USB events:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

const getUserEvents = async (req, res) => {
  try {
    const aggregator = getEffectiveAggregator(req);
    const machine = req.query.machine || '';
    const { from, to } = resolveTimeRange(req, 168);
    const rows = await Event.getUserEvents(req, aggregator, machine, 500, from, to);
    let rawEvents = rows.map(r => ({ ...parseUserEvent(r), aggregator_name: r.aggregator_name }))
                        .filter(e => e.action !== 'Modified');

    // 1. Initial cleanup: must have a valid username, non-noise group, and not net1
    rawEvents = rawEvents.filter(e => {
      if (!e.username || e.username === '-' || e.username.toLowerCase() === 'system') return false;
      if ((e.action === 'Group Change' || e.action === 'Group Modified') && (!e.group || e.group.toLowerCase() === 'none' || e.group === '-')) return false;
      if (e.message && /\bnet1(\.exe)?\b/i.test(e.message)) return false;
      return true;
    });

    // 2. Lifecycle Correlation & Deduplication:
    // Sort chronologically ascending to correlate sub-events
    rawEvents.sort((a, b) => new Date(a.ts) - new Date(b.ts));

    // Find all user creation occurrences: { machine, username, ts, event }
    const creations = [];
    for (const c of rawEvents.filter(e => e.action === 'User Created')) {
      const cTime = new Date(c.ts).getTime();
      const uLower = (c.username || '').toLowerCase();
      const existing = creations.find(item => 
        item.machine === c.machine &&
        item.username.toLowerCase() === uLower &&
        Math.abs(new Date(item.ts).getTime() - cTime) <= 60000
      );
      if (existing) {
        // If an audit event exists alongside a CMD execution, prefer the formal audit event
        const isExistingCmd = existing.event.message && existing.event.message.includes('CMD:');
        const isNewCmd = c.message && c.message.includes('CMD:');
        if (isExistingCmd && !isNewCmd) {
          existing.event = c;
          existing.ts = c.ts;
        }
      } else {
        creations.push({ machine: c.machine, username: c.username, ts: c.ts, event: c });
      }
    }

    const correlated = [];
    for (const e of rawEvents) {
      const eTime = new Date(e.ts).getTime();
      const uLower = (e.username || '').toLowerCase();

      if (e.action === 'User Created') {
        // Keep only the single canonical creation event per user/machine within 60s
        const canonical = creations.find(c => 
          c.machine === e.machine && 
          c.username.toLowerCase() === uLower && 
          c.event === e
        );
        if (canonical) {
          correlated.push(e);
        }
        continue;
      }

      if (e.action === 'User Enabled') {
        // Windows automatically fires 4722 (User Enabled) during account creation.
        // If coincident with a User Created event within 60s, suppress it.
        // If it occurs independently (e.g. manual net user /active:yes), keep it!
        const isCoincidentWithCreation = creations.some(c => 
          c.machine === e.machine && 
          c.username.toLowerCase() === uLower && 
          Math.abs(new Date(c.ts).getTime() - eTime) <= 60000
        );
        if (isCoincidentWithCreation) {
          continue;
        }
      }

      if (e.action === 'Password Reset' || e.action === 'Password Changed') {
        // Deduplicate multiple password reset logs for the same user/machine within 60s
        const isDup = correlated.some(d => 
          (d.action === 'Password Reset' || d.action === 'Password Changed') &&
          d.machine === e.machine &&
          (d.username || '').toLowerCase() === uLower &&
          Math.abs(new Date(d.ts).getTime() - eTime) <= 60000
        );
        if (isDup) continue;
      }

      if (e.action === 'Group Change' || e.action === 'Group Modified') {
        // Deduplicate multiple group change logs for the same user, machine, and group within 60s
        const gLower = (e.group || '').toLowerCase();
        const isDup = correlated.some(d => 
          (d.action === 'Group Change' || d.action === 'Group Modified') &&
          d.machine === e.machine &&
          (d.username || '').toLowerCase() === uLower &&
          (d.group || '').toLowerCase() === gLower &&
          Math.abs(new Date(d.ts).getTime() - eTime) <= 60000
        );
        if (isDup) continue;
      }

      if (e.action === 'User Deleted') {
        // Deduplicate multiple user deletion logs for the same user/machine within 60s
        const isDup = correlated.some(d => 
          d.action === 'User Deleted' &&
          d.machine === e.machine &&
          (d.username || '').toLowerCase() === uLower &&
          Math.abs(new Date(d.ts).getTime() - eTime) <= 60000
        );
        if (isDup) continue;
      }

      if (e.action === 'User Disabled') {
        // Deduplicate multiple user disabled logs for the same user/machine within 60s
        const isDup = correlated.some(d => 
          d.action === 'User Disabled' &&
          d.machine === e.machine &&
          (d.username || '').toLowerCase() === uLower &&
          Math.abs(new Date(d.ts).getTime() - eTime) <= 60000
        );
        if (isDup) continue;
      }

      correlated.push(e);
    }

    let out = correlated;
    
    const search = (req.query.search || '').toLowerCase();
    const actor = (req.query.actor || '').toLowerCase();
    const action = (req.query.action || '').toLowerCase();
    const sort = req.query.sort || 'newest';
    const severity = (req.query.severity || 'all').toLowerCase();
    const isPrivileged = req.query.isPrivileged === 'true';
    const excludeSystem = req.query.excludeSystem === 'true';
    const incidentLink = req.query.incidentLink || 'all';
    const page = parseSafeInt(req.query.page, 1, 1, 10000);
    const limit = parseSafeInt(req.query.limit, 10, 1, 500);

    if (search) {
      out = out.filter(a => Object.values(a).some(v => v !== null && v !== undefined && String(v).toLowerCase().includes(search)));
    }
    if (severity !== 'all') {
      out = out.filter(a => (a.severity || 'info').toLowerCase() === severity);
    }
    if (actor) {
      out = out.filter(a => (a.actor || '').toLowerCase().includes(actor));
    }
    if (action) {
      out = out.filter(a => (a.action || '').toLowerCase().includes(action));
    }
    if (isPrivileged) {
      out = out.filter(a => !!a.is_privileged);
    }
    if (incidentLink === 'unassigned') {
      out = out.filter(a => !a.incident_id);
    } else if (incidentLink === 'linked') {
      out = out.filter(a => !!a.incident_id);
    }
    if (excludeSystem) {
      out = out.filter(a => !/\b(system|SYSTEM)\b/.test(a.actor || '') && !(a.actor || '').endsWith('$') && !/\b(system|SYSTEM)\b/.test(a.target_machine || ''));
    }
    
    if (sort === 'oldest') {
      out.sort((a, b) => new Date(a.ts) - new Date(b.ts));
    } else if (sort === 'severity') {
      const sevMap = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
      out.sort((a, b) => sevMap[(b.severity || 'info').toLowerCase()] - sevMap[(a.severity || 'info').toLowerCase()]);
    } else {
      out.sort((a, b) => new Date(b.ts) - new Date(a.ts));
    }

    const total = out.length;
    const offset = (page - 1) * limit;
    const paginatedEvents = out.slice(offset, offset + limit);

    return res.status(200).json({ events: paginatedEvents, stats: { total, critical: 0, high: 0 } });
  } catch (error) {
    console.error('[Dashboard] Failed to get user events:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
};


const getTopLevelStats = async (req, res) => {
  try {
    const aggregator = getEffectiveAggregator(req);

    
    let condition = '';
    const params = [];
    
    if (aggregator) {
      condition = 'WHERE aggregator_name = $1';
      params.push(aggregator);
    }
    
    const countRes = await req.queryTenant(`SELECT COUNT(*) FROM events ${condition}`, params);
    
    res.json({ total: parseInt(countRes.rows[0].count, 10) });
  } catch (error) {
    console.error('[Dashboard] getTopLevelStats error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

const getNetworkTopology = async (req, res) => {
  try {
    const aggregator = getEffectiveAggregator(req);
    const { machine, hours } = req.query;

    let machineWhere = [];
    const mParams = [];
    if (aggregator) {
      mParams.push(aggregator);
      machineWhere.push(`aggregator_name = $${mParams.length}`);
    }
    if (machine) {
      mParams.push(machine);
      machineWhere.push(`name = $${mParams.length}`);
    }
    const mSql = machineWhere.length > 0 ? `SELECT * FROM machines WHERE ${machineWhere.join(' AND ')}` : `SELECT * FROM machines`;
    const mRes = await req.queryTenant(mSql, mParams);
    const machines = mRes.rows || [];

    const defaultHours = Number(hours) || 24;
    const { from, to } = resolveTimeRange(req, defaultHours);
    const fromClean = from ? String(from).replace('T', ' ').slice(0, 19) : null;
    const toClean = to ? String(to).replace('T', ' ').slice(0, 19) : null;

    const rows = await Event.getNetworkEvents(req, aggregator, machine, 5000, fromClean, toClean);

    const inbound = [];
    const outbound = [];
    const lateral = [];
    const ad_attacks = [];

    rows.forEach(r => {
      const net = parseNetworkEvent(r.machine, r.tag, r.message, r.severity);
      if (!net) return;
      net.ts = r.ts;
      net.machine = r.machine;
      net.aggregator_name = r.aggregator_name;

      const t = (r.tag || '').toUpperCase();
      if (net.direction === 'inbound') {
        net.from_ip = net.remote_ip;
        net.to_machine = net.machine;
        inbound.push(net);
      } else if (net.direction === 'outbound') {
        net.from_machine = net.machine;
        net.to_ip = net.remote_ip;

        const isPrivateIp = (ip) => {
          if (!ip) return false;
          if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
          if (ip.startsWith('172.')) {
            const secondOctet = parseInt(ip.split('.')[1], 10);
            return secondOctet >= 16 && secondOctet <= 31;
          }
          return false;
        };
        if (t.includes('LATERAL') || isPrivateIp(net.remote_ip)) {
          net.source = net.machine;
          net.target = net.remote_ip;
          lateral.push(net);
        } else {
          outbound.push(net);
        }
      } else if (net.direction === 'ad_attack') {
        ad_attacks.push(net);
      }
    });

    res.json({
      inbound,
      outbound,
      lateral,
      ad_attacks,
      machines
    });

  } catch (error) {
    console.error('[Dashboard] Error generating topology:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

module.exports = {
  getADAttacks,
  getMaliciousEvents,
  getUsbEvents,
  getUserEvents,
  getEvents,
  getMachines,
  getStats,
    getTopLevelStats,
  getNetworkTopology
};