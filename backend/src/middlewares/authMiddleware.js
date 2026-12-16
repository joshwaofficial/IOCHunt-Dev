// ════════════════════════════════════════════════════════════════
// IOC Hunt — Authentication & Key Validation Middleware
// ════════════════════════════════════════════════════════════════

const crypto = require('crypto');
const db = require('../config/db');
const { isRoleAboveOrEqual } = require('../config/roles');
const appMode = require('../config/appMode');
const { logSecurityEvent, EVENTS, SEVERITY } = require('../utils/securityLogger');
const { getCandidateCookieNames } = require('../utils/cookieHelper');
const { verifyTOTP } = require('../utils/totpHelper');
const { decryptText } = require('../utils/cryptoHelper');
const tenantDbManager = require('../config/tenantDbManager');

const STEP_UP_MFA_TTL_SECONDS = 600; // 10-minute sudo window

const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * Constant-time string comparison to prevent timing attacks
 */
function safeCompare(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Parses the session cookie or authorization token from request headers
 */
function parseSessionCookie(req) {
  // 1. Check Authorization Bearer header
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  // 2. Check X-Session-Token custom header
  if (req.headers['x-session-token']) {
    return req.headers['x-session-token'].trim();
  }

  const candidateNames = getCandidateCookieNames(req);

  // 3. Check parsed req.cookies if cookie-parser is active
  if (req.cookies) {
    for (const name of candidateNames) {
      if (req.cookies[name]) {
        return req.cookies[name];
      }
    }
  }

  // 4. Check raw Cookie headers
  const raw = req.headers.cookie || '';
  if (raw) {
    const cookiePairs = {};
    for (const part of raw.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k) {
        cookiePairs[k.trim()] = decodeURIComponent(v.join('='));
      }
    }
    for (const name of candidateNames) {
      if (cookiePairs[name]) {
        return cookiePairs[name];
      }
    }
  }

  return null;
}

/**
 * Retrieves a valid session from the control plane database.
 * Sessions now include tenant_id for multi-tenant routing.
 */
async function getSession(token) {
  if (!token) return null;
  const now = Math.floor(Date.now() / 1000);
  try {
    const tokenHash = hash(token);
    const res = await db.query(`
      SELECT s.token, s.user_id, s.username, s.expires_at, s.role, s.tenant_id,
             s.force_password_change, s.aggregator_name, s.display_name,
             s.last_activity_at, s.idle_timeout_mins, s.step_up_mfa_until, s.user_agent, s.ip_address
      FROM sessions s
      WHERE (s.token = $1 OR s.token = $2) AND s.expires_at > $3
    `, [tokenHash, token, now]);
    return res.rows[0] || null;
  } catch (err) {
    console.error('[AUTH] getSession error:', err.message);
    return null;
  }
}

/**
 * Express middleware to ensure a valid session exists and enforces mandatory password change.
 * Sets req.tenantId from the session's tenant_id — this is the SOLE source of truth
 * for which tenant database to route queries to.
 */
async function requireSession(req, res, next) {
  const token = parseSessionCookie(req);
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized: No session token provided' });
  }

  const session = await getSession(token);
  if (!session) {
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    logSecurityEvent({
      event: EVENTS.API_ERROR_4XX,
      severity: SEVERITY.WARN,
      ip: clientIp,
      detail: {
        path: req.originalUrl || req.url,
        reason: 'Invalid or expired session token presented'
      }
    });
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired session' });
  }

  const now = Math.floor(Date.now() / 1000);

  // 1. Idle Inactivity Check (if configured > 0)
  const idleTimeoutMins = Number(session.idle_timeout_mins) || 0;
  if (idleTimeoutMins > 0) {
    const lastActivity = Number(session.last_activity_at) || 0;
    const idleSeconds = now - lastActivity;
    if (idleSeconds > idleTimeoutMins * 60) {
      await db.query('DELETE FROM sessions WHERE token = $1', [session.token]);
      const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
      logSecurityEvent({
        event: 'SESSION_IDLE_TIMEOUT',
        severity: SEVERITY.WARN,
        ip: clientIp,
        user: session.username,
        tenant: session.tenant_id || req.tenantId || 'default',
        detail: `Session automatically invalidated after ${Math.floor(idleSeconds / 60)}m inactivity (threshold: ${idleTimeoutMins}m)`
      });
      return res.status(401).json({ error: 'Session expired due to inactivity', reason: 'inactivity_timeout' });
    }
  }

  // 2. User-Agent Fingerprint Validation (prevents session hijacking)
  const clientUserAgent = req.headers['user-agent'] || 'unknown';
  if (session.user_agent && session.user_agent !== 'unknown' && session.user_agent !== clientUserAgent) {
    return res.status(401).json({ error: 'Session anomaly detected: User-Agent mismatch' });
  }

  // 3. Activity sliding: update last_activity_at once every 60s for non-passive endpoints
  const passivePaths = ['/api/stream', '/api/ping', '/api/auth/keep-alive'];
  if (!passivePaths.includes(req.path)) {
    const lastAct = Number(session.last_activity_at) || 0;
    if (now - lastAct > 60) {
      db.query('UPDATE sessions SET last_activity_at = $1 WHERE token = $2', [now, session.token]).catch(() => {});
    }
  }

  req.session = session;
  // Set tenant context from the authenticated session (NEVER from client input)
  req.tenantId = session.tenant_id || null;

  // Enforce password change strictly: only allow password change and logout endpoints
  const isAllowedPath = req.path === '/change-password' || req.path === '/logout' || req.path === '/me';
  if ((session.force_password_change === 1 || session.force_password_change === true) && !isAllowedPath) {
    return res.status(403).json({
      error: 'Forbidden: Mandatory password change required before accessing the system',
      force_password_change: true
    });
  }

  next();
}

