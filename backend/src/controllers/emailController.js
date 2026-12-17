
const cron = require('node-cron');
const appMode = require('../config/appMode');
const { getSmtpConfig, createTransporter } = require('../utils/emailHelper');
const { startSchedule, stopSchedule } = require('../utils/emailScheduler');
const { generateAndSendReport, buildReportDataAndPdf } = require('../utils/reportBuilder');
const { encryptText } = require('../utils/cryptoHelper');
const { isString, isEmail, isInteger, parseSafeInt, isPositiveInteger, sanitizeText } = require('../utils/inputValidator');

// ── GET /api/smtp/config ─────────────────────────────────────────────────────
// Returns SMTP settings (password stripped for security)
exports.getSmtpConfig = async (req, res) => {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Email reporting is only available on Central Server' });
  }
  try {
    const q = req.queryTenant || req.queryControlPlane;
    const cfg = await getSmtpConfig(q);
    if (cfg) delete cfg.password;  // Never send password to frontend
    res.json(cfg || {});
  } catch (err) {
    console.error('[SMTP Config] Get error:', err);
    res.status(500).json({ error: 'Failed to retrieve SMTP configuration' });
  }
};

// ── POST /api/smtp/config ────────────────────────────────────────────────────
// Saves SMTP settings. Password is AES-encrypted before storage.
exports.updateSmtpConfig = async (req, res) => {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Email reporting is only available on Central Server' });
  }
  try {
    const {
      host = '', port = 587, secure = 0, username = '',
      password = '', from_addr = '', from_name = 'IOC Hunt', enabled = 0
    } = req.body;

    if (host && typeof host !== 'string') {
      return res.status(400).json({ error: 'Invalid host format' });
    }
    const safePort = parseSafeInt(port, 587, 1, 65535);
    if (from_addr && !isEmail(from_addr)) {
      return res.status(400).json({ error: 'Invalid from_addr email address' });
    }

    const safeHost = typeof host === 'string' ? host.trim().slice(0, 255) : '';
    const safeUsername = typeof username === 'string' ? username.trim().slice(0, 255) : '';
    const safeFromName = typeof from_name === 'string' ? sanitizeText(from_name).slice(0, 100) : 'IOC Hunt';

    const q = req.queryTenant || req.queryControlPlane;
    const existingRes = await q('SELECT password FROM smtp_config WHERE id=1');
    const existing = existingRes.rows[0];

    // If user provided a new password → encrypt it.
    // If blank → keep the existing encrypted password.
    const finalPw = (password && typeof password === 'string')
      ? encryptText(password)
      : (existing ? existing.password : '');

    await q(
      `INSERT INTO smtp_config (id, host, port, secure, username, password, from_addr, from_name, enabled)
       VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET
         host = EXCLUDED.host,
         port = EXCLUDED.port,
         secure = EXCLUDED.secure,
         username = EXCLUDED.username,
         password = EXCLUDED.password,
         from_addr = EXCLUDED.from_addr,
         from_name = EXCLUDED.from_name,
         enabled = EXCLUDED.enabled`,
      [safeHost, safePort, secure ? 1 : 0, safeUsername, finalPw,
       typeof from_addr === 'string' ? from_addr.trim().slice(0, 254) : '', safeFromName, enabled ? 1 : 0]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[SMTP Config] Update error:', err);
    res.status(500).json({ error: 'Failed to update SMTP configuration' });
  }
};

// ── PATCH /api/smtp/config/enabled ───────────────────────────────────────────
// Toggles the Scheduled Emails Engine enabled state without overwriting other fields
exports.toggleSmtpEnabled = async (req, res) => {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Email reporting is only available on Central Server' });
  }
  try {
    const q = req.queryTenant || req.queryControlPlane;
    const nextEnabled = req.body?.enabled ? 1 : 0;
    await q(
      `INSERT INTO smtp_config (id, enabled)
       VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled`,
      [nextEnabled]
    );
    res.json({ ok: true, enabled: nextEnabled });
  } catch (err) {
    console.error('[SMTP Config] Toggle enabled error:', err);
    res.status(500).json({ error: 'Failed to update Scheduled Emails Engine state' });
  }
};

