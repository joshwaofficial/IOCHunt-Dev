// ════════════════════════════════════════════════════════════════
// IOC Hunt — Authentication Controller
// ════════════════════════════════════════════════════════════════

const User = require('../models/User');
const { hashPassword, verifyPassword, decryptText } = require('../utils/cryptoHelper');
const crypto = require('crypto');
const db = require('../config/db');
const tenantDbManager = require('../config/tenantDbManager');
const { verifyTOTP } = require('../utils/totpHelper');
const appMode = require('../config/appMode');
const sseBroadcaster = require('../services/sseBroadcaster');
const { sendSecurityAlertEmail } = require('../utils/emailHelper');
const { logSecurityEvent, EVENTS, SEVERITY } = require('../utils/securityLogger');
const { getSessionCookieOptions, getClearCookieOptions, getSessionCookieName, getClearCookieNames } = require('../utils/cookieHelper');
const { parseSessionCookie } = require('../middlewares/authMiddleware');

/**
 * Validates password complexity
 */
function validatePasswordStrength(password) {
  if (!password || typeof password !== 'string') {
    return 'Password is required';
  }
  if (password.length < 8) {
    return 'Password must be at least 8 characters long';
  }
  if (!/[A-Z]/.test(password)) {
    return 'Password must contain at least one uppercase letter';
  }
  if (!/[a-z]/.test(password)) {
    return 'Password must contain at least one lowercase letter';
  }
  if (!/[0-9]/.test(password)) {
    return 'Password must contain at least one number';
  }
  if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?`~]/.test(password)) {
    return 'Password must contain at least one special character (!@#$%^&* etc.)';
  }
  return null;
}

// Helper to decrypt AES-256-GCM (v1:) and legacy AES-256-CBC
function decryptData(encryptedString) {
  if (!encryptedString || typeof encryptedString !== 'string') return null;
  try {
    const { decryptText } = require('../utils/cryptoHelper');
    return decryptText(encryptedString);
  } catch (err) {
    console.error('[Decrypt] Error decrypting API key:', err.message);
    return null;
  }
}

// ════════════════════════════════════════════════════════════════
// Account Lockout Configuration & Storage
// Policy: 7 allowed attempts within 15 minutes -> 15 minute lock on 8th attempt
// ════════════════════════════════════════════════════════════════
const MAX_FAILED_ATTEMPTS = 7;
const LOCKOUT_WINDOW_SECONDS = 15 * 60;   // 15 minutes window
const LOCKOUT_DURATION_SECONDS = 15 * 60; // 15 minutes lockout duration

function formatRemainingTime(ms) {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  if (minutes > 0 && seconds > 0) {
    return `${minutes} minute${minutes !== 1 ? 's' : ''} and ${seconds} second${seconds !== 1 ? 's' : ''}`;
  } else if (minutes > 0) {
    return `${minutes} minute${minutes !== 1 ? 's' : ''}`;
  } else {
    return `${seconds} second${seconds !== 1 ? 's' : ''}`;
  }
}

// In-memory fallback store if Redis is unavailable
const memoryLockoutStore = new Map();

// Periodic cleanup of expired in-memory lockout records (every 15 min)
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of memoryLockoutStore.entries()) {
    if (val.lockedUntil && now > val.lockedUntil) {
      memoryLockoutStore.delete(key);
    } else if (val.firstAttempt && now - val.firstAttempt > LOCKOUT_WINDOW_SECONDS * 1000) {
      memoryLockoutStore.delete(key);
    }
  }
}, LOCKOUT_WINDOW_SECONDS * 1000).unref();

/**
 * Check if account is locked and return remaining seconds, or 0 if not locked.
 */
async function getAccountLockoutRemaining(lockoutKey) {
  // 1. Try Redis if available
  try {
    const { getRedisClient, isRedisConnected } = require('../config/redisClient');
    if (isRedisConnected()) {
      const redis = getRedisClient();
      const ttl = await redis.ttl(`lockout:active:${lockoutKey}`);
      if (ttl > 0) return ttl;
    }
  } catch (_) {
    // Redis error, fall back to in-memory store
  }

  // 2. In-memory check
  const mem = memoryLockoutStore.get(lockoutKey);
  if (mem && mem.lockedUntil) {
    const now = Date.now();
    if (now < mem.lockedUntil) {
      return Math.ceil((mem.lockedUntil - now) / 1000);
    } else {
      memoryLockoutStore.delete(lockoutKey);
    }
  }
  return 0;
}

/**
 * Record a failed login attempt. Locks account if threshold is exceeded.
 */
async function recordFailedAttempt(lockoutKey) {
  // 1. Try Redis
  try {
    const { getRedisClient, isRedisConnected } = require('../config/redisClient');
    if (isRedisConnected()) {
      const redis = getRedisClient();
      const failKey = `lockout:failed:${lockoutKey}`;
      const activeLockKey = `lockout:active:${lockoutKey}`;

      const attempts = await redis.incr(failKey);
      if (attempts === 1) {
        await redis.expire(failKey, LOCKOUT_WINDOW_SECONDS);
      }

      if (attempts > MAX_FAILED_ATTEMPTS) {
        await redis.set(activeLockKey, 'locked', 'EX', LOCKOUT_DURATION_SECONDS);
        await redis.del(failKey);
        return { locked: true, remainingSeconds: LOCKOUT_DURATION_SECONDS };
      }
      return { locked: false, attemptsRemaining: Math.max(0, MAX_FAILED_ATTEMPTS - attempts) };
    }
  } catch (_) {
    // Redis error, fall back to in-memory
  }

  // 2. In-memory fallback
  const now = Date.now();
  let entry = memoryLockoutStore.get(lockoutKey);
  if (!entry || (entry.firstAttempt && now - entry.firstAttempt > LOCKOUT_WINDOW_SECONDS * 1000)) {
    entry = { count: 1, firstAttempt: now, lockedUntil: null };
  } else {
    entry.count += 1;
  }

  if (entry.count > MAX_FAILED_ATTEMPTS) {
    entry.lockedUntil = now + LOCKOUT_DURATION_SECONDS * 1000;
    memoryLockoutStore.set(lockoutKey, entry);
    return { locked: true, remainingSeconds: LOCKOUT_DURATION_SECONDS };
  }

  memoryLockoutStore.set(lockoutKey, entry);
  return { locked: false, attemptsRemaining: Math.max(0, MAX_FAILED_ATTEMPTS - entry.count) };
}

/**
 * Clear failed attempts and active lockout upon successful authentication.
 */
async function clearLockout(lockoutKey) {
  try {
    const { getRedisClient, isRedisConnected } = require('../config/redisClient');
    if (isRedisConnected()) {
      const redis = getRedisClient();
      await redis.del(`lockout:failed:${lockoutKey}`, `lockout:active:${lockoutKey}`);
    }
  } catch (_) {
    // Ignore Redis errors
  }
  memoryLockoutStore.delete(lockoutKey);
}

/**
 * Reset IP-level rate limiter on successful login.
 */
function resetLoginRateLimit(req) {
  try {
    const authRoutes = require('../routes/authRoutes');
    if (authRoutes.loginLimiter && typeof authRoutes.loginLimiter.resetKey === 'function') {
      const clientIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.ip || '').split(',')[0].trim() || req.ip;
      if (clientIp) authRoutes.loginLimiter.resetKey(clientIp);
      if (req.ip && req.ip !== clientIp) authRoutes.loginLimiter.resetKey(req.ip);
    }
  } catch (_) {}
}

/**
 * Resolves effective session duration (hours) and idle timeout (minutes)
 * Hierarchy: User Custom -> User Preset -> Tenant Setting -> Role Smart Default
 */
async function resolveSessionPolicy(user, tenantId, queryTenant) {
  let durationHours = 8;
  let idleMins = 0;

  // 1. User-level Custom Policy
  if (user?.session_policy === 'custom') {
    if (user.custom_session_hours && Number(user.custom_session_hours) > 0) {
      durationHours = Math.min(168, Math.max(1, Number(user.custom_session_hours)));
    }
    if (user.custom_idle_mins !== null && user.custom_idle_mins !== undefined && !isNaN(Number(user.custom_idle_mins))) {
      idleMins = Math.max(0, Number(user.custom_idle_mins));
    }
    return { durationHours, idleMins };
  }

  // 2. User-level Presets
  if (user?.session_policy === 'wallboard_24h') {
    return { durationHours: 24, idleMins: 0 };
  }
  if (user?.session_policy === 'soc_shift_8h') {
    return { durationHours: 8, idleMins: 0 };
  }
  if (user?.session_policy === 'strict_30m') {
    return { durationHours: 8, idleMins: 30 };
  }

  // 3. Check Tenant-level Setting
  try {
    let tenantPolicy = null;
    if (tenantId && tenantId !== 'default' && tenantId !== 'aggregator') {
      const tRes = await db.query('SELECT session_policy, session_lifetime_hours, idle_timeout_mins FROM tenants WHERE tenant_id = $1', [tenantId]);
      if (tRes.rows.length > 0 && tRes.rows[0].session_policy) {
        tenantPolicy = tRes.rows[0];
      }
    } else {
      const q = queryTenant || db.query.bind(db);
      const sRes = await q('SELECT session_policy, session_lifetime_hours, idle_timeout_mins FROM settings LIMIT 1');
      if (sRes.rows.length > 0 && sRes.rows[0].session_policy) {
        tenantPolicy = sRes.rows[0];
      }
    }

    if (tenantPolicy) {
      if (tenantPolicy.session_policy === 'custom') {
        return {
          durationHours: Math.min(168, Math.max(1, Number(tenantPolicy.session_lifetime_hours) || 8)),
          idleMins: Math.max(0, Number(tenantPolicy.idle_timeout_mins) || 0)
        };
      }
      if (tenantPolicy.session_policy === 'wallboard_24h') return { durationHours: 24, idleMins: 0 };
      if (tenantPolicy.session_policy === 'soc_shift_8h') return { durationHours: 8, idleMins: 0 };
      if (tenantPolicy.session_policy === 'strict_30m') return { durationHours: 8, idleMins: 30 };
    }
  } catch (_) {}

  // 4. Role Smart Defaults
  if (user?.role === 'VIEWER') {
    return { durationHours: 24, idleMins: 0 };
  }
  if (user?.role === 'L1_ANALYST' || user?.role === 'L2_ANALYST' || user?.role === 'L3_ANALYST') {
    return { durationHours: 8, idleMins: 30 };
  }
  if (user?.role === 'ADMIN') {
    return { durationHours: 8, idleMins: 60 };
  }
  return { durationHours: 8, idleMins: 30 };
}

/**
 * Helper to record failure and return locked or invalid credentials response.
 */
async function handleFailedLogin(lockoutKey, res, req = null, user = null, tenant = 'default') {
  const result = await recordFailedAttempt(lockoutKey);
  const clientIp = (req?.headers?.['x-forwarded-for'] || req?.socket?.remoteAddress || req?.ip || '').split(',')[0].trim() || 'unknown';
  if (result.locked) {
    const remainingSeconds = result.remainingSeconds || LOCKOUT_DURATION_SECONDS;
    const formatted = formatRemainingTime(remainingSeconds * 1000);
    const errorMsg = `Account is temporarily locked due to multiple failed login attempts. Please try again in ${formatted}.`;
    logSecurityEvent({
      event: EVENTS.AUTH_ACCOUNT_LOCKED,
      severity: SEVERITY.WARN,
      ip: clientIp,
      user: user || 'unknown',
      tenant: tenant || 'default',
      detail: { lockoutKey, retryAfter: remainingSeconds }
    });
    return res.status(423).json({
      error: errorMsg,
      message: errorMsg,
      retryAfter: remainingSeconds
    });
  }
  logSecurityEvent({
    event: EVENTS.AUTH_LOGIN_FAILED,
    severity: SEVERITY.WARN,
    ip: clientIp,
    user: user || 'unknown',
    tenant: tenant || 'default',
    detail: { reason: 'Invalid credentials' }
  });
  return res.status(401).json({ error: 'Invalid credentials' });
}

async function login(req, res) {
  try {
    let { username, password, workspace_id, confirm_takeover } = req.body || {};
    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Username and password are required and must be strings' });
    }
    
    username = username.trim();
    password = password.trim();

    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password cannot be empty' });
    }

    if (username.length > 100 || password.length > 256) {
      return res.status(400).json({ error: 'Username or password exceeds maximum length' });
    }

    if (workspace_id && typeof workspace_id !== 'string') {
      return res.status(400).json({ error: 'Workspace ID must be a string' });
    }

    const clientIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.ip || '').split(',')[0].trim() || 'unknown';
    const userAgent = req.headers['user-agent'] || 'unknown';

    const normalizedUser = String(username).trim().toLowerCase();
    const normalizedWorkspace = (workspace_id && typeof workspace_id === 'string')
      ? workspace_id.trim().toLowerCase()
      : 'default';
    const lockoutKey = `${normalizedWorkspace}:${normalizedUser}`;

    // Check account lockout status before performing expensive operations
    const remainingLockout = await getAccountLockoutRemaining(lockoutKey);
    if (remainingLockout > 0) {
      const formatted = formatRemainingTime(remainingLockout * 1000);
      const errorMsg = `Account is temporarily locked due to multiple failed login attempts. Please try again in ${formatted}.`;
      return res.status(423).json({
        error: errorMsg,
        message: errorMsg,
        retryAfter: remainingLockout
      });
    }

    if (appMode.isCentralServer()) {
      if (!workspace_id) {
        return res.status(400).json({ error: 'Workspace ID is required for SaaS login' });
      }

      let tenantId = null;
      let tenantPool = null;
      let companyName = '';

      // Look up the tenant in the control plane
      const tenantRes = await db.query(
        'SELECT tenant_id, company_name, status FROM tenants WHERE tenant_id = $1',
        [workspace_id.trim().toLowerCase()]
      );

      if (tenantRes.rows.length === 0) {
        return res.status(401).json({ error: 'Invalid workspace ID' });
      }

      const tenant = tenantRes.rows[0];
      if (tenant.status !== 'active') {
        return res.status(403).json({ error: 'This workspace has been deactivated' });
      }

      tenantId = tenant.tenant_id;
      companyName = tenant.company_name;

      // Get a connection to the tenant's database
      try {
        tenantPool = await tenantDbManager.getTenantPool(tenantId);
      } catch (err) {
        console.error(`[Auth] Failed to connect to tenant DB for ${tenantId}:`, err.message);
        return res.status(500).json({ error: 'Unable to connect to workspace database' });
      }

      // Look up the user in the TENANT's database
      const userRes = await tenantPool.query(
        'SELECT * FROM users WHERE LOWER(username) = LOWER($1)',
        [username.trim()]
      );

      if (userRes.rows.length === 0) {
        return await handleFailedLogin(lockoutKey, res, req, username, tenantId);
      }

      const user = userRes.rows[0];
      const isValid = await verifyPassword(password, user.password_hash, user.salt);
      
      if (!isValid) {
        return await handleFailedLogin(lockoutKey, res, req, username, tenantId);
      }

      // Successful credentials verification: clear failed login attempts and rate limiter
      await clearLockout(lockoutKey);
      resetLoginRateLimit(req);

      // Check for active unexpired session for this tenant user
      const now = Math.floor(Date.now() / 1000);
      const activeSessionRes = await db.query(
        'SELECT token, ip_address, user_agent, created_at, expires_at FROM sessions WHERE user_id = $1 AND tenant_id = $2 AND expires_at > $3 ORDER BY created_at DESC LIMIT 1',
        [user.id, tenantId, now]
      );

      if (activeSessionRes.rows.length > 0 && confirm_takeover !== true) {
        const activeSession = activeSessionRes.rows[0];
        return res.status(409).json({
          session_already_active: true,
          active_session: {
            ip_address: activeSession.ip_address || 'unknown',
            user_agent: activeSession.user_agent || 'unknown',
            created_at: activeSession.created_at
          },
          message: 'This account is currently active on another device. Do you want to log out that device and continue?'
        });
      }

      // MFA check
      if (user.mfa_enabled) {
        const rawToken = crypto.randomBytes(32).toString('hex');
        const expiresAt = Math.floor(Date.now() / 1000) + 300;

        // Store mfa_pending strictly in the isolated tenant database
        await tenantPool.query(
          'INSERT INTO mfa_pending (token, user_id, username, role, tenant_id, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
          [rawToken, user.id, user.username, user.role, tenantId, expiresAt]
        );

        // Prefix tempToken with tenantId so verification requests route directly to tenant DB
        const tempToken = `${tenantId}:${rawToken}`;

        return res.status(200).json({
          message: 'MFA required',
          mfa_required: true,
          tempToken: tempToken
        });
      }

      // Single active session enforcement: terminate old sessions
      if (activeSessionRes.rows.length > 0) {
        await db.query('DELETE FROM sessions WHERE user_id = $1 AND tenant_id = $2', [user.id, tenantId]);
        
        // Push real-time event to terminate the old session immediately
        try {
          sseBroadcaster.broadcast('session_revoked', {
            user_id: user.id,
            tenant_id: tenantId,
            reason: 'concurrent_takeover'
          });
        } catch (_) {}

        // Email notification
        if (user.email) {
          sendSecurityAlertEmail({
            to: user.email,
            username: user.username,
            ip: clientIp,
            userAgent: userAgent,
            time: now
          }).catch(() => {});
        }

        try {
          logSecurityEvent({
            event: EVENTS.AUTH_SESSION_TAKEOVER,
            severity: SEVERITY.WARN,
            ip: clientIp,
            user: user.username,
            tenant: tenantId,
            detail: { message: 'Terminated previous session due to new login takeover' }
          });
        } catch (_) {}
      }

      // Resolve effective session duration & idle timeout
      const { durationHours, idleMins } = await resolveSessionPolicy(user, tenantId, tenantPool.query.bind(tenantPool));
      const isForcedChange = user.force_password_change === 1 || user.force_password_change === true;
      const token = await User.createSession(user.id, user.username, user.role, tenantId, clientIp, userAgent, isForcedChange ? 1 : 0, durationHours, idleMins);

      // Update last login in tenant DB
      await tenantPool.query('UPDATE users SET last_login = $1 WHERE id = $2', [now, user.id]);

      // Set secure session cookie with dynamic policy lifetime
      res.cookie(getSessionCookieName(req), token, getSessionCookieOptions(req, {
        maxAge: durationHours * 3600 * 1000
      }));

      // Clear any prior idle signout flag upon new successful login
      try {
        await tenantPool.query('UPDATE users SET last_idle_signout = NULL WHERE id = $1', [user.id]);
      } catch (_) {}

      logSecurityEvent({
        event: EVENTS.AUTH_LOGIN_SUCCESS,
        severity: SEVERITY.INFO,
        ip: clientIp,
        user: user.username,
        tenant: tenantId,
        detail: { role: user.role, company: companyName, sessionHours: durationHours, idleMins }
      });

      return res.status(200).json({
        message: 'Login successful',
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          aggregator_name: user.aggregator_name || null,
          display_name: user.display_name || null,
          force_password_change: isForcedChange,
          tenant_id: tenantId,
          company_name: companyName,
          instance_mode: 'central_server',
          deployment_mode: 'cloud',
          idle_timeout_mins: idleMins,
          session_policy: user.session_policy || 'inherit'
        }
      });
    }

    // ── Legacy Single-Tenant / Aggregator Login (no workspace_id) ────────
    // Falls back to the original login flow for backwards compatibility
    const user = await User.findByUsername(username);
    if (!user) {
      return await handleFailedLogin(lockoutKey, res, req, username, 'default');
    }

    const isValid = await verifyPassword(password, user.password_hash, user.salt);
    if (!isValid) {
      return await handleFailedLogin(lockoutKey, res, req, username, user.aggregator_name ? 'aggregator' : 'default');
    }

    // Successful credentials verification: clear failed login attempts and rate limiter
    await clearLockout(lockoutKey);
    resetLoginRateLimit(req);

    const targetTenant = user.aggregator_name ? 'aggregator' : 'default';
    const now = Math.floor(Date.now() / 1000);

    // Check for active unexpired session
    const activeSessionRes = await db.query(
      'SELECT token, ip_address, user_agent, created_at, expires_at FROM sessions WHERE user_id = $1 AND (tenant_id = $2 OR tenant_id = \'\' OR tenant_id IS NULL) AND expires_at > $3 ORDER BY created_at DESC LIMIT 1',
      [user.id, targetTenant, now]
    );

    if (activeSessionRes.rows.length > 0 && confirm_takeover !== true) {
      const activeSession = activeSessionRes.rows[0];
      return res.status(409).json({
        session_already_active: true,
        active_session: {
          ip_address: activeSession.ip_address || 'unknown',
          user_agent: activeSession.user_agent || 'unknown',
          created_at: activeSession.created_at
        },
        message: 'This account is currently active on another device. Do you want to log out that device and continue?'
      });
    }

    // MFA check
    if (user.mfa_enabled) {
      const tempToken = crypto.randomBytes(32).toString('hex');
      const expiresAt = Math.floor(Date.now() / 1000) + 300; // 5 mins
      
      await db.query(
        'INSERT INTO mfa_pending (token, user_id, username, role, tenant_id, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [tempToken, user.id, user.username, user.role, targetTenant, expiresAt]
      );
      
      return res.status(200).json({ 
        message: 'MFA required', 
        mfa_required: true, 
        tempToken: tempToken 
      });
    }

    // Invalidate previous sessions
    if (activeSessionRes.rows.length > 0) {
      await db.query(
        'DELETE FROM sessions WHERE user_id = $1 AND (tenant_id = $2 OR tenant_id = \'\' OR tenant_id IS NULL)',
        [user.id, targetTenant]
      );

      try {
        sseBroadcaster.broadcast('session_revoked', {
          user_id: user.id,
          tenant_id: targetTenant,
          reason: 'concurrent_takeover'
        });
      } catch (_) {}

      if (user.email) {
        sendSecurityAlertEmail({
          to: user.email,
          username: user.username,
          ip: clientIp,
          userAgent: userAgent,
          time: now
        }).catch(() => {});
      }

      try {
        logSecurityEvent({
          event: EVENTS.AUTH_SESSION_TAKEOVER,
          severity: SEVERITY.WARN,
          ip: clientIp,
          user: user.username,
          tenant: targetTenant,
          detail: { message: 'Terminated previous session due to new login takeover' }
        });
      } catch (_) {}
    }

    // Generate authenticated single session
    const isForcedChange = user.force_password_change === 1 || user.force_password_change === true;
    const { durationHours, idleMins } = await resolveSessionPolicy(user, targetTenant, db.query.bind(db));
    const token = await User.createSession(user.id, user.username, user.role, targetTenant, clientIp, userAgent, isForcedChange ? 1 : 0, durationHours, idleMins);
    await User.updateLastLogin(user.id);

    // Set secure session cookie with dynamic policy lifetime
    res.cookie(getSessionCookieName(req), token, getSessionCookieOptions(req, {
      maxAge: durationHours * 3600 * 1000
    }));

    // If logging in as Central Super Admin on a Central node, ensure instance_mode is central_server
    if (!appMode.isAggregator() && user.role === 'ADMIN' && !user.aggregator_name) {
      await db.query(`
        UPDATE instance_config 
        SET instance_mode = 'central_server', setup_complete = TRUE 
        WHERE id = 1
      `);
      const { setConfig, MODES } = require('../config/appMode');
      setConfig({
        mode: MODES.CENTRAL,
        setupComplete: true,
        source: 'database'
      });
    }

    // Clear any prior idle signout flag upon new successful login
    try {
      await db.query('UPDATE users SET last_idle_signout = NULL WHERE id = $1', [user.id]);
    } catch (_) {}

    logSecurityEvent({
      event: EVENTS.AUTH_LOGIN_SUCCESS,
      severity: SEVERITY.INFO,
      ip: clientIp,
      user: user.username,
      tenant: targetTenant,
      detail: { role: user.role }
    });

    return res.status(200).json({
      message: 'Login successful',
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        aggregator_name: user.aggregator_name || null,
        display_name: user.display_name || null,
        is_aggregator_admin: Boolean(user.aggregator_name || user.role === 'AGGREGATOR_ADMIN'),
        force_password_change: isForcedChange,
        instance_mode: user.aggregator_name ? 'aggregator' : 'central_server',
        deployment_mode: appMode.getConfig().deploymentMode,
        idle_timeout_mins: idleMins,
        session_policy: user.session_policy || 'inherit'
      }
    });
  } catch (error) {
    console.error('[Auth Error] Login failed:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function changePassword(req, res) {
  try {
    let { current_password, new_password, confirm_password } = req.body || {};

    if (!current_password || !new_password || !confirm_password ||
        typeof current_password !== 'string' || typeof new_password !== 'string' || typeof confirm_password !== 'string') {
      return res.status(400).json({ error: 'All password fields are required and must be strings' });
    }

    current_password = current_password.trim();
    new_password = new_password.trim();
    confirm_password = confirm_password.trim();

    if (new_password !== confirm_password) {
      return res.status(400).json({ error: 'New password and confirm password do not match' });
    }

    if (current_password === new_password) {
      return res.status(400).json({ error: 'New password cannot be identical to the current password' });
    }

    const validationError = validatePasswordStrength(new_password);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    // Support multi-tenancy by selecting the appropriate query function
    let queryFn;
    const { isAggregator } = require('../config/appMode');
    if (req.tenantId && req.tenantId !== 'default' && !isAggregator()) {
      const tenantDbManager = require('../config/tenantDbManager');
      const tenantPool = await tenantDbManager.getTenantPool(req.tenantId);
      queryFn = tenantPool.query.bind(tenantPool);
    } else {
      const db = require('../config/db');
      queryFn = db.query.bind(db);
    }

    const user = await User.findById(req.session.user_id, queryFn);
    if (!user) {
      return res.status(404).json({ error: 'User account not found' });
    }

    const isCurrentValid = await verifyPassword(current_password, user.password_hash, user.salt);
    if (!isCurrentValid) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    // Hash new password and reset force_password_change flag
    const { hash, salt } = await hashPassword(new_password);
    await User.updatePassword(user.id, hash, salt, queryFn);

    // Invalidate all active sessions for this user across all devices/browsers (INT-WAPT-M-002 remediation)
    await User.deleteSessionsByUserId(user.id, req.tenantId);

    // Clear session cookie so existing token cannot be reused
    for (const cookieName of getClearCookieNames(req)) {
      res.clearCookie(cookieName, getClearCookieOptions(req));
    }

    logSecurityEvent({
      event: EVENTS.AUTH_PASSWORD_CHANGED,
      severity: SEVERITY.INFO,
      ip: (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.ip || '').split(',')[0].trim() || 'unknown',
      user: user.username,
      tenant: req.tenantId || 'default',
      detail: { message: 'Password successfully changed, active sessions invalidated' }
    });

    return res.status(200).json({
      success: true,
      reauth_required: true,
      message: 'Password successfully changed and all active sessions have been terminated. Please log in again with your new password.'
    });
  } catch (error) {
    console.error('[Auth Error] Change password failed:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function mfaVerify(req, res) {
  try {
    const { tempToken, totpToken, workspace_id } = req.body || {};
    if (!tempToken || !totpToken || typeof tempToken !== 'string' || typeof totpToken !== 'string') {
      return res.status(400).json({ message: 'Token and code required and must be strings' });
    }

    let tenantId = (workspace_id && typeof workspace_id === 'string') ? workspace_id.trim().toLowerCase() : null;
    let rawToken = tempToken;

    // Parse tenantId from tempToken prefix (format: "tenantId:rawToken") if present
    if (tempToken.includes(':')) {
      const parts = tempToken.split(':');
      tenantId = parts[0].trim().toLowerCase();
      rawToken = parts.slice(1).join(':');
    }

    let targetPool = db;
    let queryFn = db.query.bind(db);
    let pending = null;

    if (tenantId && tenantId !== 'default' && appMode.isCentralServer()) {
      try {
        targetPool = await tenantDbManager.getTenantPool(tenantId);
        queryFn = targetPool.query.bind(targetPool);
      } catch (err) {
        console.error(`[Auth] Failed to connect to tenant DB for ${tenantId}:`, err.message);
        return res.status(500).json({ message: 'Unable to connect to workspace database' });
      }

      // Check isolated tenant database for mfa_pending
      const pendingRes = await targetPool.query(
        'SELECT * FROM mfa_pending WHERE token=$1 AND expires_at > $2',
        [rawToken, Math.floor(Date.now() / 1000)]
      );
      pending = pendingRes.rows[0];
    } else {
      // Standalone / legacy fallback to central db
      const pendingRes = await db.query(
        'SELECT * FROM mfa_pending WHERE token=$1 AND expires_at > $2',
        [rawToken, Math.floor(Date.now() / 1000)]
      );
      pending = pendingRes.rows[0];

      // If token was found in central DB but belongs to a tenant, route queryFn to tenant
      if (pending && pending.tenant_id && pending.tenant_id !== 'default' && appMode.isCentralServer()) {
        tenantId = pending.tenant_id;
        targetPool = await tenantDbManager.getTenantPool(tenantId);
        queryFn = targetPool.query.bind(targetPool);
      }
    }

    if (!pending) return res.status(401).json({ message: 'Session expired or invalid' });

    const user = await User.findById(pending.user_id, queryFn);
    if (!user || !user.mfa_enabled || !user.mfa_secret) {
      await targetPool.query('DELETE FROM mfa_pending WHERE token=$1', [rawToken]);
      return res.status(401).json({ message: 'Invalid user state' });
    }

    const plainMfaSecret = user.mfa_secret.startsWith('v1:') ? decryptText(user.mfa_secret) : user.mfa_secret;
    if (!verifyTOTP(plainMfaSecret, totpToken)) {
      // Track failed attempts per MFA challenge token and revoke after 5 failures
      const mfaFailMap = mfaVerify._failMap || (mfaVerify._failMap = new Map());
      const fails = (mfaFailMap.get(rawToken) || 0) + 1;
      if (fails >= 5) {
        mfaFailMap.delete(rawToken);
        await targetPool.query('DELETE FROM mfa_pending WHERE token=$1', [rawToken]).catch(() => {});
        return res.status(401).json({ message: 'Too many invalid MFA codes. Please log in again.' });
      }
      mfaFailMap.set(rawToken, fails);

      logSecurityEvent({
        event: EVENTS.AUTH_MFA_FAILED,
        severity: SEVERITY.WARN,
        ip: (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.ip || '').split(',')[0].trim() || 'unknown',
        user: user.username,
        tenant: pending?.tenant_id || tenantId || 'default',
        detail: { reason: 'Invalid MFA code', attempt: fails }
      });
      return res.status(401).json({ message: 'Invalid MFA code. Please try again.' });
    }
    if (mfaVerify._failMap) mfaVerify._failMap.delete(rawToken);

    // Cleanup pending challenge token
    await targetPool.query('DELETE FROM mfa_pending WHERE token=$1', [rawToken]);
    
    const clientIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.ip || '').split(',')[0].trim() || 'unknown';
    const userAgent = req.headers['user-agent'] || 'unknown';
    const targetTenant = appMode.isAggregator()
      ? 'aggregator'
      : (pending.tenant_id || tenantId || (user.aggregator_name ? 'aggregator' : 'default'));

    // Terminate existing sessions upon successful MFA verification
    await db.query('DELETE FROM sessions WHERE user_id = $1 AND (tenant_id = $2 OR tenant_id = \'\' OR tenant_id IS NULL)', [user.id, targetTenant]);
    sseBroadcaster.broadcast('session_revoked', {
      user_id: user.id,
      tenant_id: targetTenant,
      reason: 'concurrent_takeover'
    });

    // Session is created ONLY AFTER MFA verification succeeds
    const isForcedChange = user.force_password_change === 1 || user.force_password_change === true;
    const { durationHours, idleMins } = await resolveSessionPolicy(user, targetTenant, queryFn);
    const token = await User.createSession(user.id, user.username, user.role, targetTenant, clientIp, userAgent, isForcedChange ? 1 : 0, durationHours, idleMins);
    await User.updateLastLogin(user.id, queryFn);

    res.cookie(getSessionCookieName(req), token, getSessionCookieOptions(req, {
      maxAge: durationHours * 3600 * 1000
    }));

    // Clear any prior idle signout flag upon new successful login
    try {
      await queryFn('UPDATE users SET last_idle_signout = NULL WHERE id = $1', [user.id]);
    } catch (_) {}

    logSecurityEvent({
      event: EVENTS.AUTH_MFA_SUCCESS,
      severity: SEVERITY.INFO,
      ip: clientIp,
      user: user.username,
      tenant: targetTenant,
      detail: { role: user.role, sessionHours: durationHours, idleMins }
    });

    return res.status(200).json({
      message: 'Login successful',
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        aggregator_name: user.aggregator_name || null,
        display_name: user.display_name || null,
        is_aggregator_admin: Boolean(user.aggregator_name || user.role === 'AGGREGATOR_ADMIN'),
        force_password_change: isForcedChange,
        instance_mode: appMode.getConfig().mode,
        deployment_mode: appMode.getConfig().deploymentMode,
        idle_timeout_mins: idleMins,
        session_policy: user.session_policy || 'inherit'
      }
    });
  } catch (error) {
    console.error('[Auth Error] MFA verify failed:', error);
    return res.status(500).json({ message: 'Internal server error' });
  }
}

async function logout(req, res) {
  try {
    const token = parseSessionCookie(req) || req.session?.token;
    if (token) {
      await User.deleteSession(token).catch(() => {});
    }
    
    for (const cookieName of getClearCookieNames(req)) {
      res.clearCookie(cookieName, getClearCookieOptions(req));
    }

    const isIdle = req.query?.reason === 'inactivity_timeout' || req.body?.reason === 'inactivity_timeout';
    
    if (req.session?.user_id) {
      try {
        const q = req.queryTenant || db.query.bind(db);
        if (isIdle) {
          await q('UPDATE users SET last_idle_signout = $1 WHERE id = $2', [Math.floor(Date.now() / 1000), req.session.user_id]);
        } else {
          await q('UPDATE users SET last_idle_signout = NULL WHERE id = $1', [req.session.user_id]);
        }
      } catch (_) {}
    }

    logSecurityEvent({
      event: isIdle ? 'SESSION_IDLE_LOGOUT' : EVENTS.AUTH_LOGOUT,
      severity: SEVERITY.INFO,
      ip: (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.ip || '').split(',')[0].trim() || 'unknown',
      user: req.session?.username || null,
      tenant: req.tenantId || req.session?.tenant_id || 'default',
      detail: isIdle ? 'Automatic logout due to user inactivity timeout' : 'User signed out manually'
    });

    return res.status(200).json({ message: 'Logout successful' });
  } catch (error) {
    console.error('[Auth Error] Logout failed:', error);
    try {
      for (const cookieName of getClearCookieNames(req)) {
        res.clearCookie(cookieName, getClearCookieOptions(req));
      }
    } catch (_) {}
    return res.status(200).json({ message: 'Logout successful' });
  }
}

async function me(req, res) {
  try {
    const isForcedChange = req.session.force_password_change === 1 || req.session.force_password_change === true;
    const tenantId = req.session.tenant_id || req.tenantId || 'default';
    let companyName = appMode.getConfig().companyName || '';

    if (!companyName && tenantId && tenantId !== 'default' && tenantId !== 'aggregator') {
      try {
        const tRes = await db.query('SELECT company_name FROM tenants WHERE tenant_id = $1', [tenantId]);
        if (tRes.rows.length > 0 && tRes.rows[0].company_name) {
          companyName = tRes.rows[0].company_name;
        }
      } catch (_) {}
    }

    return res.status(200).json({
      user: {
        id: req.session.user_id,
        username: req.session.username,
        role: req.session.role,
        aggregator_name: req.session.aggregator_name || null,
        display_name: req.session.display_name || null,
        is_aggregator_admin: Boolean(req.session.aggregator_name || req.session.role === 'AGGREGATOR_ADMIN'),
        force_password_change: isForcedChange,
        instance_mode: appMode.getConfig().mode,
        deployment_mode: appMode.getConfig().deploymentMode,
        company_name: companyName,
        tenant_id: tenantId,
        idle_timeout_mins: Number(req.session.idle_timeout_mins) || 0,
        session_expires_at: Number(req.session.expires_at) || null,
        last_activity_at: Number(req.session.last_activity_at) || null
      }
    });
  } catch (error) {
    console.error('[Auth Error] Me query failed:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function setupBranchNode(req, res) {
  try {
    const appMode = require('../config/appMode');
    const cfg = appMode.getConfig();
    const callerRole = req.session?.role?.toUpperCase();
    const isAdminSession = Boolean(req.session && (callerRole === 'ADMIN' || callerRole === 'SUPERADMIN'));
    if (cfg.setupComplete && !isAdminSession) {
      return res.status(403).json({ error: 'Setup is already completed. Administrator authentication required.' });
    }

    let { central_url, pairing_code, username, password } = req.body || {};
    if (!central_url || !pairing_code || !username || !password ||
        typeof central_url !== 'string' || typeof pairing_code !== 'string' ||
        typeof username !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Central Server URL, pairing_code, username, and password are required and must be strings' });
    }

    const { isValidSafeUrl, isIdentifier } = require('../utils/inputValidator');
    if (!isValidSafeUrl(central_url)) {
      return res.status(400).json({ error: 'Invalid or restricted Central Server URL' });
    }

    const trimmedUser = username.trim().toLowerCase();
    if (!isIdentifier(trimmedUser, 3, 32)) {
      return res.status(400).json({ error: 'Username must be 3-32 characters long and contain only letters, numbers, hyphens, and underscores' });
    }
    const pwdError = validatePasswordStrength(password);
    if (pwdError) {
      return res.status(400).json({ error: pwdError });
    }

    const https = require('https');
    const axios = require('axios');
    const agent = new https.Agent({ rejectUnauthorized: false });

    const normalizedCentralUrl = central_url.replace(/\/+$/, '');
    const pairEndpoint = `${normalizedCentralUrl}/api/aggregators/pair`;

    // 1. Exchange one-time pairing code with Central Server (never transmits passwords or hashes)
    let centralRes;
    try {
      centralRes = await axios.post(pairEndpoint, {
        pairing_code: pairing_code.trim()
      }, {
        httpsAgent: agent,
        timeout: 10000
      });
    } catch (err) {
      const errMsg = err.response?.data?.error || err.message;
      return res.status(400).json({ error: `Central Server pairing failed: ${errMsg}` });
    }

    const { aggregator_name, api_key } = centralRes.data || {};
    if (!api_key || !aggregator_name) {
      return res.status(400).json({ error: 'Invalid pairing response from Central Server' });
    }
    const display_name = aggregator_name;

    // 2. Initialize local database schema for this branch
    const { initDB } = require('../config/db');
    await initDB();

    // 3. Create/update local branch admin user with locally hashed password
    await db.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS aggregator_name VARCHAR(255) DEFAULT NULL;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name VARCHAR(255) DEFAULT '';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS force_password_change INTEGER DEFAULT 1;
      ALTER TABLE settings ADD COLUMN IF NOT EXISTS aggregator_name VARCHAR(255) DEFAULT '';
    `);

    const { hash: pwHash, salt: pwSalt } = await hashPassword(password);
    await db.query(`
      INSERT INTO users (username, password_hash, salt, role, aggregator_name, display_name, force_password_change, created_at)
      VALUES ($1, $2, $3, 'AGGREGATOR_ADMIN', $4, $5, 0, $6)
      ON CONFLICT (username) DO UPDATE SET
        password_hash = EXCLUDED.password_hash,
        salt = EXCLUDED.salt,
        role = 'AGGREGATOR_ADMIN',
        aggregator_name = EXCLUDED.aggregator_name,
        display_name = EXCLUDED.display_name,
        force_password_change = 0
    `, [
      trimmedUser,
      pwHash,
      pwSalt,
      aggregator_name,
      display_name,
      Math.floor(Date.now() / 1000)
    ]);

    const localUserRes = await db.query('SELECT * FROM users WHERE username = $1', [trimmedUser]);
    const localUser = localUserRes.rows[0];

    // 4. Update local instance_config and settings
    await db.query(`
      INSERT INTO instance_config (id, instance_mode, deployment_mode, instance_name, setup_complete)
      VALUES (1, 'aggregator', 'onprem', $1, TRUE)
      ON CONFLICT (id) DO UPDATE SET
        instance_mode = 'aggregator',
        instance_name = EXCLUDED.instance_name,
        setup_complete = TRUE
    `, [display_name || `${aggregator_name} Branch Aggregator`]);

    await db.query(`
      INSERT INTO settings (id, central_server_url, central_api_key, aggregator_name, updated_at)
      VALUES (1, $1, $2, $3, CURRENT_TIMESTAMP)
      ON CONFLICT (id) DO UPDATE SET
        central_server_url = EXCLUDED.central_server_url,
        central_api_key = EXCLUDED.central_api_key,
        aggregator_name = EXCLUDED.aggregator_name,
        updated_at = CURRENT_TIMESTAMP
    `, [normalizedCentralUrl, centralRes.data.api_key || '', aggregator_name]);

    const { setConfig, MODES } = require('../config/appMode');
    setConfig({
      mode: MODES.AGGREGATOR,
      instanceName: display_name || `${aggregator_name} Branch Aggregator`,
      setupComplete: true,
      source: 'database'
    });

    // 5. Create local session
    const token = await User.createSession(localUser.id, localUser.username, localUser.role);
    await User.updateLastLogin(localUser.id);

    // Set secure session cookie (8 hours default)
    res.cookie(getSessionCookieName(req), token, getSessionCookieOptions(req, {
      maxAge: 8 * 3600 * 1000
    }));

    return res.status(200).json({
      message: `Branch Node successfully connected to Central Server as '${aggregator_name}'`,
      aggregator_name: aggregator_name,
      user: {
        id: localUser.id,
        username: localUser.username,
        role: localUser.role,
        aggregator_name: aggregator_name,
        display_name: display_name,
        is_aggregator_admin: true,
        force_password_change: localUser.force_password_change === 1 || localUser.force_password_change === true,
        instance_mode: 'aggregator'
      }
    });
  } catch (error) {
    console.error('[Branch Setup Error]', error);
    return res.status(500).json({ error: 'Failed to initialize branch node' });
  }
}