/**
 * Permissive session extractor middleware.
 * Attaches req.session and req.tenantId if a valid session exists, but never
 * rejects the request with 401. Ideal for logout routes where cleanup should
 * proceed regardless of session validity.
 */
async function optionalSession(req, res, next) {
  try {
    const token = parseSessionCookie(req);
    if (token) {
      const session = await getSession(token);
      if (session) {
        req.session = session;
        req.tenantId = session.tenant_id || null;
      }
    }
  } catch (_) {}
  next();
}

/**
 * Express middleware to validate API key for agent log ingestion and aggregator syncing.
 * Queries the control plane `tenants` table to map the API key to a specific tenant database.
 */
async function requireKey(req, res, next) {
  let key = req.headers['x-api-key'] || req.headers['x-aggregator-key'];
  
  if (!key && req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
    key = req.headers.authorization.split(' ')[1];
  }

  if (!key) {
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    logSecurityEvent({
      event: EVENTS.TRAFFIC_INVALID_KEY,
      severity: SEVERITY.WARN,
      ip: clientIp,
      detail: {
        path: req.originalUrl || req.url,
        reason: 'Missing API key'
      }
    });
    return res.status(401).json({ error: 'Unauthorized: Missing API key' });
  }

  const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
  const cleanKey = key.trim();
  const reportedMachine =
    req.headers['x-machine-name'] ||
    req.headers['x-hostname'] ||
    req.headers['x-machine-id'] ||
    req.body?.machine ||
    req.params?.machine ||
    req.query?.machine ||
    null;

  try {
    // 1. Check Unique Agent Keys (Zero-Trust Machine Binding & TOFU)
    const agentKeyService = require('../services/agentKeyService');
    const agentKeyRes = await agentKeyService.validateAndBindAgentKey(cleanKey, reportedMachine, clientIp);

    if (agentKeyRes.valid) {
      req.authType = 'agent_unique_key';
      req.isAgentKey = true;
      req.tenantId = agentKeyRes.tenantId || (appMode.isAggregator() ? 'aggregator' : 'default');
      req.boundMachine = agentKeyRes.boundMachine;
      req.agentKeyId = agentKeyRes.id;
      return next();
    } else if (agentKeyRes.reason && agentKeyRes.reason.includes('Machine identity mismatch')) {
      logSecurityEvent({
        event: 'AGENT_MACHINE_SPOOF_ATTEMPT',
        severity: SEVERITY.CRITICAL,
        ip: clientIp,
        tenantId: agentKeyRes.tenantId || 'unknown',
        detail: {
          reason: agentKeyRes.internalReason || agentKeyRes.reason,
          path: req.originalUrl || req.url,
          reportedMachine,
          boundMachine: agentKeyRes.boundMachine
        }
      });
      return res.status(403).json({ error: agentKeyRes.reason });
    }

    if (appMode.isAggregator()) {
      // Aggregator local validation: strictly allow only verified local key hash or central key
      const settingsRes = await db.query('SELECT agent_api_key_hash, central_api_key FROM settings WHERE id = 1');
      const localHash = settingsRes.rows[0]?.agent_api_key_hash;
      const centralKey = settingsRes.rows[0]?.central_api_key;
      
      if (
        (localHash && safeCompare(localHash, hash(cleanKey))) || 
        (centralKey && safeCompare(cleanKey, centralKey))
      ) {
        req.authType = 'aggregator_agent';
        // Aggregators only manage a single database
        req.tenantId = 'aggregator'; 
        return next();
      }
    } else {
      // Central Server multi-tenant validation
      const tenantRes = await db.query(
        'SELECT id, tenant_id, company_name, status FROM tenants WHERE api_key_hash = $1 AND status = $2',
        [hash(cleanKey), 'active']
      );
      if (tenantRes.rows.length > 0) {
        const tenant = tenantRes.rows[0];
        req.tenantId = tenant.tenant_id;
        req.authType = 'tenant_agent';
        return next();
      }
    }
  } catch (e) {
    console.error('[AUTH] Error checking API key in requireKey:', e.message);
  }

  logSecurityEvent({
    event: EVENTS.TRAFFIC_INVALID_KEY,
    severity: SEVERITY.WARN,
    ip: clientIp,
    detail: {
      path: req.originalUrl || req.url,
      reason: 'Invalid API key provided'
    }
  });
  return res.status(401).json({ error: 'Unauthorized: Invalid API key' });
}

