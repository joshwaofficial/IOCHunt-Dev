// ════════════════════════════════════════════════════════════════
// IOC Hunt — Instance Configuration & Setup Controller
// ════════════════════════════════════════════════════════════════

const db = require('../config/db');
const { initDB } = require('../config/db');
const { getConfig, setConfig, MODES, normalizeMode } = require('../config/appMode');
const cryptoHelper = require('../utils/cryptoHelper');
const User = require('../models/User');
const axios = require('axios');
const https = require('https');
const { getSessionCookieOptions, getSessionCookieName } = require('../utils/cookieHelper');

/**
 * Returns current instance setup status and metadata dynamically from DB
 */
async function getInstanceInfo(req, res) {
  try {
    let setupComplete = false;
    let mode = MODES.UNCONFIGURED;
    let instanceName = 'IOC Hunt Platform';
    let deploymentMode = 'onprem';

    try {
      const configRes = await db.query('SELECT * FROM instance_config WHERE id = 1');
      const userRes = await db.query('SELECT COUNT(*) as count FROM users');
      const userCount = parseInt(userRes.rows[0]?.count || '0', 10);

      if (configRes.rows.length > 0) {
        const row = configRes.rows[0];
        instanceName = row.instance_name || instanceName;
        deploymentMode = row.deployment_mode || deploymentMode;
        
        // Setup is only complete if marked in DB AND there is at least one active user
        if ((row.setup_complete === true || row.setup_complete === 1) && userCount > 0) {
          setupComplete = true;
          mode = row.instance_mode || MODES.CENTRAL;
        }
      }
    } catch (dbErr) {
      console.warn('[Instance] DB query for setup status notice:', dbErr.message);
    }

    return res.json({
      mode: mode,
      deployment_mode: deploymentMode,
      instance_name: instanceName,
      setup_complete: setupComplete,
      available_modes: [
        {
          id: MODES.CENTRAL,
          name: 'Central Management Server',
          description: 'Unified command center to monitor all branch aggregators, direct agents, and system policies.'
        },
        {
          id: MODES.AGGREGATOR,
          name: 'Branch Aggregator',
          description: 'Branch edge aggregator collecting local agent events and syncing with Central Server.'
        }
      ]
    });
  } catch (error) {
    console.error('[Instance] Info error:', error);
    return res.status(500).json({ error: 'Failed to retrieve instance info' });
  }
}

/**
 * First-time setup wizard completion endpoint
 */
