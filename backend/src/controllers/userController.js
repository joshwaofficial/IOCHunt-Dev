// ════════════════════════════════════════════════════════════════
// IOC Hunt — User Management Controller
// ════════════════════════════════════════════════════════════════

const User = require('../models/User');
const { hashPassword, verifyPassword, encryptText, decryptText } = require('../utils/cryptoHelper');
const { getClearCookieOptions, getClearCookieNames } = require('../utils/cookieHelper');
const totpHelper = require('../utils/totpHelper');
const QRCodeLib = require('qrcode');
const db = require('../config/db');
const { getValidRoles } = require('../config/roles');
const appMode = require('../config/appMode');

function isEffectiveAdmin(role) {
  const upper = String(role || '').toUpperCase();
  if (appMode.isAggregator()) {
    return upper === 'ADMIN' || upper === 'AGGREGATOR_ADMIN';
  }
  return upper === 'ADMIN';
}
const {
  isString,
  isPositiveInteger,
  isEmail,
  isIdentifier,
  validatePasswordComplexity,
  TOTP_REGEX
} = require('../utils/inputValidator');
const { purgeIdleSessions } = require('../services/sessionReaper');
const sseBroadcaster = require('../services/sseBroadcaster');
const { logSecurityEvent, EVENTS, SEVERITY } = require('../utils/securityLogger');