// ── POST /api/smtp/test ──────────────────────────────────────────────────────
// Sends a test email to verify SMTP connectivity
exports.testSmtp = async (req, res) => {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Email reporting is only available on Central Server' });
  }
  const { to } = req.body;
  if (!isEmail(to)) {
    return res.status(400).json({ error: 'Valid destination email address required' });
  }

  try {
    const q = req.queryTenant || req.queryControlPlane;
    const cfg = await getSmtpConfig(q);
    if (!cfg || !cfg.host) throw new Error('SMTP not configured');
    const t = createTransporter(cfg);
    await t.sendMail({
      from: `"${cfg.from_name}" <${cfg.from_addr}>`,
      to: to.trim(),
      subject: 'IOC Hunt — SMTP Test',
      html: '<p>SMTP is configured correctly for <b>IOC Hunt</b>.</p>',
    });
    res.json({ ok: true });
  } catch (e) {
    console.error('[SMTP Test] Error:', e.message);
    const detail = e.response || e.message || 'Please check your SMTP settings.';
    res.status(400).json({ error: `Failed to send test email: ${detail}` });
  }
};

// ── GET /api/smtp/schedules ──────────────────────────────────────────────────
exports.getSchedules = async (req, res) => {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Email reporting is only available on Central Server' });
  }
  try {
    const rowsRes = await req.queryTenant('SELECT * FROM email_schedules ORDER BY id DESC');
    res.json(rowsRes.rows);
  } catch (err) {
    console.error('[Schedules] Get error:', err);
    res.status(500).json({ error: 'Failed to retrieve schedules' });
  }
};

// Helper to validate comma-separated list of emails
function validateRecipients(recipientsStr) {
  if (typeof recipientsStr !== 'string' || !recipientsStr.trim()) return false;
  const emails = recipientsStr.split(',').map(e => e.trim()).filter(Boolean);
  if (emails.length === 0 || emails.length > 50) return false;
  return emails.every(e => isEmail(e));
}