/**
 * Express middleware that allows either valid agent/aggregator API key OR a valid dashboard session
 */
async function requireSessionOrKey(req, res, next) {
  let key = req.headers['x-api-key'] || req.headers['x-aggregator-key'];
  
  if (!key && req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
    key = req.headers.authorization.split(' ')[1];
  }

  if (key) {
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const cleanKey = key.trim();
    const reportedMachine =
      req.headers['x-machine-name'] ||
      req.headers['x-hostname'] ||
      req.headers['x-machine-id'] ||
      req.body?.machine ||
      req.params?.machine ||
      req.params?.id ||
      req.query?.machine ||
      null;

    try {
      // 1. Check Unique Agent Keys (Zero-Trust Machine Binding)
      const agentKeyService = require('../services/agentKeyService');
      const agentKeyRes = await agentKeyService.validateAndBindAgentKey(cleanKey, reportedMachine, clientIp);

      if (agentKeyRes.valid) {
        req.authType = 'agent_unique_key';
        req.isAgentKey = true;
        req.tenantId = agentKeyRes.tenantId || (appMode.isAggregator() ? 'aggregator' : 'default');
        req.boundMachine = agentKeyRes.boundMachine;
        req.agentKeyId = agentKeyRes.id;
        return next();
      }

      if (appMode.isAggregator()) {
        const settingsRes = await db.query('SELECT agent_api_key_hash, central_api_key FROM settings WHERE id = 1');
        const localHash = settingsRes.rows[0]?.agent_api_key_hash;
        const centralKey = settingsRes.rows[0]?.central_api_key;
        if (
          (localHash && safeCompare(localHash, hash(cleanKey))) || 
          (centralKey && safeCompare(cleanKey, centralKey))
        ) {
          req.authType = 'aggregator_agent';
          req.tenantId = 'aggregator';
          return next();
        }
      } else {
        const tenantRes = await db.query(
          'SELECT id, tenant_id, company_name, status FROM tenants WHERE api_key_hash = $1 AND status = $2',
          [hash(cleanKey), 'active']
        );
        if (tenantRes.rows.length > 0) {
          const tenant = tenantRes.rows[0];
          req.tenantId = tenant.tenant_id;
          req.authType = 'tenant_agent';
          return next();
        }
      }
    } catch (e) {
      console.error('[AUTH] Error checking API key in requireSessionOrKey:', e.message);
    }
    // If a key was provided but we didn't return next(), it means the key is invalid as an API key.
    // However, it might be a valid session token (e.g., from the browser frontend sending a Bearer token).
    // We fall back to requireSession instead of immediately failing.
  }
  return requireSession(req, res, next);
}

/**
 * Express middleware to ensure the user has admin privileges
 */
function requireAdmin(req, res, next) {
  const role = req.session?.role;
  if (!req.session || !isRoleAboveOrEqual(role, 'ADMIN')) {
    return res.status(403).json({ error: 'Forbidden: Admin privileges required' });
  }
  next();
}

/**
 * Express middleware to ensure the user has analyst privileges
 */
function requireAnalyst(req, res, next) {
  const role = req.session?.role;
  if (!req.session || !isRoleAboveOrEqual(role, 'L1_ANALYST')) {
    return res.status(403).json({ error: 'Forbidden: Analyst privileges required' });
  }
  next();
}

