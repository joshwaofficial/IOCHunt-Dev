// ════════════════════════════════════════════════════════════════
// IOC Hunt — Unified Security Platform Server
// ════════════════════════════════════════════════════════════════
// Supports:
// 1. Dynamic Mode: Central Management Server vs Branch Aggregator
// 2. Separate PostgreSQL Database per Aggregator Node
// 3. First-Time Web Setup Wizard with Mode Selection
// 4. Unified Direct Agent Ingestion (Scenario 2) & Aggregator Ingestion (Scenario 1)
// ════════════════════════════════════════════════════════════════

const express = require('express');
const compression = require('compression');
const hpp = require('hpp');
const cookieParser = require('cookie-parser');
const path = require('path');
const fs = require('fs');
const { createSecurityHeadersMiddleware } = require('./middlewares/securityHeaders');
const { createCorsMiddleware } = require('./middlewares/corsConfig');
require('dotenv').config();

// ── Security Configuration Validation (Non-blocking startup audit) ──
const { validateSecurityConfig } = require('./utils/securityValidator');
validateSecurityConfig();

const { logSecurityEvent, EVENTS, SEVERITY } = require('./utils/securityLogger');
const auditMiddleware = require('./middlewares/auditMiddleware');
const sanitizationMiddleware = require('./middlewares/sanitizationMiddleware');



const db = require('./config/db');
const appMode = require('./config/appMode');
const { databaseContext } = require('./middlewares/tenantMiddleware');
const { requireCentralServer, requireAggregator } = require('./middlewares/modeGuard');
const { requireSession, requireKey, requireSessionOrKey } = require('./middlewares/authMiddleware');
const sseBroadcaster = require('./services/sseBroadcaster');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Trust Reverse Proxy X-Forwarded-For