// ── POST /api/smtp/schedules ─────────────────────────────────────────────────
// Creates a new schedule and starts its cron job if enabled
exports.createSchedule = async (req, res) => {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Email reporting is only available on Central Server' });
  }
  try {
    const {
      name, recipients, cron_expr = '0 8 * * 1', duration = 24,
      aggregator = '', machine = '', severity = '', category = '',
      include_fw = 1, enabled = 1
    } = req.body;

    if (!isString(name, 1, 100)) {
      return res.status(400).json({ error: 'Schedule name is required (1-100 characters)' });
    }
    if (!validateRecipients(recipients)) {
      return res.status(400).json({ error: 'Recipients must be a valid comma-separated list of email addresses' });
    }
    if (typeof cron_expr !== 'string' || !cron.validate(cron_expr.trim())) {
      return res.status(400).json({ error: 'Invalid cron expression' });
    }

    const safeDuration = parseSafeInt(duration, 24, 1, 8760);
    const safeName = sanitizeText(name).slice(0, 100);
    const safeRecipients = recipients.split(',').map(e => e.trim()).filter(Boolean).join(',');
    const safeCronExpr = cron_expr.trim();

    const infoRes = await req.queryTenant(
      `INSERT INTO email_schedules
       (name,recipients,cron_expr,duration,aggregator,machine,severity,category,include_fw,enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [safeName, safeRecipients, safeCronExpr, safeDuration,
       typeof aggregator === 'string' ? sanitizeText(aggregator).slice(0, 64) : '',
       typeof machine === 'string' ? sanitizeText(machine).slice(0, 64) : '',
       typeof severity === 'string' ? sanitizeText(severity).slice(0, 32) : '',
       typeof category === 'string' ? sanitizeText(category).slice(0, 64) : '',
       include_fw ? 1 : 0, enabled ? 1 : 0]
    );

    const sRes = await req.queryTenant(
      'SELECT * FROM email_schedules WHERE id=$1', [infoRes.rows[0].id]
    );
    const s = sRes.rows[0];
    if (s.enabled) startSchedule(s, req.tenantId);  // Register cron immediately
    res.json({ ok: true, id: s.id });
  } catch (err) {
    console.error('[Schedules] Create error:', err);
    res.status(500).json({ error: 'Failed to create schedule' });
  }
};

// ── PATCH /api/smtp/schedules/:id ────────────────────────────────────────────
// Updates an existing schedule, restarts its cron job
exports.updateSchedule = async (req, res) => {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Email reporting is only available on Central Server' });
  }
  try {
    if (!isPositiveInteger(req.params.id)) {
      return res.status(400).json({ error: 'Invalid schedule ID' });
    }
    const scheduleId = parseInt(req.params.id, 10);

    const {
      name, recipients, cron_expr, duration, aggregator, machine,
      severity, category, include_fw, enabled
    } = req.body;

    const existingRes = await req.queryTenant(
      'SELECT * FROM email_schedules WHERE id=$1', [scheduleId]
    );
    const existing = existingRes.rows[0];
    if (!existing) return res.status(404).json({ error: 'Schedule not found' });

    if (recipients !== undefined && !validateRecipients(recipients)) {
      return res.status(400).json({ error: 'Invalid recipient email addresses' });
    }
    if (cron_expr !== undefined && (typeof cron_expr !== 'string' || !cron.validate(cron_expr.trim()))) {
      return res.status(400).json({ error: 'Invalid cron expression' });
    }

    const updated = {
      name: name !== undefined ? sanitizeText(String(name)).slice(0, 100) : existing.name,
      recipients: recipients !== undefined ? recipients.split(',').map(e => e.trim()).filter(Boolean).join(',') : existing.recipients,
      cron_expr: cron_expr !== undefined ? cron_expr.trim() : existing.cron_expr,
      duration: duration !== undefined ? parseSafeInt(duration, existing.duration, 1, 8760) : existing.duration,
      aggregator: aggregator !== undefined ? sanitizeText(String(aggregator)).slice(0, 64) : existing.aggregator,
      machine: machine !== undefined ? sanitizeText(String(machine)).slice(0, 64) : existing.machine,
      severity: severity !== undefined ? sanitizeText(String(severity)).slice(0, 32) : existing.severity,
      category: category !== undefined ? sanitizeText(String(category)).slice(0, 64) : existing.category,
      include_fw: include_fw !== undefined ? (include_fw ? 1 : 0) : existing.include_fw,
      enabled: enabled !== undefined ? (enabled ? 1 : 0) : existing.enabled,
    };

    await req.queryTenant(
      `UPDATE email_schedules
       SET name=$1,recipients=$2,cron_expr=$3,duration=$4,
           aggregator=$5,machine=$6,severity=$7,category=$8,include_fw=$9,enabled=$10
       WHERE id=$11`,
      [updated.name, updated.recipients, updated.cron_expr, updated.duration,
       updated.aggregator, updated.machine, updated.severity, updated.category,
       updated.include_fw, updated.enabled, scheduleId]
    );

    const sRes = await req.queryTenant(
      'SELECT * FROM email_schedules WHERE id=$1', [scheduleId]
    );
    const s = sRes.rows[0];

    // Restart cron: stop old → start new (if enabled)
    stopSchedule(s.id, req.tenantId);
    if (s.enabled) startSchedule(s, req.tenantId);

    res.json({ ok: true });
  } catch (err) {
    console.error('[Schedules] Update error:', err);
    res.status(500).json({ error: 'Failed to update schedule' });
  }
};

// ── DELETE /api/smtp/schedules/:id ───────────────────────────────────────────
exports.deleteSchedule = async (req, res) => {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Email reporting is only available on Central Server' });
  }
  try {
    if (!isPositiveInteger(req.params.id)) {
      return res.status(400).json({ error: 'Invalid schedule ID' });
    }
    const scheduleId = parseInt(req.params.id, 10);

    const existingRes = await req.queryTenant(
      'SELECT id FROM email_schedules WHERE id=$1', [scheduleId]
    );
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Schedule not found' });
    }

    stopSchedule(scheduleId, req.tenantId);
    await req.queryTenant('DELETE FROM email_schedules WHERE id=$1', [scheduleId]);
    res.json({ ok: true });
  } catch (err) {
    console.error('[Schedules] Delete error:', err);
    res.status(500).json({ error: 'Failed to delete schedule' });
  }
};

// ── POST /api/smtp/schedules/:id/run ─────────────────────────────────────────
// Manually triggers a schedule to send a report immediately
exports.runSchedule = async (req, res) => {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Email reporting is only available on Central Server' });
  }
  try {
    if (!isPositiveInteger(req.params.id)) {
      return res.status(400).json({ error: 'Invalid schedule ID' });
    }
    const scheduleId = parseInt(req.params.id, 10);

    const sRes = await req.queryTenant(
      'SELECT * FROM email_schedules WHERE id=$1', [scheduleId]
    );
    const s = sRes.rows[0];
    if (!s) return res.status(404).json({ error: 'Schedule not found' });

    try {
      await generateAndSendReport(s, req.queryTenant, true);
      await req.queryTenant(
        'UPDATE email_schedules SET last_run=$1,last_status=$2 WHERE id=$3',
        [Math.floor(Date.now() / 1000), 'OK', s.id]
      );
      res.json({ ok: true });
    } catch (e) {
      console.error('[Schedules] Manual run report send failed:', e.message);
      await req.queryTenant(
        'UPDATE email_schedules SET last_run=$1,last_status=$2 WHERE id=$3',
        [Math.floor(Date.now() / 1000), 'ERROR: ' + e.message.slice(0, 120), s.id]
      );
      res.status(500).json({ error: e.message || 'Failed to generate or send report' });
    }
  } catch (err) {
    console.error('[Schedules] Run error:', err);
    res.status(500).json({ error: 'Failed to trigger schedule run' });
  }
};

// ── GET /api/smtp/preview-pdf ───────────────────────────────────────────────
// Generates and directly streams a simulation PDF report for immediate download
exports.previewPdf = async (req, res) => {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Email reporting is only available on Central Server' });
  }
  try {
    const rawPeriod = (req.query.period || 'daily').toLowerCase();
    const period = rawPeriod.replace(/[^a-z0-9_-]/g, '') || 'daily';
    const q = req.queryTenant || req.queryControlPlane;

    const { pdfBuffer } = await buildReportDataAndPdf({
      period,
      simulated: req.query.simulated === 'true',
      aggregator: req.query.aggregator || '',
      machine: req.query.machine || '',
      severity: req.query.severity || '',
      category: req.query.category || '',
      name: `${period.toUpperCase()} Security Threat Intelligence Report`
    }, q);

    const dateStr = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="IOCHunt_${period.toUpperCase()}_Live_Report_${dateStr}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('[PDF Preview Error]:', err);
    res.status(500).json({ error: 'Failed to generate PDF preview: ' + err.message });
  }
};

// Generates and streams PDF report for a specific saved schedule
exports.previewSchedulePdf = async (req, res) => {
  if (appMode.isAggregator()) {
    return res.status(403).json({ error: 'Email reporting is only available on Central Server' });
  }
  try {
    if (!isPositiveInteger(req.params.id)) {
      return res.status(400).json({ error: 'Invalid schedule ID' });
    }
    const scheduleId = parseInt(req.params.id, 10);
    const q = req.queryTenant || req.queryControlPlane;

    const sRes = await q('SELECT * FROM email_schedules WHERE id=$1', [scheduleId]);
    const s = sRes.rows[0];
    if (!s) return res.status(404).json({ error: 'Schedule not found' });

    const { pdfBuffer } = await buildReportDataAndPdf(s, q);

    const dateStr = new Date().toISOString().slice(0, 10);
    const safeName = (s.name || 'Report').replace(/[^a-zA-Z0-9_-]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="IOCHunt_${safeName}_${dateStr}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('[Schedule PDF Preview Error]:', err);
    res.status(500).json({ error: 'Failed to generate PDF preview: ' + err.message });
  }
};