/**
 * Look up the current session's user record from the appropriate control/tenant database.
 */
async function getSessionUser(session) {
  let queryFn = db.query.bind(db);
  if (session.tenant_id && session.tenant_id !== 'default' && appMode.isCentralServer()) {
    try {
      const tPool = await tenantDbManager.getTenantPool(session.tenant_id);
      queryFn = tPool.query.bind(tPool);
    } catch (_) {}
  }
  const res = await queryFn(
    'SELECT id, username, password_hash, salt, mfa_enabled, mfa_secret FROM users WHERE id = $1',
    [session.user_id]
  );
  return res.rows[0] || null;
}

/**
 * Verify a step-up MFA credential (requires TOTP MFA to be enabled on the user's account).
 */
async function verifyStepUpCredential(req, credential) {
  const user = await getSessionUser(req.session);
  if (!user) return { ok: false, mfaEnabled: false, error: 'User account not found' };

  const mfaEnabled = Boolean(user.mfa_enabled && user.mfa_secret);
  if (!mfaEnabled) {
    return {
      ok: false,
      mfaEnabled: false,
      notEnrolled: true,
      error: 'Two-Factor Authentication (MFA) must be enabled on your account before performing Agent Key actions.'
    };
  }

  if (!credential || typeof credential !== 'string' || !credential.trim()) {
    return { ok: false, mfaEnabled: true, missing: true };
  }

  const clean = credential.trim();
  const plainSecret = user.mfa_secret.startsWith('v1:') ? decryptText(user.mfa_secret) : user.mfa_secret;
  const valid = verifyTOTP(plainSecret, clean);
  return { ok: valid, mfaEnabled: true, error: valid ? null : 'Invalid MFA verification code' };
}

/**
 * Step-up MFA ("Sudo Mode") middleware for sensitive admin operations.
 * @param {Object} options
 * @param {boolean} options.alwaysPrompt - When true, bypasses the cached 10-minute window.
 */
function requireStepUpMfa({ alwaysPrompt = false } = {}) {
  return async (req, res, next) => {
    try {
      if (!req.session) {
        return res.status(401).json({ error: 'Unauthorized: Active session required' });
      }

      const now = Math.floor(Date.now() / 1000);
      const stepUpUntil = Number(req.session.step_up_mfa_until) || 0;

      if (!alwaysPrompt && stepUpUntil > now) {
        return next();
      }

      const credential = req.body?.mfaCode || req.headers['x-mfa-code'] || '';
      const check = await verifyStepUpCredential(req, credential);

      if (!check.ok) {
        if (check.notEnrolled) {
          return res.status(403).json({
            error: check.error,
            code: 'MFA_NOT_ENABLED',
            mfaEnabled: false,
            alwaysPrompt
          });
        }
        if (!check.missing) {
          logSecurityEvent({
            event: EVENTS.AUTH_MFA_FAILED,
            severity: SEVERITY.WARN,
            tenantId: req.tenantId || 'default',
            user: req.session.username,
            ip: req.ip,
            detail: { action: req.originalUrl, reason: check.error || 'Step-up MFA failed' }
          });
        }
        return res.status(403).json({
          error: check.missing ? 'Step-up MFA verification required' : check.error,
          code: 'STEP_UP_MFA_REQUIRED',
          mfaEnabled: true,
          alwaysPrompt
        });
      }

      const newUntil = now + STEP_UP_MFA_TTL_SECONDS;
      if (!alwaysPrompt) {
        await db.query('UPDATE sessions SET step_up_mfa_until = $1 WHERE token = $2', [newUntil, req.session.token]);
        req.session.step_up_mfa_until = newUntil;
      }

      logSecurityEvent({
        event: 'STEP_UP_MFA_VERIFIED',
        severity: SEVERITY.INFO,
        tenantId: req.tenantId || 'default',
        user: req.session.username,
        ip: req.ip,
        detail: { action: req.originalUrl, alwaysPrompt }
      });

      return next();
    } catch (err) {
      console.error('[AUTH] requireStepUpMfa error:', err);
      return res.status(500).json({ error: 'Step-up verification failed' });
    }
  };
}

module.exports = {
  parseSessionCookie,
  getSession,
  requireSession,
  optionalSession,
  requireAdmin,
  requireAnalyst,
  requireKey,
  requireSessionOrKey,
  requireStepUpMfa,
  verifyStepUpCredential,
  getSessionUser,
  STEP_UP_MFA_TTL_SECONDS
};