// Enforce HTTPS if behind reverse proxy forwarding plain HTTP (308 preserves POST body for API agents)
app.use((req, res, next) => {
  const proto = req.headers['x-forwarded-proto'];
  if (proto && proto.toLowerCase() === 'http') {
    const status = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? 308 : 301;
    let safeHost = null;
    if (process.env.FRONTEND_URL) {
      try { safeHost = new URL(process.env.FRONTEND_URL).host; } catch (_) {}
    }
    if (!safeHost && req.headers.host) {
      const candidate = String(req.headers.host).trim().toLowerCase();
      const allowedHosts = (process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(o => { try { return new URL(o.trim()).host.toLowerCase(); } catch (_) { return ''; } })
        .filter(Boolean);
      if (allowedHosts.includes(candidate) || /^(localhost|127\.0\.0\.1|\d{1,3}(?:\.\d{1,3}){3})(:\d+)?$/.test(candidate)) {
        safeHost = candidate;
      }
    }
    if (!safeHost) {
      return res.status(400).json({ error: 'Invalid Host header' });
    }
    const safePath = req.url.startsWith('/') ? req.url : '/';
    return res.redirect(status, `https://${safeHost}${safePath}`);
  }
  next();
});

// ── Security Headers Middleware (CSP, nosniff, DENY, HSTS, Referrer, Permissions) ──
app.use(createSecurityHeadersMiddleware());

// ── Secure CORS Configuration (Restricted Trusted Origins, No Wildcards) ──
app.use(createCorsMiddleware());
app.use(compression({
  filter: (req, res) => {
    if (req.path && req.path.includes('/stream')) return false;
    return compression.filter(req, res);
  },
  threshold: 1024
}));
app.use(hpp());
app.use(cookieParser());
app.use(sanitizationMiddleware);
app.use(auditMiddleware);


// ── Database Context Middleware ─────────────────────────────────
app.use(databaseContext);

// ── Global API Rate Limiter ─────────────────────────────────────
const { globalApiLimiter } = require('./middlewares/rateLimiters');
app.use('/api', globalApiLimiter);

// ── Core Routes ────────────────────────────────────────────────
const instanceRoutes = require('./routes/instanceRoutes');
const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const machineRoutes = require('./routes/machineRoutes');
const incidentRoutes = require('./routes/incidentRoutes');
const reportRoutes = require('./routes/reportRoutes');
const emailRoutes = require('./routes/emailRoutes');
const policyRoutes = require('./routes/policyRoutes');
const groupRoutes = require('./routes/groupRoutes');
const dashboardRoutes = require('./routes/dashboardRoutes');
const firewallController = require('./controllers/firewallController');
const logRoutes = require('./routes/logRoutes');

const jsonWithSanitize = (opts) => [express.json(opts), sanitizationMiddleware];

// Instance Information & Setup Wizard
app.use('/api/instance', jsonWithSanitize(), instanceRoutes);

// Auth & Users
app.use('/api/auth', jsonWithSanitize(), authRoutes);
app.use('/api/users', jsonWithSanitize(), userRoutes);
app.use('/api/agent-keys', jsonWithSanitize(), require('./routes/agentKeyRoutes'));

// Agent Connection Verification Challenge
app.get('/api/challenge', requireKey, (req, res) => {
  const crypto = require('crypto');
  const nonce = req.query.nonce;
  if (!nonce) return res.status(400).json({ error: 'nonce required' });
  
  // Use the raw key provided by the agent in the request to compute the HMAC
  const rawKey = req.headers['x-api-key'] || req.headers['x-aggregator-key'] || req.query.key;
  if (!rawKey) return res.status(401).json({ error: 'missing key' });

  const signature = crypto
    .createHmac('sha256', rawKey)
    .update(nonce)
    .digest('hex');
  res.json({ signature });
});

// Direct Agent Ingestion Endpoint (Scenario 2 or local branch agents)
app.use('/api/logs', jsonWithSanitize({ limit: '50mb' }), logRoutes);

// Machines & Incidents
app.use('/api/machines', jsonWithSanitize(), machineRoutes);
app.use('/api/incidents', (req, res, next) => {
  const appMode = require('./config/appMode');
  if (appMode.isAggregator()) {
    return res.status(403).json({
      error: 'Incidents cannot be created or managed on an Aggregator instance',
      currentMode: 'aggregator'
    });
  }
  next();
}, requireCentralServer, jsonWithSanitize(), incidentRoutes);

// Reports & Email Schedules
app.use('/api/reports', jsonWithSanitize(), reportRoutes);
app.use('/api/smtp', (req, res, next) => {
  const appMode = require('./config/appMode');
  if (appMode.isAggregator()) {
    return res.status(403).json({
      error: 'Email reports and SMTP settings cannot be managed on an Aggregator instance',
      currentMode: 'aggregator'
    });
  }
  next();
}, requireCentralServer, jsonWithSanitize(), emailRoutes);

// Policy & Machine Groups
app.use('/api/policy', jsonWithSanitize(), policyRoutes);
app.use('/api/groups', jsonWithSanitize(), groupRoutes);


// Firewall Analytics
app.get('/api/firewall/devices', requireSessionOrKey, firewallController.getDevices);
app.get('/api/firewall/topology', requireSessionOrKey, firewallController.getTopology);
app.get('/api/firewall/stats', requireSessionOrKey, firewallController.getFirewallStats);
app.get('/api/firewall/alerts', requireSessionOrKey, firewallController.getSecurityAlerts);
app.get('/api/firewall/live', requireSessionOrKey, firewallController.getLiveEvents);
app.get('/api/firewall/config-info', requireSessionOrKey, firewallController.getConfigInfo);
app.post('/api/firewall/ingest', requireSessionOrKey, express.json({ limit: '10mb' }), express.text({ limit: '10mb' }), sanitizationMiddleware, firewallController.ingestSyslog);

// SSE Real-Time Stream (authenticated + per-tenant isolated)
app.get('/api/stream', requireSession, sseBroadcaster.subscribe);

// ── Central Server Specific Modules ─────────────────────────────
const aggregatorRoutes = require('./routes/aggregatorRoutes');
const ingestRoutes = require('./routes/ingestRoutes');

// Intercept GET /api/aggregators to prevent 403 errors on the frontend when running as an Aggregator
app.get('/api/aggregators', requireSession, (req, res, next) => {
  const appMode = require('./config/appMode');
  if (!appMode.isCentralServer()) {
    return res.json({ data: [] });
  }
  next();
});

app.use('/api/aggregators', requireCentralServer, jsonWithSanitize(), aggregatorRoutes);
app.use('/api/ingest', requireCentralServer, ingestRoutes); // Handles batch streams

// ── Data Retention & Expiration Management (Central & Branch) ──
const retentionRoutes = require('./routes/retentionRoutes');
app.use('/api/retention', jsonWithSanitize(), retentionRoutes);

// ── Threat Hunting & Threat Intelligence Feeds ──
const threatHuntingRoutes = require('./routes/threatHuntingRoutes');
app.use('/api/threat-hunting', jsonWithSanitize(), threatHuntingRoutes);

// ── Aggregator Specific Modules ─────────────────────────────────
const aggregatorSettingsRoutes = require('./modules/aggregator/routes/settingsRoutes');
const fwSourceRoutes = require('./modules/aggregator/routes/fwSourceRoutes');

app.use('/api/settings', requireAggregator, jsonWithSanitize(), aggregatorSettingsRoutes);
app.use('/api/fw-sources', requireAggregator, jsonWithSanitize(), fwSourceRoutes);

// ── Health Check ────────────────────────────────────────────────
app.get('/api/ping', (req, res) => {
  const config = appMode.getConfig();
  res.json({
    ok: true,
    mode: config.mode,
    deployment_mode: config.deploymentMode,
    company_id: config.companyId,
    setup_complete: config.setupComplete
  });
});

// ── Server Status (API Status) ──────────────────────────────────
app.get('/api/status', (req, res) => {
  res.json({ status: 'online' });
});

// Dashboard Metrics (Catch-all for /api routes)
app.use('/api', dashboardRoutes);

// Global Error Handler for malformed JSON payloads
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    console.warn(`[HTTP] Bad JSON payload received from ${req.ip} on ${req.method} ${req.originalUrl}:`, err.message);
    return res.status(400).json({ error: 'Malformed JSON payload' });
  }
  next(err);
});

