const { sendAssignmentEmail } = require('../utils/emailHelper');
const appMode = require('../config/appMode');
const {
  isPositiveInteger,
  parseSafeInt,
  sanitizeText
} = require('../utils/inputValidator');

const VALID_STATUSES = ['new', 'investigating', 'contained', 'resolved', 'closed'];
const VALID_PRIORITIES = ['P1', 'P2', 'P3', 'P4'];

async function getIncidents(req, res) {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Incidents cannot be created or managed on an Aggregator instance' });
  }
  try {
    const { status, priority, assigned_to, search, machine } = req.query || {};
    const limit = parseSafeInt(req.query.limit, 100, 1, 1000);
    const offset = parseSafeInt(req.query.offset, 0, 0);

    const conds = [];
    const p = [];
    
    let paramIndex = 1;
    
    if (status) {
      if (!VALID_STATUSES.includes(status.toLowerCase())) {
        return res.status(400).json({ error: `Invalid status. Allowed: ${VALID_STATUSES.join(', ')}` });
      }
      conds.push(`status=$${paramIndex++}`);
      p.push(status.toLowerCase());
    }
    if (priority) {
      if (!VALID_PRIORITIES.includes(priority.toUpperCase())) {
        return res.status(400).json({ error: `Invalid priority. Allowed: ${VALID_PRIORITIES.join(', ')}` });
      }
      conds.push(`priority=$${paramIndex++}`);
      p.push(priority.toUpperCase());
    }
    if (assigned_to && typeof assigned_to === 'string') { conds.push(`assigned_to=$${paramIndex++}`); p.push(assigned_to.trim().slice(0, 255)); }
    if (machine && typeof machine === 'string' && machine.trim()) { conds.push(`machine=$${paramIndex++}`); p.push(machine.trim().slice(0, 255)); }
    if (search) { 
      conds.push(`(title ILIKE $${paramIndex} OR description ILIKE $${paramIndex} OR machine ILIKE $${paramIndex} OR assigned_to ILIKE $${paramIndex} OR id::text = $${paramIndex})`); 
      p.push(`%${search}%`); 
      paramIndex++; 
    }
    
    if (req.session && req.session.role !== 'ADMIN' && req.session.role !== 'L3_ANALYST') {
      const username = req.session.username;
      conds.push(`(assigned_to = $${paramIndex} OR assigned_to IS NULL OR assigned_to = '' OR created_by = $${paramIndex+1} OR id IN (SELECT incident_id FROM incident_notes WHERE author = $${paramIndex+2}))`);
      p.push(username, username, username);
      paramIndex += 3;
    }
    
    const w = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const totalRes = await req.queryTenant(`SELECT COUNT(*) AS n FROM incidents ${w}`, p);
    const total = parseInt(totalRes.rows[0].n, 10);

    const rowsRes = await req.queryTenant(`
      SELECT i.*,
        (SELECT COUNT(*) FROM incident_notes WHERE incident_id=i.id) AS note_count,
        (SELECT COUNT(*) FROM incident_events WHERE incident_id=i.id) AS event_count
      FROM incidents i ${w}
      ORDER BY i.updated_at DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex+1}
    `, [...p, limit, offset]);
    
    return res.status(200).json({ total, incidents: rowsRes.rows });
  } catch (error) {
    console.error('[Incident Error] Failed to get incidents:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function getIncidentSummary(req, res) {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Incidents cannot be created or managed on an Aggregator instance' });
  }
  try {

    const conds = [];
    const params = [];
    let paramIndex = 1;
    
    if (req.session && req.session.role !== 'ADMIN' && req.session.role !== 'L3_ANALYST') {
      const username = req.session.username;
      conds.push(`(assigned_to = $${paramIndex} OR assigned_to IS NULL OR assigned_to = '' OR created_by = $${paramIndex+1} OR id IN (SELECT incident_id FROM incident_notes WHERE author = $${paramIndex+2}))`);
      params.push(username, username, username);
      paramIndex += 3;
    }

    let whereBase = conds.length ? 'WHERE ' + conds.join(' AND ') : '';

    const byStatusQ = `SELECT status, COUNT(*) AS n FROM incidents ${whereBase} GROUP BY status`;
    const whereNotClosed = whereBase ? `${whereBase} AND status NOT IN ('resolved','closed')` : `WHERE status NOT IN ('resolved','closed')`;
    const byPriorityQ = `SELECT priority, COUNT(*) AS n FROM incidents ${whereNotClosed} GROUP BY priority`;
    const openQ = `SELECT COUNT(*) AS n FROM incidents ${whereNotClosed}`;
    const whereP1 = whereBase ? `${whereBase} AND priority='P1' AND status NOT IN ('resolved','closed')` : `WHERE priority='P1' AND status NOT IN ('resolved','closed')`;
    const p1OpenQ = `SELECT COUNT(*) AS n FROM incidents ${whereP1}`;
    const recentQ = `SELECT * FROM incidents ${whereBase} ORDER BY created_at DESC LIMIT 5`;

    const [byStatus, byPriority, openRes, p1OpenRes, recentRes] = await Promise.all([
      req.queryTenant(byStatusQ, params),
      req.queryTenant(byPriorityQ, params),
      req.queryTenant(openQ, params),
      req.queryTenant(p1OpenQ, params),
      req.queryTenant(recentQ, params)
    ]);
    
    return res.status(200).json({ 
      byStatus: byStatus.rows, 
      byPriority: byPriority.rows, 
      open: parseInt(openRes.rows[0].n, 10), 
      p1Open: parseInt(p1OpenRes.rows[0].n, 10), 
      recent: recentRes.rows 
    });
  } catch (error) {
    console.error('[Incident Error] Failed to get summary:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function createIncident(req, res) {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Aggregators cannot create incidents. Incidents can only be created on the Central Server.' });
  }
  try {
    const {
      title, description = '', status = 'new', priority = 'P2',
      assigned_to = null, machine = '', source_chain_id = null, event_ids = []
    } = req.body || {};
    
    const created_by = req.session && req.session.username ? req.session.username : 'dashboard';
    
    if (!title || typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ error: 'Title is required and must be a non-empty string' });
    }

    const cleanTitle = sanitizeText(title).slice(0, 255);
    const cleanDesc = typeof description === 'string' ? sanitizeText(description).slice(0, 10000) : '';
    const cleanStatus = typeof status === 'string' && VALID_STATUSES.includes(status.toLowerCase()) ? status.toLowerCase() : 'new';
    const cleanPriority = typeof priority === 'string' && VALID_PRIORITIES.includes(priority.toUpperCase()) ? priority.toUpperCase() : 'P2';

    if (event_ids && !Array.isArray(event_ids)) {
      return res.status(400).json({ error: 'event_ids must be an array' });
    }

    const info = await req.queryTenant(`
      INSERT INTO incidents (title, description, status, priority, assigned_to, machine, created_by, source_chain_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id
    `, [cleanTitle, cleanDesc, cleanStatus, cleanPriority, assigned_to || null, machine || '', created_by, source_chain_id]);
    
    const incId = info.rows[0].id;

    if (event_ids && event_ids.length > 0) {
      const tenantPool = await req.getTenantPool();
      const client = await tenantPool.connect();
      try {
        await client.query('BEGIN');
        for (const eid of event_ids) {
          await client.query('INSERT INTO incident_events (incident_id, event_id, linked_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [incId, eid, created_by]);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    }

    await req.queryTenant('INSERT INTO incident_notes (incident_id, author, body, note_type) VALUES ($1,$2,$3,$4)',
      [incId, created_by, `Incident created with priority ${priority}.`, 'system']);

    if (assigned_to) {
      const newInc = { id: incId, title: cleanTitle, description: cleanDesc, priority: cleanPriority, machine, status: cleanStatus, assigned_to };
      sendAssignmentEmail(newInc, assigned_to, req.queryTenant, req.tenantId).catch(err => console.error('[EMAIL] sendAssignmentEmail create error:', err.message));
    }

    return res.status(201).json({ ok: true, id: incId });
  } catch (error) {
    console.error('[Incident Error] Failed to create incident:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function getIncident(req, res) {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Incidents cannot be created or managed on an Aggregator instance' });
  }
  try {
    const { id } = req.params;
    if (!isPositiveInteger(id)) {
      return res.status(400).json({ error: 'Invalid incident ID parameter' });
    }
    const incRes = await req.queryTenant('SELECT * FROM incidents WHERE id=$1', [id]);
    const inc = incRes.rows[0];
    if (!inc) {
      return res.status(404).json({ error: 'Not found' });
    }

    if (req.session && req.session.role !== 'ADMIN' && req.session.role !== 'L3_ANALYST') {
      const username = req.session.username;
      const isAssigned = inc.assigned_to === username;
      const isUnassigned = !inc.assigned_to;
      const isCreator = inc.created_by === username;

      let hasAccess = isAssigned || isUnassigned || isCreator;
      if (!hasAccess) {
        const noteRes = await req.queryTenant(
          'SELECT 1 FROM incident_notes WHERE incident_id = $1 AND author = $2 LIMIT 1',
          [inc.id, username]
        );
        if (noteRes.rows.length > 0) {
          hasAccess = true;
        }
      }

      if (!hasAccess) {
        return res.status(403).json({ error: 'Forbidden: Access denied to this incident' });
      }
    }
    
    const notesRes = await req.queryTenant('SELECT * FROM incident_notes WHERE incident_id=$1 ORDER BY created_at ASC', [inc.id]);
    
    const eventsRes = await req.queryTenant(`
      SELECT e.id, e.machine, e.ts, e.tag, e.severity, e.category, e.message,
             ie.linked_at, ie.linked_by
      FROM incident_events ie
      JOIN events e ON e.id = ie.event_id
      WHERE ie.incident_id=$1
      ORDER BY e.ts DESC LIMIT 200
    `, [inc.id]);

    return res.status(200).json({ ...inc, notes: notesRes.rows, events: eventsRes.rows });
  } catch (error) {
    console.error('[Incident Error] Failed to get incident:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function updateIncident(req, res) {
  try {
    const { id } = req.params;
    if (!isPositiveInteger(id)) {
      return res.status(400).json({ error: 'Invalid incident ID parameter' });
    }
    const incRes = await req.queryTenant('SELECT * FROM incidents WHERE id=$1', [id]);
    const inc = incRes.rows[0];
    if (!inc) {
      return res.status(404).json({ error: 'Not found' });
    }

    if (req.session.role !== 'ADMIN' && req.session.role !== 'L3_ANALYST' && inc.assigned_to !== req.session.username) {
      return res.status(403).json({ error: 'Forbidden: You are not assigned to this incident' });
    }

    const { title, description, status, priority, assigned_to, machine, resolution_reason, resolution_note, containment_actions, containment_note } = req.body;
    const updated_by = req.session && req.session.username ? req.session.username : 'dashboard';
    const changes = [];
    const auditLines = [];

    if (title !== undefined) {
      if (typeof title !== 'string' || !sanitizeText(title).trim()) {
        return res.status(400).json({ error: 'Invalid incident title' });
      }
      const cleanTitle = sanitizeText(title).trim().slice(0, 255);
      if (cleanTitle !== inc.title) { changes.push(['title', cleanTitle]); auditLines.push(`Title changed.`); }
    }
    if (description !== undefined) {
      if (typeof description !== 'string') {
        return res.status(400).json({ error: 'Invalid incident description' });
      }
      const cleanDesc = sanitizeText(description);
      if (cleanDesc !== inc.description) { changes.push(['description', cleanDesc]); }
    }
    if (priority !== undefined) {
      if (!VALID_PRIORITIES.includes(priority)) {
        return res.status(400).json({ error: `Invalid priority. Allowed: ${VALID_PRIORITIES.join(', ')}` });
      }
      if (priority !== inc.priority) { changes.push(['priority', priority]); auditLines.push(`Priority changed to ${priority}.`); }
    }
    if (machine !== undefined) {
      if (machine !== null && typeof machine !== 'string') {
        return res.status(400).json({ error: 'Invalid machine identifier' });
      }
      const cleanMachine = machine ? sanitizeText(machine).trim().slice(0, 255) : '';
      if (cleanMachine !== inc.machine) { changes.push(['machine', cleanMachine]); }
    }
    if (status !== undefined && !VALID_STATUSES.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Allowed: ${VALID_STATUSES.join(', ')}` });
    }
    if (assigned_to !== undefined && assigned_to !== inc.assigned_to) {
      if (assigned_to) {
        const User = require('../models/User');
        const targetUser = await User.findByUsername(assigned_to, req.queryTenant);
        if (!targetUser) return res.status(404).json({ error: 'Target user not found' });

        const callerRole = req.session.role;
        const targetRole = targetUser.role;

        let allowed = false;
        if (callerRole === 'ADMIN') allowed = true;
        else if (callerRole === 'L3_ANALYST' && ['L1_ANALYST', 'L2_ANALYST', 'L3_ANALYST'].includes(targetRole)) allowed = true;
        else if (callerRole === 'L2_ANALYST' && ['L1_ANALYST', 'L2_ANALYST', 'L3_ANALYST'].includes(targetRole)) allowed = true;
        else if (callerRole === 'L1_ANALYST' && targetRole === 'L2_ANALYST') allowed = true;

        if (!allowed) {
          return res.status(403).json({ error: 'Forbidden: Assignment not allowed' });
        }
      }
      changes.push(['assigned_to', assigned_to]);
      auditLines.push(assigned_to ? `Assigned to ${assigned_to}.` : `Assignment cleared.`);
      if (assigned_to) {
        const updatedInc = { ...inc, assigned_to, title: title || inc.title, description: description || inc.description, priority: priority || inc.priority, machine: machine || inc.machine };
        sendAssignmentEmail(updatedInc, assigned_to, req.queryTenant, req.tenantId).catch(err => console.error('[EMAIL] sendAssignmentEmail update error:', err.message));
      }
    }

    if (status !== undefined && status !== inc.status) {
      if ((inc.status === 'closed' || inc.status === 'resolved') && status === 'investigating') {
        if (req.session.role !== 'ADMIN' && req.session.role !== 'L3_ANALYST') {
          return res.status(403).json({ error: 'Only L3 Analyst and Admin can reopen a closed or resolved incident.' });
        }
      }

      const validTransitions = {
        new: ['investigating'],
        investigating: ['contained', 'resolved'],
        contained: ['investigating', 'resolved'],
        resolved: ['closed', 'investigating'],
        closed: ['investigating'],
      };
      if (!validTransitions[inc.status]?.includes(status)) {
        return res.status(400).json({ error: `Invalid transition: ${inc.status} → ${status}` });
      }
      changes.push(['status', status]);
      auditLines.push(`Status changed to ${status.toUpperCase()}.`);
      if (status === 'contained') {
        if (Array.isArray(containment_actions) && containment_actions.length > 0) {
          auditLines.push(`Actions Executed: [${containment_actions.join(' | ')}].`);
        }
        if (containment_note) {
          auditLines.push(`Containment Note: ${containment_note}`);
        }
      }
      if (status === 'resolved') {
        changes.push(['resolved_at', Math.floor(Date.now() / 1000)]);
        if (resolution_reason) auditLines.push(`Reason: ${resolution_reason}. Note: ${resolution_note || 'None'}`);
      }
      if (status === 'closed') {
        changes.push(['closed_at', Math.floor(Date.now() / 1000)]);
        if (resolution_reason) auditLines.push(`Reason: ${resolution_reason}. Note: ${resolution_note || 'None'}`);
      }
    }

    if (changes.length) {
      changes.push(['updated_at', Math.floor(Date.now() / 1000)]);
      const sets = changes.map(([k], i) => `${k}=$${i+1}`).join(',');
      const vals = changes.map(([, v]) => v);
      await req.queryTenant(`UPDATE incidents SET ${sets} WHERE id=$${vals.length+1}`, [...vals, inc.id]);
    }

    if (auditLines.length) {
      await req.queryTenant('INSERT INTO incident_notes (incident_id, author, body, note_type) VALUES ($1,$2,$3,$4)',
        [inc.id, updated_by, auditLines.join(' '), 'system']);
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('[Incident Error] Failed to update incident:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function addNote(req, res) {
  try {
    const { id } = req.params;
    if (!isPositiveInteger(id)) {
      return res.status(400).json({ error: 'Invalid incident ID parameter' });
    }
    const { body, note_type = 'comment' } = req.body || {};
    const author = req.session && req.session.username ? req.session.username : 'dashboard';
    if (!body || typeof body !== 'string' || !body.trim()) {
      return res.status(400).json({ error: 'Note body is required and must be a string' });
    }
    const cleanBody = sanitizeText(body).slice(0, 5000);
    const cleanNoteType = typeof note_type === 'string' && ['comment', 'system'].includes(note_type) ? note_type : 'comment';

    const incRes = await req.queryTenant('SELECT * FROM incidents WHERE id=$1', [id]);
    const inc = incRes.rows[0];
    if (!inc) return res.status(404).json({ error: 'Not found' });

    if (req.session && req.session.role !== 'ADMIN' && req.session.role !== 'L3_ANALYST') {
      const username = req.session.username;
      const isAssigned = inc.assigned_to === username;
      const isCreator = inc.created_by === username;
      const isUnassigned = !inc.assigned_to;

      if (!isAssigned && !isCreator && !isUnassigned) {
        return res.status(403).json({ error: 'Forbidden: You cannot add notes to an incident assigned to another analyst' });
      }
    }

    await req.queryTenant('INSERT INTO incident_notes (incident_id, author, body, note_type) VALUES ($1,$2,$3,$4)', [inc.id, author, cleanBody, cleanNoteType]);
    await req.queryTenant('UPDATE incidents SET updated_at=$1 WHERE id=$2', [Math.floor(Date.now() / 1000), inc.id]);

    return res.status(201).json({ ok: true });
  } catch (error) {
    console.error('[Incident Error] Failed to add note:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function linkEvents(req, res) {
  try {
    const { id } = req.params;
    if (!isPositiveInteger(id)) {
      return res.status(400).json({ error: 'Invalid incident ID parameter' });
    }
    const { event_ids = [] } = req.body || {};
    const linked_by = req.session && req.session.username ? req.session.username : 'dashboard';
    if (!Array.isArray(event_ids) || !event_ids.length) {
      return res.status(400).json({ error: 'event_ids must be a non-empty array' });
    }

    const incRes = await req.queryTenant('SELECT * FROM incidents WHERE id=$1', [id]);
    const inc = incRes.rows[0];
    if (!inc) return res.status(404).json({ error: 'Not found' });

    if (req.session.role !== 'ADMIN' && req.session.role !== 'L3_ANALYST' && inc.assigned_to !== req.session.username) {
      return res.status(403).json({ error: 'Forbidden: You are not assigned to this incident' });
    }

    const tenantPool = await req.getTenantPool();
    const client = await tenantPool.connect();
    try {
      await client.query('BEGIN');
      for (const eid of event_ids) {
        await client.query('INSERT INTO incident_events (incident_id, event_id, linked_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [inc.id, eid, linked_by]);
      }
      await client.query('UPDATE incidents SET updated_at=$1 WHERE id=$2', [Math.floor(Date.now() / 1000), inc.id]);
      await client.query('COMMIT');
    } catch(err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    return res.status(200).json({ ok: true, linked: event_ids.length });
  } catch (error) {
    console.error('[Incident Error] Failed to link events:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}


async function assignIncident(req, res) {
  try {
    const { id } = req.params;
    if (!isPositiveInteger(id)) {
      return res.status(400).json({ error: 'Invalid incident ID parameter' });
    }
    const { assignee } = req.body || {};
    if (!assignee || typeof assignee !== 'string' || !assignee.trim()) {
      return res.status(400).json({ error: 'Assignee username is required' });
    }
    
    const incRes = await req.queryTenant('SELECT * FROM incidents WHERE id=$1', [id]);
    const inc = incRes.rows[0];
    if (!inc) return res.status(404).json({ error: 'Not found' });

    const User = require('../models/User');
    const targetUser = await User.findByUsername(assignee, req.queryTenant);
    if (!targetUser) return res.status(404).json({ error: 'Target user not found' });

    const callerRole = req.session.role;
    const targetRole = targetUser.role;

    let allowed = false;
    if (callerRole === 'ADMIN') allowed = true;
    else if (callerRole === 'L3_ANALYST' && ['L1_ANALYST', 'L2_ANALYST', 'L3_ANALYST'].includes(targetRole)) allowed = true;
    else if (callerRole === 'L2_ANALYST' && ['L1_ANALYST', 'L2_ANALYST', 'L3_ANALYST'].includes(targetRole)) allowed = true;
    else if (callerRole === 'L1_ANALYST' && targetRole === 'L2_ANALYST') allowed = true;

    if (!allowed) {
      return res.status(403).json({ error: 'Forbidden: Assignment not allowed' });
    }

    const updated_by = req.session.username;
    
    await req.queryTenant('UPDATE incidents SET assigned_to=$1, updated_at=$2 WHERE id=$3',
      [assignee, Math.floor(Date.now() / 1000), id]);

    let noteBody = `Assigned to ${assignee} by ${updated_by}`;
    if (callerRole === 'L2_ANALYST' && targetRole === 'L3_ANALYST') {
      noteBody = `Escalated to L3 - assigned to ${assignee} by ${updated_by}`;
    }

    await req.queryTenant('INSERT INTO incident_notes (incident_id, author, body, note_type) VALUES ($1,$2,$3,$4)',
      [id, updated_by, noteBody, 'system']);

    const updatedIncRes = await req.queryTenant('SELECT * FROM incidents WHERE id=$1', [id]);
    const updatedInc = updatedIncRes.rows[0];
    await sendAssignmentEmail(updatedInc, assignee, req.queryTenant, req.tenantId);

    return res.status(200).json({ ok: true, incident: updatedInc });
  } catch (error) {
    console.error('[Incident Error] Failed to assign incident:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

module.exports = {
  getIncidents,
  getIncidentSummary,
  createIncident,
  getIncident,
  updateIncident,
  addNote,
  linkEvents,
  assignIncident
};