async function completeSetup(req, res) {
  try {
    // Lock setup once instance is configured or an admin user already exists
    if (getConfig().setupComplete === true) {
      return res.status(403).json({ error: 'Instance setup is already complete and locked.' });
    }

    try {
      const cfgRes = await db.query('SELECT setup_complete FROM instance_config WHERE id = 1');
      if (cfgRes.rows.length > 0 && (cfgRes.rows[0].setup_complete === true || cfgRes.rows[0].setup_complete === 1)) {
        return res.status(403).json({ error: 'Instance setup is already complete and locked.' });
      }
    } catch (_) {
      // Table may not exist yet on a fresh installation
    }

    try {
      const adminRes = await db.query("SELECT 1 FROM users WHERE role = 'ADMIN' LIMIT 1");
      if (adminRes.rows.length > 0) {
        return res.status(403).json({ error: 'An administrator account already exists. Setup is locked.' });
      }
    } catch (_) {
      // Table may not exist yet on a fresh installation
    }

    const {
      mode,
      instance_name,
      admin_username,
      admin_password,
      admin_email,
      central_server_url
    } = req.body || {};

    const { validatePasswordComplexity, isValidSafeUrl, isIdentifier } = require('../utils/inputValidator');

    const normalized = normalizeMode(mode);
    if (!normalized) {
      return res.status(400).json({ error: 'Valid mode (central_server or aggregator) is required.' });
    }

    // ── 1. SETUP CENTRAL SERVER ─────────────────────────────────
    if (normalized === MODES.CENTRAL) {
      if (!admin_username || !admin_password || typeof admin_username !== 'string' || typeof admin_password !== 'string') {
        return res.status(400).json({ error: 'Admin username and password are required for Central Server setup' });
      }

      const trimmedUser = admin_username.trim().toLowerCase();
      if (!isIdentifier(trimmedUser, 3, 32)) {
        return res.status(400).json({ error: 'Admin username must be 3-32 characters long and contain only letters, numbers, hyphens, and underscores' });
      }

      const pwdError = validatePasswordComplexity(admin_password);
      if (pwdError) {
        return res.status(400).json({ error: pwdError });
      }

      const safeInstanceName = (typeof instance_name === 'string' ? instance_name.trim() : '') || 'IOC Hunt Central Command Hub';
      const { hash, salt } = await cryptoHelper.hashPassword(admin_password);
      const createdAt = Math.floor(Date.now() / 1000);
      const username = trimmedUser;

      // Ensure tables exist
      await initDB();

      // Ensure user columns exist
      await db.query(`
        ALTER TABLE users ADD COLUMN IF NOT EXISTS aggregator_name VARCHAR(255) DEFAULT NULL;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name VARCHAR(255) DEFAULT '';
        ALTER TABLE users ADD COLUMN IF NOT EXISTS force_password_change INTEGER DEFAULT 0;
      `);

      // Insert Primary Administrator (never overwrite an existing user)
      const userInsertRes = await db.query(`
        INSERT INTO users (username, password_hash, salt, role, email, force_password_change, created_at)
        VALUES ($1, $2, $3, 'ADMIN', $4, 0, $5)
        ON CONFLICT (username) DO NOTHING
        RETURNING id, username, role
      `, [username, hash, salt, typeof admin_email === 'string' ? admin_email.trim() : '', createdAt]);

      if (userInsertRes.rows.length === 0) {
        return res.status(409).json({ error: 'Administrator account already exists. Setup is locked.' });
      }

      const adminUser = userInsertRes.rows[0];

      // Update instance_config
      await db.query(`
        INSERT INTO instance_config (id, instance_mode, deployment_mode, instance_name, setup_complete)
        VALUES (1, 'central_server', 'onprem', $1, TRUE)
        ON CONFLICT (id) DO UPDATE SET
          instance_mode = 'central_server',
          instance_name = EXCLUDED.instance_name,
          setup_complete = TRUE
      `, [safeInstanceName]);

      // Rotate session: invalidate prior sessions and create fresh session
      await User.deleteSessionsByUserId(adminUser.id);
      const token = await User.createSession(adminUser.id, adminUser.username, adminUser.role);
      await User.updateLastLogin(adminUser.id);

      setConfig({
        mode: MODES.CENTRAL,
        instanceName: safeInstanceName,
        setupComplete: true,
        source: 'database'
      });

      // Set secure session cookie (8 hours default)
      res.cookie(getSessionCookieName(req), token, getSessionCookieOptions(req, {
        maxAge: 8 * 3600 * 1000
      }));

      return res.status(200).json({
        success: true,
        message: 'Central Server initialized successfully!',
        token: token,
        mode: MODES.CENTRAL,
        instance_name: safeInstanceName,
        user: {
          id: adminUser.id,
          username: adminUser.username,
          role: adminUser.role,
          instance_mode: 'central_server',
          force_password_change: false
        }
      });
    }

    // ── 2. SETUP BRANCH AGGREGATOR ──────────────────────────────
    if (normalized === MODES.AGGREGATOR) {
      const { pairing_code } = req.body || {};
      if (!central_server_url || !pairing_code || !admin_username || !admin_password ||
          typeof central_server_url !== 'string' || typeof pairing_code !== 'string' ||
          typeof admin_username !== 'string' || typeof admin_password !== 'string') {
        return res.status(400).json({ error: 'Central Server URL, pairing_code, admin_username, and admin_password are required' });
      }

      if (!isValidSafeUrl(central_server_url)) {
        return res.status(400).json({ error: 'Invalid or restricted Central Server URL' });
      }

      const trimmedUser = admin_username.trim().toLowerCase();
      if (!isIdentifier(trimmedUser, 3, 32)) {
        return res.status(400).json({ error: 'Admin username must be 3-32 characters long and contain only letters, numbers, hyphens, and underscores' });
      }

      const pwdError = validatePasswordComplexity(admin_password);
      if (pwdError) {
        return res.status(400).json({ error: pwdError });
      }

      const httpsAgent = new https.Agent({ rejectUnauthorized: false });
      const normalizedCentralUrl = central_server_url.replace(/\/+$/, '');
      const pairEndpoint = `${normalizedCentralUrl}/api/aggregators/pair`;

      // 1. Exchange one-time pairing code with Central Server (never transmits passwords or hashes)
      let centralRes;
      try {
        centralRes = await axios.post(pairEndpoint, {
          pairing_code: pairing_code.trim()
        }, {
          httpsAgent,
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
      const display_name = (typeof instance_name === 'string' && instance_name.trim()) ? instance_name.trim() : aggregator_name;
      const safeInstanceName = display_name || `${aggregator_name} Branch Aggregator`;

      // 2. Initialize local database schema for this branch
      await initDB();

      // 3. Create local branch admin account with locally hashed password
      await db.query(`
        ALTER TABLE users ADD COLUMN IF NOT EXISTS aggregator_name VARCHAR(255) DEFAULT NULL;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name VARCHAR(255) DEFAULT '';
        ALTER TABLE users ADD COLUMN IF NOT EXISTS force_password_change INTEGER DEFAULT 0;
      `);

      const { hash, salt } = await cryptoHelper.hashPassword(admin_password);
      const createdAt = Math.floor(Date.now() / 1000);
      const userRes = await db.query(`
        INSERT INTO users (username, password_hash, salt, role, email, aggregator_name, display_name, force_password_change, created_at)
        VALUES ($1, $2, $3, 'AGGREGATOR_ADMIN', $4, $5, $6, 0, $7)
        ON CONFLICT (username) DO UPDATE SET
          password_hash = EXCLUDED.password_hash,
          salt = EXCLUDED.salt,
          role = 'AGGREGATOR_ADMIN',
          aggregator_name = EXCLUDED.aggregator_name,
          display_name = EXCLUDED.display_name,
          force_password_change = 0
        RETURNING id, username, role
      `, [
        trimmedUser,
        hash,
        salt,
        typeof admin_email === 'string' ? admin_email.trim() : '',
        aggregator_name,
        display_name,
        createdAt
      ]);

      const localUser = userRes.rows[0];

      // 4. Update instance_config & settings
      await db.query(`
        INSERT INTO instance_config (id, instance_mode, deployment_mode, instance_name, setup_complete)
        VALUES (1, 'aggregator', 'onprem', $1, TRUE)
        ON CONFLICT (id) DO UPDATE SET
          instance_mode = 'aggregator',
          instance_name = EXCLUDED.instance_name,
          setup_complete = TRUE
      `, [safeInstanceName]);

      await db.query(`
        INSERT INTO settings (id, central_server_url, central_api_key, aggregator_name, updated_at)
        VALUES (1, $1, $2, $3, CURRENT_TIMESTAMP)
        ON CONFLICT (id) DO UPDATE SET
          central_server_url = EXCLUDED.central_server_url,
          central_api_key = EXCLUDED.central_api_key,
          aggregator_name = EXCLUDED.aggregator_name,
          updated_at = CURRENT_TIMESTAMP
      `, [normalizedCentralUrl, api_key || '', aggregator_name]);

      // 5. Rotate session: invalidate prior sessions and create fresh local session
      await User.deleteSessionsByUserId(localUser.id);
      const token = await User.createSession(localUser.id, localUser.username, localUser.role);
      await User.updateLastLogin(localUser.id);

      setConfig({
        mode: MODES.AGGREGATOR,
        instanceName: safeInstanceName,
        setupComplete: true,
        source: 'database'
      });

      // Set secure session cookie (8 hours default)
      res.cookie(getSessionCookieName(req), token, getSessionCookieOptions(req, {
        maxAge: 8 * 3600 * 1000
      }));

      return res.status(200).json({
        success: true,
        message: `Branch Aggregator initialized and linked to Central Server as '${aggregator_name}'`,
        token: token,
        mode: MODES.AGGREGATOR,
        instance_name: safeInstanceName,
        user: {
          id: localUser.id,
          username: localUser.username,
          role: localUser.role,
          aggregator_name: aggregator_name,
          display_name: display_name,
          is_aggregator_admin: true,
          force_password_change: false,
          instance_mode: 'aggregator'
        }
      });
    }

  } catch (error) {
    console.error('[Instance] Setup error:', error);
    return res.status(500).json({ error: 'Failed to complete setup' });
  }
}

module.exports = {
  getInstanceInfo,
  completeSetup
};