// Static Frontend Serving
const staticPath = path.join(__dirname, '../../frontend/dist');
if (process.env.SERVE_STATIC === 'true' || fs.existsSync(staticPath)) {
  app.use(express.static(staticPath, {
    maxAge: '1d',
    setHeaders: (res, filePath) => {
      if (filePath.includes('/assets/') || filePath.match(/\.[a-f0-9]{8,}\.(js|css|png|jpg|svg|woff2?)$/i)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }
  }));
  app.use((req, res, next) => {
    // Only send index.html for navigation requests that expect HTML
    // Exclude API requests and direct requests for files with extensions (like .js, .css, .png)
    if (req.method === 'GET' && !req.path.startsWith('/api') && req.accepts('html') && !req.path.match(/\.[a-z0-9]+$/i)) {
      const indexPath = path.join(staticPath, 'index.html');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      return res.sendFile(indexPath, err => {
        if (err) next();
      });
    }
    next();
  });
}

// 404 Handler for unmatched API and static requests
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Safe Global Error Handler (never leak stack traces or internal server details)
app.use((err, req, res, next) => {
  const status = err.status || 500;
  console.error('[Global Error]', err);
  if (status >= 500) {
    logSecurityEvent({
      event: EVENTS.API_ERROR_5XX,
      severity: SEVERITY.ERROR,
      ip: req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown',
      user: req.user?.username || null,
      tenant: req.tenantId || 'default',
      detail: {
        method: req.method,
        path: req.originalUrl || req.url,
        errorMessage: err.message
      }
    });
  }
  res.status(status).json({ error: 'Internal server error' });
});

// ── Background Session & Inactivity Reaper (every 10 seconds) ─────
const { purgeIdleSessions } = require('./services/sessionReaper');
setInterval(async () => {
  try {
    await purgeIdleSessions();
    const now = Math.floor(Date.now() / 1000);
    await db.query('DELETE FROM mfa_pending WHERE expires_at < $1', [now]).catch(() => {});
    try {
      const tenantDbManager = require('./config/tenantDbManager');
      const tRes = await db.query("SELECT tenant_id FROM tenants WHERE status = 'active'");
      for (const t of (tRes.rows || [])) {
        try {
          const tPool = await tenantDbManager.getTenantPool(t.tenant_id);
          await tPool.query('DELETE FROM mfa_pending WHERE expires_at < $1', [now]).catch(() => {});
        } catch (_) {}
      }
    } catch (_) {}
  } catch (e) {
    console.error('[Session Reaper Error]', e.message);
  }
}, 10 * 1000);

// ── Server Bootstrap & Background Services Initialization ───────
const PORT = process.env.PORT || process.env.CENTRAL_PORT || process.env.AGGREGATOR_PORT || 4001;

const { initSchedules } = require('./utils/emailScheduler');
const { initSyslogReceiver } = require('./utils/syslogReceiver');
const { initSourceWatchers } = require('./utils/fwWatcher');
const { startSyncService } = require('./modules/aggregator/services/syncService');
const { startRetentionService } = require('./modules/aggregator/services/retentionService');
const { startCentralRetentionService } = require('./services/centralRetentionService');
const { ensureCertificates } = require('./utils/certManager');
const { startWorker } = require('./workers/bulkWorker');
const { startCriticalAlertWorker } = require('./workers/criticalAlertWorker');
const { startThreatIntelSync } = require('./workers/threatFeedWorker');

const https = require('https');
const http = require('http');

db.initDB().then(async () => {
  // Check and generate TLS certificates
  const certInfo = ensureCertificates();

  // Load instance configuration from DB or Env
  const config = await appMode.loadInstanceConfig(db);

  const useHttps = process.env.USE_HTTPS !== 'false';
  const protocol = useHttps && certInfo?.certPath ? 'HTTPS (Strictly Encrypted)' : 'HTTP';

  console.log('══════════════════════════════════════════════════════');
  console.log(`  IOC Hunt — Unified Security Platform`);
  console.log(`  Instance Mode:   ${config.mode.toUpperCase()}`);
  console.log(`  Deployment:      ${config.deploymentMode.toUpperCase()}`);
  if (config.companyName) {
    console.log(`  Company:         ${config.companyName}`);
  }
  console.log(`  Protocol:        ${protocol}`);
  console.log(`  Setup Completed: ${config.setupComplete ? 'YES' : 'PENDING (Setup Wizard Available)'}`);
  console.log(`  Port:            ${PORT}`);
  console.log('══════════════════════════════════════════════════════');

  // Initialize Email Reporting Schedules, Critical Log Alert Worker & Central Retention (Central Server only)
  if (!appMode.isAggregator()) {
    initSchedules().catch(console.error);
    startCriticalAlertWorker();
    startCentralRetentionService();
    startThreatIntelSync();
  }

  // If running in Aggregator mode, start local syslog, watchers, and central sync
  if (appMode.isAggregator()) {
    console.log('[Bootstrap] Initializing Aggregator Background Services...');
    // Ensure aggregator database has no local incident or email reporting records
    const db = require('./config/db');
    db.query('TRUNCATE TABLE incidents, incident_notes, incident_events CASCADE;').catch(() => {});
    db.query('TRUNCATE TABLE email_schedules CASCADE;').catch(() => {});
    initSyslogReceiver().catch(err => console.error('[Syslog Error]', err.message));
    initSourceWatchers().catch(err => console.error('[Watcher Error]', err.message));
    startWorker().catch(err => console.error('[BulkWorker Error]', err.message));
    startSyncService();
    startRetentionService();
  }

  // If running in Central Server mode, start multi-tenant syslog and bulk ingest worker
  if (config.mode === 'central_server') {
    console.log('[Bootstrap] Initializing Central SaaS Background Services...');
    initSyslogReceiver().catch(err => console.error('[Syslog Error]', err.message));
    startWorker().catch(err => console.error('[BulkWorker Error]', err.message));
  }

  // Strictly HTTPS Server by default
  let server;
  if (useHttps && certInfo && certInfo.keyPath && certInfo.certPath && fs.existsSync(certInfo.keyPath) && fs.existsSync(certInfo.certPath)) {
    const tlsOptions = {
      key: fs.readFileSync(certInfo.keyPath),
      cert: fs.readFileSync(certInfo.certPath)
    };
    const { getNetworkIps } = require('./utils/networkHelper');
    server = https.createServer(tlsOptions, app);
    server.listen(PORT, '0.0.0.0', () => {
      const ips = getNetworkIps();
      console.log(`[HTTPS] Strictly Secure TLS Server active:`);
      console.log(`  ➜ Local:   https://localhost:${PORT}`);
      ips.forEach(ip => console.log(`  ➜ Network: https://${ip}:${PORT}`));
    });
  } else {
    const { getNetworkIps } = require('./utils/networkHelper');
    server = http.createServer(app);
    server.listen(PORT, '0.0.0.0', () => {
      const ips = getNetworkIps();
      console.log(`[HTTP] Server active:`);
      console.log(`  ➜ Local:   http://localhost:${PORT}`);
      ips.forEach(ip => console.log(`  ➜ Network: http://${ip}:${PORT}`));
    });
  }

  // Graceful shutdown for Docker SIGTERM / SIGINT
  let shuttingDown = false;
  async function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Shutdown] Received ${signal}. Draining connections...`);

    const forceTimer = setTimeout(() => {
      console.error('[Shutdown] Timed out waiting for drain; forcing exit.');
      process.exit(1);
    }, 15000);
    forceTimer.unref();

    try {
      if (server) {
        await new Promise((resolve) => server.close(() => resolve()));
      }
      const { closeSyslogReceiver } = require('./utils/syslogReceiver');
      await closeSyslogReceiver().catch(() => {});

      const { stopSyncService } = require('./modules/aggregator/services/syncService');
      await stopSyncService().catch(() => {});

      const { stopWorker } = require('./workers/bulkWorker');
      await stopWorker().catch(() => {});

      const { closeRedis } = require('./config/redisClient');
      await closeRedis().catch(() => {});

      const tenantDbManager = require('./config/tenantDbManager');
      await tenantDbManager.closeAllPools().catch(() => {});

      if (db.pool && typeof db.pool.end === 'function') {
        await db.pool.end().catch(() => {});
      }
      console.log('[Shutdown] Clean exit.');
      clearTimeout(forceTimer);
      process.exit(0);
    } catch (shutdownErr) {
      console.error('[Shutdown] Error during cleanup:', shutdownErr.message);
      clearTimeout(forceTimer);
      process.exit(1);
    }
  }

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}).catch(err => {
  console.error('[FATAL] Initialization failed:', err.message);
  process.exit(1);
});
// Trigger reload: 2026-08-04T22:03:00