/**
 * Get tenant's raw API key
 */
async function getApiKey(req, res) {
  try {
    const { isAggregator, isOnPrem } = require('../config/appMode');
    
    // For Aggregators or On-Premise deployments, the API key is stored locally in the settings table
    if (isAggregator() || isOnPrem()) {
      const settingsRes = await db.query('SELECT agent_api_key_plain FROM settings WHERE id = 1');
      if (settingsRes.rows.length === 0 || !settingsRes.rows[0].agent_api_key_plain) {
        return res.status(404).json({ error: 'API key not configured.' });
      }
      return res.json({ api_key: settingsRes.rows[0].agent_api_key_plain });
    }

    // For multi-tenant Cloud deployments, fetch from the tenants table
    if (!req.tenantId) {
      return res.status(400).json({ error: 'Tenant context missing' });
    }
    const tenantRes = await db.query(
      'SELECT api_key_encrypted FROM tenants WHERE tenant_id = $1',
      [req.tenantId]
    );
    if (tenantRes.rows.length === 0) {
      return res.status(404).json({ error: 'Tenant not found' });
    }
    const encryptedKey = tenantRes.rows[0].api_key_encrypted;
    if (!encryptedKey) {
      return res.status(404).json({ error: 'API key not available for viewing (legacy tenant).' });
    }
    const plainKey = decryptData(encryptedKey);
    if (!plainKey) {
      return res.status(500).json({ error: 'Failed to decrypt API key.' });
    }
    res.json({ api_key: plainKey });
  } catch (err) {
    console.error('[AUTH] getApiKey error:', err);
    res.status(500).json({ error: 'Server error' });
  }
}

async function keepAlive(req, res) {
  try {
    const token = req.session?.token || parseSessionCookie(req);
    if (!token) {
      return res.status(401).json({ error: 'No active session token' });
    }
    const now = Math.floor(Date.now() / 1000);
    await db.query('UPDATE sessions SET last_activity_at = $1 WHERE token = $2', [now, token]);
    return res.json({ success: true, last_activity_at: now });
  } catch (err) {
    console.error('[AUTH] keepAlive error:', err.message);
    return res.status(500).json({ error: 'Failed to refresh session activity' });
  }
}

module.exports = {
  login,
  setupBranchNode,
  changePassword,
  mfaVerify,
  logout,
  me,
  getApiKey,
  keepAlive,
  validatePasswordStrength
};