async function getUsers(req, res) {
  try {
    if (!req.session || !req.session.user_id) return res.status(401).json({ error: 'Unauthenticated' });

    // Clean up any idle or expired sessions first
    await purgeIdleSessions(req.queryControlPlane, req.queryTenant);

    let users;
    if (req.session.role === 'ADMIN' || req.session.role === 'AGGREGATOR_ADMIN') {
      users = await User.getAllUsers(req.queryTenant);
    } else {
      const u = await User.findById(req.session.user_id, req.queryTenant);
      users = u ? [u] : [];
    }
    const safeUsers = users.map(u => ({
      id: u.id,
      username: u.username,
      email: u.email,
      role: u.role,
      force_password_change: u.force_password_change === 1 || u.force_password_change === true,
      created_at: u.created_at,
      last_login: u.last_login,
      last_idle_signout: u.last_idle_signout ? Number(u.last_idle_signout) : null,
      mfa_enabled: u.mfa_enabled,
      session_policy: u.session_policy || 'inherit',
      custom_session_hours: u.custom_session_hours !== null && u.custom_session_hours !== undefined ? Number(u.custom_session_hours) : null,
      custom_idle_mins: u.custom_idle_mins !== null && u.custom_idle_mins !== undefined ? Number(u.custom_idle_mins) : null
    }));
    return res.status(200).json({ users: safeUsers });
  } catch (error) {
    console.error('[Users] Failed to get users:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function getAssignableUsers(req, res) {
  try {
    if (!req.session || !req.session.user_id) return res.status(401).json({ error: 'Unauthenticated' });
    const users = await User.getAllUsers(req.queryTenant);
    
    const role = req.session.role;
    const allowedAssignees = users.filter(u => {
      if (['ADMIN', 'AGGREGATOR_ADMIN', 'L3_ANALYST', 'L2_ANALYST', 'L1_ANALYST'].includes(role)) {
        return ['L1_ANALYST', 'L2_ANALYST', 'L3_ANALYST', 'ADMIN'].includes(u.role);
      }
      return false;
    });

    const safeUsers = allowedAssignees.map(u => ({
      id: u.id,
      username: u.username,
      role: u.role
    }));
    return res.status(200).json({ users: safeUsers });
  } catch (error) {
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function createUser(req, res) {
  try {
    const { username, email, password, role, force_password_change = true, session_policy = 'inherit', custom_session_hours, custom_idle_mins } = req.body || {};
    if (!username || !password || !role || typeof username !== 'string' || typeof password !== 'string' || typeof role !== 'string') {
      return res.status(400).json({ error: 'Username, password, and role are required and must be strings' });
    }

    const trimmedUser = username.trim().toLowerCase();
    if (!isIdentifier(trimmedUser, 3, 32)) {
      return res.status(400).json({ error: 'Username must be 3-32 characters long and contain only letters, numbers, hyphens, and underscores' });
    }

    if (email && (typeof email !== 'string' || !isEmail(email))) {
      return res.status(400).json({ error: 'Invalid email address format' });
    }

    const pwdError = validatePasswordComplexity(password);
    if (pwdError) {
      return res.status(400).json({ error: pwdError });
    }
    
    const validRoles = getValidRoles();
    const upperRole = role.toUpperCase();
    if (!validRoles.includes(upperRole)) {
      return res.status(400).json({ error: `Invalid role. Allowed roles: ${validRoles.join(', ')}` });
    }

    const existing = await User.findByUsername(username, req.queryTenant);
    if (existing) return res.status(400).json({ error: 'Username already exists' });

    const { hash: passwordHash, salt } = await hashPassword(password);
    await User.createUser({
      username,
      email: email || '',
      passwordHash,
      salt,
      role: upperRole,
      forcePasswordChange: force_password_change !== false,
      sessionPolicy: session_policy || 'inherit',
      customSessionHours: custom_session_hours ? Math.min(168, Math.max(1, Number(custom_session_hours))) : null,
      customIdleMins: custom_idle_mins !== undefined && custom_idle_mins !== null && custom_idle_mins !== '' ? Math.max(0, Number(custom_idle_mins)) : null
    }, req.queryTenant);
    
    return res.status(201).json({ success: true, message: 'User created successfully' });
  } catch (error) {
    console.error('[Users] Failed to create user:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function updateUser(req, res) {
  try {
    const id = req.params.id;
    if (!isPositiveInteger(id)) {
      return res.status(400).json({ error: 'Invalid user ID parameter' });
    }

    const { username, email, role, password, current_password, force_password_change, session_policy, custom_session_hours, custom_idle_mins } = req.body || {};
    const existing = await User.findById(id, req.queryTenant);
    if (!existing) return res.status(404).json({ error: 'User not found' });
    
    const isAdmin = isEffectiveAdmin(req.session.role);
    const isOwnAccount = parseInt(id, 10) === req.session.user_id;

    if (!isAdmin && !isOwnAccount) return res.status(403).json({ error: 'Forbidden' });
    if (role && role !== existing.role && !isAdmin) return res.status(403).json({ error: 'Forbidden' });
    const isPolicyModified = (
      (session_policy !== undefined && session_policy !== existing.session_policy) ||
      (custom_session_hours !== undefined && (custom_session_hours ? Number(custom_session_hours) : null) !== (existing.custom_session_hours ? Number(existing.custom_session_hours) : null)) ||
      (custom_idle_mins !== undefined && (custom_idle_mins !== '' && custom_idle_mins !== null ? Number(custom_idle_mins) : null) !== (existing.custom_idle_mins !== null ? Number(existing.custom_idle_mins) : null))
    );
    if (isPolicyModified && !isAdmin) {
      return res.status(403).json({ error: 'Forbidden: Only administrators can modify session policies.' });
    }

    if (username !== undefined && (!username || !username.trim())) {
      return res.status(400).json({ error: 'Username cannot be empty' });
    }

    const trimmedEmail = typeof email === 'string' ? email.trim() : undefined;
    if (trimmedEmail && !isEmail(trimmedEmail)) {
      return res.status(400).json({ error: 'Invalid email address format' });
    }

    // Restrict username modification
    if (username && username.trim().toLowerCase() !== existing.username.toLowerCase()) {
      if (existing.role === 'ADMIN') {
        return res.status(403).json({
          error: 'Central server administrator username cannot be changed. The admin username can only be set by the Super Admin.'
        });
      }
      const existingUser = await User.findByUsername(username.trim().toLowerCase(), req.queryTenant);
      if (existingUser && parseInt(existingUser.id) !== parseInt(id)) {
        return res.status(400).json({ error: 'Username is already taken' });
      }
    }

    let passwordHash = undefined, salt = undefined;
    let enforcedForcePasswordChange = force_password_change;

    if (password) {
      if (typeof password !== 'string') {
        return res.status(400).json({ error: 'Password must be a string' });
      }
      if (isOwnAccount) {
        if (!current_password || typeof current_password !== 'string') {
          return res.status(400).json({
            error: 'Current password is required to change your own password.'
          });
        }
        const isCurrentValid = await verifyPassword(current_password.trim(), existing.password_hash, existing.salt);
        if (!isCurrentValid) {
          return res.status(400).json({ error: 'Current password is incorrect' });
        }
        if (current_password.trim() === password.trim()) {
          return res.status(400).json({ error: 'New password cannot be identical to the current password' });
        }
        enforcedForcePasswordChange = 0;
      } else {
        if (!isAdmin) {
          return res.status(403).json({ error: 'Forbidden: Only administrators can reset user passwords.' });
        }
        // Admin reset always forces the employee to set their own password on next login
        enforcedForcePasswordChange = 1;
      }
      const pwdError = validatePasswordComplexity(password);
      if (pwdError) {
        return res.status(400).json({ error: pwdError });
      }
      const hashed = await hashPassword(password);
      passwordHash = hashed.hash;
      salt = hashed.salt;
    }

    const upperRole = (isAdmin && role) ? role.toUpperCase() : existing.role;
    const targetUsername = existing.role === 'ADMIN' ? existing.username : (username ? username.trim().toLowerCase() : existing.username);

    await User.updateUser(id, {
      username: targetUsername,
      email: trimmedEmail !== undefined ? trimmedEmail : existing.email,
      role: upperRole,
      passwordHash,
      salt,
      forcePasswordChange: enforcedForcePasswordChange,
      sessionPolicy: (isAdmin && session_policy !== undefined) ? session_policy : existing.session_policy,
      customSessionHours: (isAdmin && custom_session_hours !== undefined) ? (custom_session_hours ? Math.min(168, Math.max(1, Number(custom_session_hours))) : null) : existing.custom_session_hours,
      customIdleMins: (isAdmin && custom_idle_mins !== undefined) ? (custom_idle_mins !== null && custom_idle_mins !== '' ? Math.max(0, Number(custom_idle_mins)) : null) : existing.custom_idle_mins
    }, req.queryTenant);

    const isRoleChanged = role && upperRole !== existing.role;
    if (isRoleChanged) {
      // Invalidate all active sessions for this user so they must re-authenticate with new privileges
      await req.queryControlPlane('DELETE FROM sessions WHERE user_id = $1 AND tenant_id = $2', [id, req.tenantId]);
      try {
        sseBroadcaster.broadcast('session_revoked', {
          user_id: parseInt(id, 10),
          tenant_id: req.tenantId,
          reason: 'privilege_change'
        });
      } catch (_) {}

      logSecurityEvent({
        event: 'AUTH_PRIVILEGE_CHANGED',
        severity: SEVERITY.WARN,
        ip: (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.ip || '').split(',')[0].trim() || 'unknown',
        user: targetUsername,
        tenant: req.tenantId || 'default',
        detail: {
          previousRole: existing.role,
          newRole: upperRole,
          modifiedBy: req.session.username,
          message: 'Active sessions revoked due to privilege/role change'
        }
      });
    }

    if (targetUsername !== existing.username) {
      await req.queryControlPlane('UPDATE sessions SET username = $1 WHERE user_id = $2 AND tenant_id = $3', [targetUsername, id, req.tenantId]);
      if (isOwnAccount && req.session) {
        req.session.username = targetUsername;
      }
    }

    if (password) {
      await req.queryControlPlane('DELETE FROM sessions WHERE user_id = $1 AND tenant_id = $2', [id, req.tenantId]);
      try {
        sseBroadcaster.broadcast('session_revoked', {
          user_id: parseInt(id, 10),
          tenant_id: req.tenantId,
          reason: isOwnAccount ? 'password_changed' : 'password_reset'
        });
      } catch (_) {}
      if (isOwnAccount) {
        for (const cookieName of getClearCookieNames(req)) {
          res.clearCookie(cookieName, getClearCookieOptions(req));
        }
      }
    } else if (custom_idle_mins !== undefined || session_policy !== undefined) {
      let effectiveIdle = 0;
      if (session_policy === 'custom' || (!session_policy && existing.session_policy === 'custom')) {
        effectiveIdle = custom_idle_mins !== undefined && custom_idle_mins !== null && custom_idle_mins !== '' ? Math.max(0, Number(custom_idle_mins)) : (Number(existing.custom_idle_mins) || 0);
      } else if (session_policy === 'strict_30m') {
        effectiveIdle = 30;
      } else if (session_policy === 'soc_shift_8h' || session_policy === 'wallboard_24h') {
        effectiveIdle = 0;
      }
      await req.queryControlPlane('UPDATE sessions SET idle_timeout_mins = $1 WHERE user_id = $2 AND tenant_id = $3', [effectiveIdle, id, req.tenantId]);
    }

    return res.status(200).json({ success: true, message: 'User updated successfully' });
  } catch (error) {
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function deleteUser(req, res) {
  try {
    const id = req.params.id;
    if (!isPositiveInteger(id)) {
      return res.status(400).json({ error: 'Invalid user ID parameter' });
    }
    const existing = await User.findById(id, req.queryTenant);
    if (!existing) return res.status(404).json({ error: 'User not found' });

    if (existing.role === 'ADMIN' || (appMode.isAggregator() && existing.role === 'AGGREGATOR_ADMIN')) {
      const allUsers = await User.getAllUsers(req.queryTenant);
      const adminCount = allUsers.filter(u =>
        u.role === 'ADMIN' || (appMode.isAggregator() && u.role === 'AGGREGATOR_ADMIN')
      ).length;
      if (adminCount <= 1) {
        return res.status(400).json({ error: 'Cannot delete the only remaining admin account' });
      }
    }
    await User.deleteUser(id, req.queryTenant);
    await req.queryControlPlane('DELETE FROM sessions WHERE user_id = $1 AND tenant_id = $2', [id, req.tenantId]);
    try {
      sseBroadcaster.broadcast('session_revoked', {
        user_id: parseInt(id, 10),
        tenant_id: req.tenantId,
        reason: 'user_deleted'
      });
    } catch (_) {}
    return res.status(200).json({ success: true, message: 'User deleted successfully' });
  } catch (error) {
    return res.status(500).json({ error: 'Internal server error' });
  }
}

const pendingMfaSecrets = new Map();

async function storePendingMfaSecret(tenantId, userId, secret) {
  const encrypted = encryptText(secret);
  const key = `mfa_enroll:${tenantId}:${userId}`;
  try {
    const { getRedisClient } = require('../config/redisClient');
    const redis = getRedisClient();
    if (redis) {
      await redis.set(key, encrypted, 'EX', 600);
      return;
    }
  } catch (_) {}
  pendingMfaSecrets.set(key, { encrypted, expiresAt: Date.now() + 600000 });
}

async function consumePendingMfaSecret(tenantId, userId) {
  const key = `mfa_enroll:${tenantId}:${userId}`;
  try {
    const { getRedisClient } = require('../config/redisClient');
    const redis = getRedisClient();
    if (redis) {
      const val = await redis.get(key);
      if (val) {
        await redis.del(key).catch(() => {});
        return decryptText(val);
      }
    }
  } catch (_) {}
  const rec = pendingMfaSecrets.get(key);
  pendingMfaSecrets.delete(key);
  if (!rec || Date.now() > rec.expiresAt) return null;
  return decryptText(rec.encrypted);
}

async function disableMfa(req, res) {
  try {
    const id = req.params.id;
    if (!isPositiveInteger(id)) {
      return res.status(400).json({ error: 'Invalid user ID parameter' });
    }
    const targetId = parseInt(id, 10);
    const isAdmin = isEffectiveAdmin(req.session.role);
    const isSelf = targetId === req.session.user_id;
    if (!isAdmin && !isSelf) return res.status(403).json({ error: 'Forbidden' });

    // Require re-authentication (password or TOTP) when a user disables their own MFA
    if (isSelf) {
      const { password, totp } = req.body || {};
      const user = await User.findById(req.session.user_id, req.queryTenant);
      if (!user) return res.status(404).json({ error: 'User not found' });

      let verified = false;
      if (password && typeof password === 'string') {
        verified = await verifyPassword(password, user.password_hash, user.salt, user.hash_iterations);
      } else if (totp && typeof totp === 'string' && TOTP_REGEX.test(totp.trim()) && user.mfa_secret) {
        const plainSecret = user.mfa_secret.startsWith('v1:') ? decryptText(user.mfa_secret) : user.mfa_secret;
        verified = totpHelper.verifyTOTP(plainSecret, totp.trim());
      }

      if (!verified) {
        return res.status(403).json({ error: 'Password or current TOTP code is required to disable MFA' });
      }
    }

    await User.disableMfa(id, req.queryTenant);
    return res.status(200).json({ success: true, message: 'MFA disabled' });
  } catch (error) {
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function generateMfa(req, res) {
  try {
    const user = await User.findById(req.session.user_id, req.queryTenant);
    const newSecret = totpHelper.generateMFASecret();
    const tenantId = req.tenantId || req.session?.tenant_id || 'default';
    await storePendingMfaSecret(tenantId, req.session.user_id, newSecret);
    const otpAuth = totpHelper.otpauthURL(user.username, newSecret);
    const qrDataUrl = await QRCodeLib.toDataURL(otpAuth);
    return res.status(200).json({ secret: newSecret, qrDataUrl });
  } catch (error) {
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function verifyMfa(req, res) {
  try {
    const { totp } = req.body || {};
    if (!totp || typeof totp !== 'string') {
      return res.status(400).json({ error: 'TOTP code is required and must be a string' });
    }
    if (!TOTP_REGEX.test(totp.trim())) {
      return res.status(400).json({ error: 'TOTP code must be a 6-digit number' });
    }
    const tenantId = req.tenantId || req.session?.tenant_id || 'default';
    const pendingSecret = await consumePendingMfaSecret(tenantId, req.session.user_id);
    if (!pendingSecret) {
      return res.status(400).json({ error: 'MFA enrollment session expired or not initiated. Please generate a new QR code.' });
    }
    if (!totpHelper.verifyTOTP(pendingSecret, totp.trim())) {
      // Re-store so user can retry on typo within window
      await storePendingMfaSecret(tenantId, req.session.user_id, pendingSecret);
      return res.status(400).json({ error: 'Invalid verification code' });
    }
    const encryptedSecret = encryptText(pendingSecret);
    await req.queryTenant('UPDATE users SET mfa_enabled=1, mfa_secret=$1 WHERE id=$2', [encryptedSecret, req.session.user_id]);
    return res.status(200).json({ success: true });
  } catch (error) {
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function getSessionSettings(req, res) {
  try {
    let settings = {
      session_policy: 'soc_shift_8h',
      session_lifetime_hours: 8,
      idle_timeout_mins: 0
    };

    if (req.tenantId && req.tenantId !== 'default' && req.tenantId !== 'aggregator') {
      try {
        const tRes = await req.queryControlPlane(
          'SELECT session_policy, session_lifetime_hours, idle_timeout_mins FROM tenants WHERE tenant_id = $1',
          [req.tenantId]
        );
        if (tRes && tRes.rows.length > 0 && tRes.rows[0].session_policy) {
          settings = tRes.rows[0];
        }
      } catch (_) {}
    } else {
      try {
        const q = req.queryTenant || req.queryControlPlane;
        const sRes = await q('SELECT session_policy, session_lifetime_hours, idle_timeout_mins FROM settings LIMIT 1');
        if (sRes && sRes.rows.length > 0 && sRes.rows[0].session_policy) {
          settings = sRes.rows[0];
        }
      } catch (_) {}
    }

    return res.status(200).json({ success: true, settings });
  } catch (error) {
    console.error('[Users] Failed to get session settings:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function updateSessionSettings(req, res) {
  try {
    const { session_policy = 'soc_shift_8h', session_lifetime_hours = 8, idle_timeout_mins = 0 } = req.body || {};

    const validPolicies = ['soc_shift_8h', 'wallboard_24h', 'strict_30m', 'custom'];
    if (!validPolicies.includes(session_policy)) {
      return res.status(400).json({ error: 'Invalid session policy' });
    }

    const hours = Math.min(168, Math.max(1, Number(session_lifetime_hours) || 8));
    const idle = Math.max(0, Number(idle_timeout_mins) || 0);

    if (req.tenantId && req.tenantId !== 'default' && req.tenantId !== 'aggregator') {
      await req.queryControlPlane(
        'UPDATE tenants SET session_policy = $1, session_lifetime_hours = $2, idle_timeout_mins = $3 WHERE tenant_id = $4',
        [session_policy, hours, idle, req.tenantId]
      );
    }

    try {
      const q = req.queryTenant || req.queryControlPlane;
      await q(
        'UPDATE settings SET session_policy = $1, session_lifetime_hours = $2, idle_timeout_mins = $3',
        [session_policy, hours, idle]
      );
    } catch (_) {}

    try {
      await req.queryControlPlane(
        'UPDATE sessions SET idle_timeout_mins = $1 WHERE (tenant_id = $2 OR tenant_id IS NULL OR tenant_id = \'\')',
        [idle, req.tenantId || 'default']
      );
    } catch (_) {}

    return res.status(200).json({
      success: true,
      message: 'Session policy updated successfully',
      settings: {
        session_policy,
        session_lifetime_hours: hours,
        idle_timeout_mins: idle
      }
    });
  } catch (error) {
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function getActiveSessions(req, res) {
  try {
    if (!req.session || !req.session.user_id) return res.status(401).json({ error: 'Unauthenticated' });
    
    // Only Admin or Aggregator Admin can monitor sessions
    const allowedRoles = ['ADMIN', 'AGGREGATOR_ADMIN'];
    if (!allowedRoles.includes(req.session.role)) {
      return res.status(403).json({ error: 'Forbidden: Insufficient permissions to view active sessions' });
    }

    // Purge any idle or expired sessions so live monitoring is 100% accurate
    await purgeIdleSessions(req.queryControlPlane, req.queryTenant);

    const now = Math.floor(Date.now() / 1000);
    const q = req.queryControlPlane || db.query.bind(db);

    const tenantId = req.tenantId || req.session?.tenant_id || 'default';
    let sql = `
      SELECT * FROM sessions 
      WHERE expires_at > $1 
        AND tenant_id = $2 
        AND LOWER(username) != 'superadmin'
      ORDER BY last_activity_at DESC
    `;
    let params = [now, tenantId];

    const sessionRes = await q(sql, params);
    const rawSessions = sessionRes.rows || [];

    // Retrieve user details from tenant db to enrich email and policy
    let userMap = {};
    try {
      const uRes = await (req.queryTenant || q)('SELECT id, username, email, role, session_policy FROM users');
      if (uRes && uRes.rows) {
        for (const u of uRes.rows) {
          userMap[u.username] = u;
        }
      }
    } catch (_) {}

    let onlineCount = 0;
    let idleCount = 0;

    const formattedSessions = rawSessions.map(s => {
      const lastAct = Number(s.last_activity_at || s.created_at || now);
      const idleSec = Math.max(0, now - lastAct);
      const isOnline = idleSec < 120; // Active within last 2 minutes
      const isIdle = !isOnline;
      if (isOnline) onlineCount++;
      else idleCount++;

      const expiresInSec = Math.max(0, Number(s.expires_at) - now);
      const uInfo = userMap[s.username] || {};

      return {
        token: s.token,
        token_preview: s.token.substring(0, 10) + '...',
        user_id: s.user_id,
        username: s.username,
        email: uInfo.email || '',
        role: s.role || uInfo.role || 'USER',
        display_name: s.display_name || s.username,
        tenant_id: s.tenant_id || 'default',
        ip_address: s.ip_address || '127.0.0.1',
        is_online: isOnline,
        is_idle: isIdle,
        idle_seconds: idleSec,
        idle_timeout_mins: Number(s.idle_timeout_mins || 0),
        created_at: Number(s.created_at || now),
        last_activity_at: lastAct,
        expires_at: Number(s.expires_at),
        expires_in_seconds: expiresInSec,
        session_policy: uInfo.session_policy || 'inherit',
        is_current: (req.session && req.session.token === s.token)
      };
    });

    return res.status(200).json({
      success: true,
      total_sessions: formattedSessions.length,
      online_count: onlineCount,
      idle_count: idleCount,
      sessions: formattedSessions
    });
  } catch (error) {
    console.error('[Users] Failed to get active sessions:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function terminateSession(req, res) {
  try {
    if (!req.session || !req.session.user_id) return res.status(401).json({ error: 'Unauthenticated' });

    const allowedRoles = ['ADMIN', 'AGGREGATOR_ADMIN'];
    if (!allowedRoles.includes(req.session.role)) {
      return res.status(403).json({ error: 'Forbidden: Only administrators can revoke sessions' });
    }

    const targetToken = req.params.token || req.body.token;
    if (!targetToken || typeof targetToken !== 'string') {
      return res.status(400).json({ error: 'Valid session token required' });
    }

    const q = req.queryControlPlane || db.query.bind(db);
    const tenantId = req.tenantId || req.session?.tenant_id || 'default';

    const sRes = await q('SELECT * FROM sessions WHERE token = $1 AND tenant_id = $2', [targetToken, tenantId]);
    if (sRes.rows.length === 0) {
      return res.status(404).json({ error: 'Session not found or already terminated' });
    }

    const targetSession = sRes.rows[0];

    // Delete session immediately
    await q('DELETE FROM sessions WHERE token = $1 AND tenant_id = $2', [targetToken, tenantId]);
    try {
      sseBroadcaster.broadcast('session_revoked', {
        user_id: targetSession.user_id,
        tenant_id: targetSession.tenant_id,
        reason: 'admin_terminated'
      });
    } catch (_) {}

    // Record in audit log
    try {
      await q(
        'INSERT INTO audit_log (tenant_id, user_id, username, action, resource, detail, ip_address, user_agent, result) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
        [
          targetSession.tenant_id || tenantId,
          targetSession.user_id,
          targetSession.username,
          'AUTH_SESSION_TERMINATED',
          'sessions',
          `Session revoked by administrator ${req.session.username}`,
          req.ip || '127.0.0.1',
          req.headers['user-agent'] || '',
          'SUCCESS'
        ]
      );
      if (req.queryTenant && req.tenantId && req.tenantId !== 'default' && req.tenantId !== 'aggregator') {
        await req.queryTenant(
          'INSERT INTO audit_log (tenant_id, user_id, username, action, resource, detail, ip_address, user_agent, result) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [
            targetSession.tenant_id || tenantId,
            targetSession.user_id,
            targetSession.username,
            'AUTH_SESSION_TERMINATED',
            'sessions',
            `Session revoked by administrator ${req.session.username}`,
            req.ip || '127.0.0.1',
            req.headers['user-agent'] || '',
            'SUCCESS'
          ]
        ).catch(() => {});
      }
    } catch (_) {}

    return res.status(200).json({
      success: true,
      message: `Session for "${targetSession.username}" was terminated successfully.`
    });
  } catch (error) {
    console.error('[Users] Failed to terminate session:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function terminateAllOtherSessions(req, res) {
  try {
    if (!req.session || !req.session.user_id) return res.status(401).json({ error: 'Unauthenticated' });

    const allowedRoles = ['ADMIN', 'AGGREGATOR_ADMIN'];
    if (!allowedRoles.includes(req.session.role)) {
      return res.status(403).json({ error: 'Forbidden: Only administrators can revoke sessions' });
    }

    const q = req.queryControlPlane || db.query.bind(db);
    const currentToken = req.session.token;
    const tenantId = req.tenantId || req.session?.tenant_id || 'default';

    const sql = 'DELETE FROM sessions WHERE token != $1 AND tenant_id = $2 AND LOWER(username) != \'superadmin\'';
    const params = [currentToken, tenantId];

    const delRes = await q(sql, params);
    const deletedCount = delRes.rowCount || 0;

    // Record in audit log
    try {
      await q(
        'INSERT INTO audit_log (tenant_id, user_id, username, action, resource, detail, ip_address, user_agent, result) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
        [
          tenantId,
          req.session.user_id,
          req.session.username,
          'AUTH_MASS_SESSION_TERMINATED',
          'sessions',
          `Administrator ${req.session.username} terminated ${deletedCount} other active session(s)`,
          req.ip || '127.0.0.1',
          req.headers['user-agent'] || '',
          'SUCCESS'
        ]
      );
      if (req.queryTenant && req.tenantId && req.tenantId !== 'default' && req.tenantId !== 'aggregator') {
        await req.queryTenant(
          'INSERT INTO audit_log (tenant_id, user_id, username, action, resource, detail, ip_address, user_agent, result) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [
            tenantId,
            req.session.user_id,
            req.session.username,
            'AUTH_MASS_SESSION_TERMINATED',
            'sessions',
            `Administrator ${req.session.username} terminated ${deletedCount} other active session(s)`,
            req.ip || '127.0.0.1',
            req.headers['user-agent'] || '',
            'SUCCESS'
          ]
        ).catch(() => {});
      }
    } catch (_) {}

    return res.status(200).json({
      success: true,
      count: deletedCount,
      message: `Successfully terminated ${deletedCount} active session(s). Your current session remains active.`
    });
  } catch (error) {
    console.error('[Users] Failed to terminate other sessions:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function getSessionAuditLogs(req, res) {
  try {
    if (!req.session || !req.session.user_id) return res.status(401).json({ error: 'Unauthenticated' });

    const allowedRoles = ['ADMIN', 'AGGREGATOR_ADMIN'];
    if (!allowedRoles.includes(req.session.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const q = req.queryControlPlane || db.query.bind(db);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const search = req.query.search ? String(req.query.search).trim().toLowerCase() : '';

    const tenantId = req.tenantId || req.session?.tenant_id || 'default';

    let logs = [];

    // 1. In multi-tenant SaaS mode, attempt reading directly from the tenant's isolated database first
    if (req.queryTenant && req.tenantId && req.tenantId !== 'default' && req.tenantId !== 'aggregator') {
      try {
        let tenantSql = `
          SELECT * FROM audit_log 
          WHERE LOWER(username) != 'superadmin'
            AND action NOT LIKE 'SUPERADMIN_%'
            AND action NOT IN ('UPDATE_SETTINGS', 'PROVISION_TENANT', 'DELETE_TENANT', 'REGENERATE_API_KEY', 'UPDATE_TENANT_STATUS', 'UPDATE_SUPER_ADMIN_PASSWORD')
            AND (resource IS NULL OR resource NOT IN ('super_admins', 'settings'))
        `;
        let tenantParams = [];
        if (search) {
          tenantParams.push(`%${search}%`);
          tenantSql += ` AND (LOWER(username) LIKE $1 OR LOWER(action) LIKE $1 OR LOWER(detail) LIKE $1 OR ip_address LIKE $1)`;
        }
        tenantSql += ` ORDER BY created_at DESC LIMIT ${limit}`;
        const tRes = await req.queryTenant(tenantSql, tenantParams);
        if (tRes && tRes.rows && tRes.rows.length > 0) {
          logs = tRes.rows;
        }
      } catch (_) {}
    }

    // 2. If no logs in isolated tenant DB (or onprem/default mode), retrieve from control plane with strict isolation
    if (logs.length === 0) {
      let sql = `
        SELECT * FROM audit_log 
        WHERE tenant_id = $1 
          AND LOWER(username) != 'superadmin'
          AND action NOT LIKE 'SUPERADMIN_%'
          AND action NOT IN ('UPDATE_SETTINGS', 'PROVISION_TENANT', 'DELETE_TENANT', 'REGENERATE_API_KEY', 'UPDATE_TENANT_STATUS', 'UPDATE_SUPER_ADMIN_PASSWORD')
          AND (resource IS NULL OR resource NOT IN ('super_admins', 'settings'))
      `;
      let params = [tenantId];

      // Exclude any username registered in super_admins table as extra protection
      try {
        sql += ` AND LOWER(username) NOT IN (SELECT LOWER(username) FROM super_admins)`;
      } catch (_) {}

      if (search) {
        params.push(`%${search}%`);
        sql += ` AND (LOWER(username) LIKE $${params.length} OR LOWER(action) LIKE $${params.length} OR LOWER(detail) LIKE $${params.length} OR ip_address LIKE $${params.length})`;
      }

      sql += ` ORDER BY created_at DESC LIMIT ${limit}`;

      try {
        const r = await q(sql, params);
        logs = r.rows || [];
      } catch (_) {
        logs = [];
      }
    }

    // Also include real-time Idle events for active sessions that are currently away from keyboard
    const now = Math.floor(Date.now() / 1000);
    try {
      const sessionSql = `
        SELECT * FROM sessions 
        WHERE expires_at > $1 
          AND tenant_id = $2 
          AND LOWER(username) != 'superadmin'
      `;
      const sessionParams = [now, tenantId];
      const activeRes = await q(sessionSql, sessionParams);
      const activeSessions = activeRes.rows || [];

      activeSessions.forEach(s => {
        const lastAct = Number(s.last_activity_at || s.created_at || now);
        const idleSec = now - lastAct;
        if (idleSec >= 120) {
          const hrs = Math.floor(idleSec / 3600);
          const mins = Math.floor((idleSec % 3600) / 60);
          const dur = hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
          const idleRecord = {
            id: `idle-${s.token.substring(0, 8)}`,
            tenant_id: s.tenant_id,
            username: s.username,
            action: 'SESSION_IDLE_DETECTED',
            resource: 'sessions',
            detail: `User away from keyboard: idle for ${dur} (last active: ${new Date(lastAct * 1000).toISOString().replace('T', ' ').substring(0, 16)})`,
            ip_address: s.ip_address || '—',
            result: 'IDLE',
            created_at: lastAct
          };

          if (!search ||
              idleRecord.username.toLowerCase().includes(search) ||
              idleRecord.action.toLowerCase().includes(search) ||
              idleRecord.detail.toLowerCase().includes(search) ||
              idleRecord.ip_address.toLowerCase().includes(search)) {
            logs.push(idleRecord);
          }
        }
      });
    } catch (_) {}

    // Post-filter to strictly ensure no superadmin or global control plane items remain
    logs = logs.filter(l => {
      const u = (l.username || '').toLowerCase();
      if (u === 'superadmin') return false;
      if (l.action && l.action.startsWith('SUPERADMIN_')) return false;
      if (l.action === 'UPDATE_SETTINGS') return false;
      if (l.resource === 'super_admins' || l.resource === 'settings') return false;
      return true;
    });

    // Sort combined logs by timestamp descending
    logs.sort((a, b) => {
      const timeA = typeof a.created_at === 'number' ? a.created_at : Math.floor(new Date(a.created_at).getTime() / 1000);
      const timeB = typeof b.created_at === 'number' ? b.created_at : Math.floor(new Date(b.created_at).getTime() / 1000);
      return timeB - timeA;
    });

    if (logs.length > limit) {
      logs = logs.slice(0, limit);
    }

    return res.status(200).json({
      success: true,
      count: logs.length,
      logs
    });
  } catch (error) {
    console.error('[Users] Failed to get session audit logs:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

module.exports = {
  getUsers,
  getAssignableUsers,
  createUser,
  updateUser,
  deleteUser,
  disableMfa,
  generateMfa,
  verifyMfa,
  getSessionSettings,
  updateSessionSettings,
  getActiveSessions,
  terminateSession,
  terminateAllOtherSessions,
  getSessionAuditLogs
};


