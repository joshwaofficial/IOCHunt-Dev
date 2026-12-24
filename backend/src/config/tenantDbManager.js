// ════════════════════════════════════════════════════════════════
// IOC Hunt — Tenant Database Pool Manager (SaaS Architecture)
// ════════════════════════════════════════════════════════════════
// Manages dedicated PostgreSQL connection pools per tenant.
// Each tenant has its own logical database with unique credentials.
// Pools are cached with LRU eviction and idle timeout.
// The backend NEVER connects as the PostgreSQL superuser for data queries.
// ════════════════════════════════════════════════════════════════

const { Pool } = require('pg');
const crypto = require('crypto');

// ── Configuration ───────────────────────────────────────────────
const MAX_CACHED_POOLS = parseInt(process.env.TENANT_MAX_CACHED_POOLS || '20', 10);
const POOL_IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const POOL_MAX_CONNECTIONS = parseInt(process.env.TENANT_POOL_MAX || '15', 10); // per tenant (20 * 15 + 30 control = 330 < 400 max_connections)
const CONNECTION_TIMEOUT_MS = 5000;

// ── Pool Cache ──────────────────────────────────────────────────
// Map<tenantId, { pool: Pool, lastAccessed: number }>
const tenantPools = new Map();

// Track initialized tenant databases to ensure indexes once per process lifetime
const initializedTenantIndexes = new Set();

// Reference to the control plane pool (set during init)
let controlPlanePool = null;

/**
 * Initialize the tenant DB manager with a reference to the control plane pool.
 * @param {Pool} cpPool - The control plane database connection pool
 */
function init(cpPool) {
  controlPlanePool = cpPool;

  // Start the idle pool reaper
  setInterval(() => {
    const now = Date.now();
    for (const [tenantId, entry] of tenantPools) {
      if (now - entry.lastAccessed > POOL_IDLE_TIMEOUT_MS) {
        console.log(`[TenantDB] Evicting idle pool for tenant: ${tenantId}`);
        entry.pool.end().catch(err => {
          console.error(`[TenantDB] Error closing pool for ${tenantId}:`, err.message);
        });
        tenantPools.delete(tenantId);
      }
    }
  }, 60000); // Check every minute
}

/**
 * Decrypt an encrypted tenant DB password (supports AES-256-GCM v1: and legacy AES-256-CBC).
 * Fails closed if ENCRYPTION_KEY is missing or ciphertext is invalid.
 */
function decryptPassword(encryptedText) {
  if (!encryptedText) return encryptedText;
  const { decryptText } = require('../utils/cryptoHelper');
  return decryptText(encryptedText);
}

/**
 * Encrypt a plain text password using authenticated AES-256-GCM.
 * Fails closed if ENCRYPTION_KEY is missing or invalid.
 */
function encryptPassword(plainText) {
  if (!plainText) return plainText;
  const { encryptText } = require('../utils/cryptoHelper');
  return encryptText(plainText);
}

/**
 * Looks up tenant DB credentials from the control plane database
 * and returns or creates a cached connection pool for that tenant.
 * @param {string} tenantId
 * @returns {Promise<Pool>}
 */
async function getTenantPool(tenantId) {
  if (!controlPlanePool) {
    throw new Error('[TenantDB] Manager not initialized. Call init(controlPlanePool) first.');
  }

  // Return cached pool if available
  if (tenantPools.has(tenantId)) {
    const entry = tenantPools.get(tenantId);
    entry.lastAccessed = Date.now();
    return entry.pool;
  }

  // Look up tenant credentials from the control plane
  let res = await controlPlanePool.query(
    'SELECT db_name, db_user, db_password_encrypted, db_host, db_port FROM tenants WHERE tenant_id = $1 AND status = $2',
    [tenantId, 'active']
  );

  if (res.rows.length === 0) {
    throw new Error(`[TenantDB] Tenant not found or inactive: ${tenantId}`);
  }

  const tenant = res.rows[0];
  const dbPassword = decryptPassword(tenant.db_password_encrypted);

  // Evict oldest pool if we're at capacity
  if (tenantPools.size >= MAX_CACHED_POOLS) {
    let oldestKey = null;
    let oldestTime = Infinity;
    for (const [key, entry] of tenantPools) {
      if (entry.lastAccessed < oldestTime) {
        oldestTime = entry.lastAccessed;
        oldestKey = key;
      }
    }
    if (oldestKey) {
      console.log(`[TenantDB] Evicting LRU pool for tenant: ${oldestKey}`);
      const oldEntry = tenantPools.get(oldestKey);
      await oldEntry.pool.end().catch(() => {});
      tenantPools.delete(oldestKey);
    }
  }

  // Build superuser connection string for self-healing operations
  const adminUrl = process.env.CONTROL_PLANE_DB_URL
    || process.env.DATABASE_URL
    || `postgres://${process.env.POSTGRES_USER || 'postgres'}:${process.env.POSTGRES_PASSWORD || ''}@${tenant.db_host || 'iochunt-db-default'}:${tenant.db_port || 5432}/postgres`;
  const parsedUrl = new URL(adminUrl);

  // Create a new pool with tenant-specific credentials (NOT superuser)
  let pool = new Pool({
    host: tenant.db_host || 'iochunt-db-default',
    port: tenant.db_port || 5432,
    user: tenant.db_user,
    password: dbPassword,
    database: tenant.db_name,
    max: POOL_MAX_CONNECTIONS,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS
  });

  // Test the connection — if auth or permissions fail, self-heal via superuser connection
  try {
    const testClient = await pool.connect();
    testClient.release();
  } catch (connErr) {
    if (connErr.code === '28P01') {
      // Password mismatch between stored password and PostgreSQL role
      console.warn(`[TenantDB:${tenantId}] Auth failed — resetting role password to match stored credentials...`);
      try {
        const resetConnStr = `postgres://${parsedUrl.username}:${parsedUrl.password}@${parsedUrl.hostname}:${parsedUrl.port || 5432}/postgres`;
        const resetPool = new Pool({ connectionString: resetConnStr, max: 1 });
        await resetPool.query(`ALTER ROLE "${tenant.db_user}" WITH PASSWORD '${dbPassword.replace(/'/g, "''")}'`);
        await resetPool.end().catch(() => {});
        console.log(`[TenantDB:${tenantId}] Role password reset successfully. Reconnecting...`);

        // Close the failed pool and create a fresh one
        await pool.end().catch(() => {});
        pool = new Pool({
          host: tenant.db_host || 'iochunt-db-default',
          port: tenant.db_port || 5432,
          user: tenant.db_user,
          password: dbPassword,
          database: tenant.db_name,
          max: POOL_MAX_CONNECTIONS,
          idleTimeoutMillis: 30000,
          connectionTimeoutMillis: CONNECTION_TIMEOUT_MS
        });

        const verifyClient = await pool.connect();
        verifyClient.release();
        console.log(`[TenantDB:${tenantId}] Reconnected successfully after password reset.`);
      } catch (resetErr) {
        console.error(`[TenantDB:${tenantId}] Failed to self-heal password:`, resetErr.message);
        throw connErr;
      }
    } else if (connErr.code === '42501') {
      // Permission denied — grant permissions via superuser
      console.warn(`[TenantDB:${tenantId}] Permission denied — granting schema permissions...`);
      try {
        const tenantAdminConnStr = `postgres://${parsedUrl.username}:${parsedUrl.password}@${parsedUrl.hostname}:${parsedUrl.port || 5432}/${tenant.db_name}`;
        const fixPool = new Pool({ connectionString: tenantAdminConnStr, max: 1 });
        await fixPool.query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${tenant.db_user}"`);
        await fixPool.query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${tenant.db_user}"`);
        await fixPool.end().catch(() => {});
        console.log(`[TenantDB:${tenantId}] Permissions repaired successfully.`);
      } catch (fixErr) {
        console.error(`[TenantDB:${tenantId}] Failed to repair permissions:`, fixErr.message);
        throw connErr;
      }
    } else {
      throw connErr;
    }
  }

  // Ensure performance indexes and schema migrations exist (executed once per process lifetime)
  if (!initializedTenantIndexes.has(tenantId)) {
    initializedTenantIndexes.add(tenantId);
    if (!/^[a-z0-9_]{1,63}$/i.test(tenant.db_user || '')) {
      throw new Error(`Invalid tenant db_user identifier: ${tenant.db_user}`);
    }
    try {
      const tenantAdminConnStr = `postgres://${parsedUrl.username}:${parsedUrl.password}@${parsedUrl.hostname}:${parsedUrl.port || 5432}/${tenant.db_name}`;
      const adminMigPool = new Pool({ connectionString: tenantAdminConnStr, max: 1 });
      await adminMigPool.query(`
        ALTER TABLE users ADD COLUMN IF NOT EXISTS force_password_change INTEGER DEFAULT 1;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS aggregator_name TEXT DEFAULT NULL;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT DEFAULT NULL;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS session_policy VARCHAR(50) DEFAULT 'inherit';
        ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_session_hours INTEGER DEFAULT NULL;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_idle_mins INTEGER DEFAULT NULL;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS last_idle_signout BIGINT DEFAULT NULL;
        ALTER TABLE settings ADD COLUMN IF NOT EXISTS session_policy VARCHAR(50) DEFAULT 'soc_shift_8h';
        ALTER TABLE settings ADD COLUMN IF NOT EXISTS session_lifetime_hours INTEGER DEFAULT 8;
        ALTER TABLE settings ADD COLUMN IF NOT EXISTS idle_timeout_mins INTEGER DEFAULT 0;
        ALTER TABLE settings ADD COLUMN IF NOT EXISTS retention_events_days INTEGER DEFAULT 30;
        ALTER TABLE settings ADD COLUMN IF NOT EXISTS retention_fw_days INTEGER DEFAULT 30;
        ALTER TABLE settings ADD COLUMN IF NOT EXISTS last_cleanup_at TIMESTAMP;
        ALTER TABLE settings ADD COLUMN IF NOT EXISTS last_cleanup_count INTEGER DEFAULT 0;
        ALTER TABLE settings ADD COLUMN IF NOT EXISTS threat_intel_config TEXT DEFAULT '{}';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS logdesc TEXT DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS cfgobj VARCHAR(255) DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS policy VARCHAR(100) DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS proto VARCHAR(30) DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS service VARCHAR(100) DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS src_port INTEGER DEFAULT 0;
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS dst_port INTEGER DEFAULT 0;
        ALTER TABLE incidents ADD COLUMN IF NOT EXISTS aggregator_name VARCHAR(255) DEFAULT 'direct';
        ALTER TABLE incidents ADD COLUMN IF NOT EXISTS severity VARCHAR(50) DEFAULT 'MEDIUM';
        ALTER TABLE events ADD COLUMN IF NOT EXISTS event_source VARCHAR(32);
        ALTER TABLE events ADD COLUMN IF NOT EXISTS file_path TEXT;
        ALTER TABLE events ADD COLUMN IF NOT EXISTS sha256 CHAR(64);
        ALTER TABLE events ADD COLUMN IF NOT EXISTS source_url TEXT;
        ALTER TABLE events ADD COLUMN IF NOT EXISTS domain VARCHAR(255);
        ALTER TABLE events ADD COLUMN IF NOT EXISTS signer VARCHAR(128);
        ALTER TABLE events ADD COLUMN IF NOT EXISTS user_name VARCHAR(128);
        CREATE INDEX IF NOT EXISTS idx_events_sha256 ON events (sha256) WHERE sha256 IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_events_domain ON events (domain) WHERE domain IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_events_source ON events (event_source) WHERE event_source IS NOT NULL;
        CREATE TABLE IF NOT EXISTS threat_intel_whitelist (
          id BIGSERIAL PRIMARY KEY,
          ioc_type VARCHAR(20) NOT NULL,
          ioc_value VARCHAR(255) NOT NULL,
          reason TEXT DEFAULT '',
          added_by VARCHAR(100) DEFAULT 'admin',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT unique_whitelist_type_value UNIQUE (ioc_type, ioc_value)
        );
        GRANT ALL ON ALL TABLES IN SCHEMA public TO "${tenant.db_user}";
        GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${tenant.db_user}";
      `);
      await adminMigPool.end().catch(() => {});
    } catch (migErr) {
      console.warn(`[TenantDB:${tenantId}] Superuser schema migration note:`, migErr.message);
    }
    (async () => {
      pool.query(`
        ALTER TABLE fw_events ALTER COLUMN src_country TYPE VARCHAR(100);
        ALTER TABLE fw_events ALTER COLUMN dst_country TYPE VARCHAR(100);
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS sent_bytes BIGINT DEFAULT 0;
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS rcv_bytes BIGINT DEFAULT 0;
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS session_id VARCHAR(255) DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS fw_user VARCHAR(255) DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS fw_ui VARCHAR(255) DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS msg TEXT DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS subtype VARCHAR(100) DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS log_type VARCHAR(100) DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS cfgpath VARCHAR(500) DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS cfgobj VARCHAR(255) DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS cfgattr TEXT DEFAULT '';
        ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS logdesc VARCHAR(500) DEFAULT '';
        UPDATE events SET ts = ts - INTERVAL '5 hours 30 minutes'
        WHERE ts > NOW() + INTERVAL '2 minutes' AND ts <= NOW() + INTERVAL '8 hours';
        UPDATE events SET is_noise = true WHERE tag ILIKE '%PERSISTENCE%' AND tag ILIKE '%SERVICE%' AND is_noise = false;
        CREATE INDEX IF NOT EXISTS idx_events_ts_noise ON events (ts DESC, is_noise);
        CREATE INDEX IF NOT EXISTS idx_events_machine_ts ON events (machine, ts DESC);
        CREATE INDEX IF NOT EXISTS idx_events_severity ON events (severity);
        CREATE INDEX IF NOT EXISTS idx_events_aggregator ON events (aggregator_name);
        CREATE INDEX IF NOT EXISTS idx_events_category ON events (category);
      `).catch(() => {});
    })();
  }

  pool.on('connect', (client) => {
    client.query("SET timezone = 'UTC'").catch((err) => {
      console.error(`[TenantDB:${tenantId}] Error setting timezone to UTC:`, err.message);
    });
  });

  pool.on('error', (err) => {
    console.error(`[TenantDB:${tenantId}] Pool error:`, err.message);
  });

  tenantPools.set(tenantId, {
    pool,
    lastAccessed: Date.now()
  });

  console.log(`[TenantDB] Created connection pool for tenant: ${tenantId} → ${tenant.db_name}`);
  return pool;
}

/**
 * Execute a query against a specific tenant's database.
 * @param {string} tenantId
 * @param {string} text - SQL query
 * @param {Array} params - Query parameters
 * @returns {Promise<object>}
 */
async function queryTenant(tenantId, text, params = []) {
  try {
    const pool = await getTenantPool(tenantId);
    return await pool.query(text, params);
  } catch (err) {
    if (err.code === '28P01' || err.message?.includes('terminating connection') || err.message?.includes('Connection terminated') || err.message?.includes('closed')) {
      console.warn(`[TenantDB:${tenantId}] Connection error (${err.code || err.message}) in query. Evicting stale pool and retrying...`);
      if (tenantPools.has(tenantId)) {
        const entry = tenantPools.get(tenantId);
        await entry.pool.end().catch(() => {});
        tenantPools.delete(tenantId);
      }
      const freshPool = await getTenantPool(tenantId);
      return await freshPool.query(text, params);
    }
    throw err;
  }
}

/**
 * Provision a brand-new tenant database on the central PostgreSQL server.
 * Creates a new database, a dedicated role, initializes the schema,
 * and registers the tenant in the control plane.
 *
 * @param {object} opts
 * @param {string} opts.tenantId - Unique tenant identifier (e.g. 'acmecorp')
 * @param {string} opts.companyName - Human-readable company name
 * @param {string} opts.adminUsername - Initial admin username for the tenant
 * @param {string} opts.adminPassword - Initial admin password for the tenant
 * @param {number} opts.syslogPort - Assigned syslog UDP port
 * @param {string} [opts.tier='standard'] - Tenant tier
 * @param {number} [opts.maxEps=5000] - Rate limit (events per second)
 * @returns {Promise<object>} - { db_name, db_user, syslog_port }
 */
async function provisionTenantDb(opts) {
  const {
    tenantId, companyName,
    adminUsername, adminPassword,
    syslogPort, tier = 'standard', maxEps = 5000
  } = opts;

  const safeId = tenantId.replace(/[^a-z0-9_]/g, '_').toLowerCase();
  const dbName = `iochunt_tenant_${safeId}`;
  const dbUser = `tenant_${safeId}`;
  if (!/^[a-z0-9_]{1,63}$/.test(dbName) || !/^[a-z0-9_]{1,63}$/.test(dbUser)) {
    throw new Error('Invalid tenant identifier for database provisioning.');
  }
  const dbPassword = crypto.randomBytes(24).toString('hex');
  const apiKey = crypto.randomBytes(16).toString('base64url');
  const apiKeyHash = crypto.createHash('sha256').update(apiKey).digest('hex');

  // Use a provisioning connection (has CREATEDB / CREATEROLE)
  const provisioningUrl = process.env.PROVISIONING_DB_URL || process.env.DATABASE_URL;
  if (!provisioningUrl) {
    throw new Error('PROVISIONING_DB_URL or DATABASE_URL environment variable is required.');
  }

  const adminPool = new Pool({ connectionString: provisioningUrl, max: 2 });
  const adminClient = await adminPool.connect();

  try {
    // 1. Create the tenant database
    const dbCheck = await adminClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (dbCheck.rows.length === 0) {
      console.log(`[TenantDB] Creating database: ${dbName}`);
      await adminClient.query(`CREATE DATABASE "${dbName}"`);
    } else {
      console.log(`[TenantDB] Database ${dbName} already exists.`);
    }

    // 2. Create a dedicated role for this tenant
    const roleCheck = await adminClient.query('SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1', [dbUser]);
    if (roleCheck.rows.length === 0) {
      console.log(`[TenantDB] Creating role: ${dbUser}`);
      await adminClient.query(`CREATE ROLE "${dbUser}" WITH LOGIN PASSWORD '${dbPassword.replace(/'/g, "''")}'`);
    }

    // 3. Grant privileges (least privilege: only this tenant's database)
    await adminClient.query(`GRANT ALL PRIVILEGES ON DATABASE "${dbName}" TO "${dbUser}"`);
    await adminClient.query(`REVOKE ALL ON DATABASE "${dbName}" FROM PUBLIC`);
  } finally {
    adminClient.release();
    await adminPool.end();
  }

  // 4. Connect to the NEW database to initialize schema and seed admin
  const tenantPool = new Pool({
    connectionString: provisioningUrl.replace(/\/[^/]+$/, `/${dbName}`),
    max: 2
  });
  const tenantClient = await tenantPool.connect();

  try {
    // Grant schema-level privileges to the tenant user
    await tenantClient.query(`GRANT ALL ON SCHEMA public TO "${dbUser}"`);
    await tenantClient.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO "${dbUser}"`);
    await tenantClient.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO "${dbUser}"`);

    // Initialize the full IOCHunt table schema
    const { getTableSchemaSQL } = require('./db');
    await tenantClient.query(getTableSchemaSQL());

    // Seed the initial admin user
    const { hashPassword } = require('../utils/cryptoHelper');
    const { hash, salt } = await hashPassword(adminPassword);
    const createdAt = Math.floor(Date.now() / 1000);

    await tenantClient.query(
      `INSERT INTO users (username, password_hash, salt, role, force_password_change, created_at)
       VALUES ($1, $2, $3, 'ADMIN', 1, $4)
       ON CONFLICT (username) DO NOTHING`,
      [adminUsername, hash, salt, createdAt]
    );

    // Set instance_config for this tenant database
    await tenantClient.query(`
      INSERT INTO instance_config (id, instance_mode, deployment_mode, company_id, company_name, instance_name, setup_complete)
      VALUES (1, 'central_server', 'cloud', $1, $2, $3, TRUE)
      ON CONFLICT (id) DO UPDATE SET
        instance_mode = EXCLUDED.instance_mode,
        company_id = EXCLUDED.company_id,
        company_name = EXCLUDED.company_name,
        setup_complete = TRUE
    `, [safeId, companyName, `${companyName} Central Server`]);

    console.log(`[TenantDB] Schema initialized and admin seeded for ${dbName}`);
  } finally {
    tenantClient.release();
    await tenantPool.end();
  }

  // 5. Register the tenant in the control plane
  const encryptedDbPassword = encryptPassword(dbPassword);

  await controlPlanePool.query(`
    INSERT INTO tenants (tenant_id, company_name, db_name, db_user, db_password_encrypted, syslog_port, api_key_hash, tier, max_eps)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    ON CONFLICT (tenant_id) DO UPDATE SET
      company_name = EXCLUDED.company_name,
      db_name = EXCLUDED.db_name,
      db_user = EXCLUDED.db_user,
      db_password_encrypted = EXCLUDED.db_password_encrypted,
      syslog_port = EXCLUDED.syslog_port,
      updated_at = EXTRACT(EPOCH FROM NOW())
  `, [safeId, companyName, dbName, dbUser, encryptedDbPassword, syslogPort, apiKeyHash, tier, maxEps]);

  // 6. Register syslog port mapping
  if (syslogPort) {
    await controlPlanePool.query(`
      INSERT INTO syslog_port_map (port, tenant_id, protocol, enabled)
      VALUES ($1, $2, 'udp', TRUE)
      ON CONFLICT (port) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, enabled = TRUE
    `, [syslogPort, safeId]);
  }

  console.log(`[TenantDB] Tenant ${safeId} fully provisioned → DB: ${dbName}, User: ${dbUser}, Syslog: ${syslogPort}`);

  return {
    db_name: dbName,
    db_user: dbUser,
    syslog_port: syslogPort,
    api_key: apiKey  // Return only during provisioning so admin can configure agents
  };
}

/**
 * Close and remove a tenant's cached connection pool.
 * @param {string} tenantId
 */
async function closeTenantPool(tenantId) {
  if (tenantPools.has(tenantId)) {
    const entry = tenantPools.get(tenantId);
    tenantPools.delete(tenantId);
    await entry.pool.end();
    console.log(`[TenantDB] Closed pool for tenant: ${tenantId}`);
  }
}

/**
 * Get diagnostic info about cached pools.
 * @returns {object}
 */
function getPoolStats() {
  const stats = {};
  for (const [tenantId, entry] of tenantPools) {
    stats[tenantId] = {
      totalCount: entry.pool.totalCount,
      idleCount: entry.pool.idleCount,
      waitingCount: entry.pool.waitingCount,
      lastAccessed: new Date(entry.lastAccessed).toISOString()
    };
  }
  return stats;
}

async function closeAllPools() {
  const entries = Array.from(tenantPools.keys());
  await Promise.all(entries.map((tenantId) => closeTenantPool(tenantId).catch(() => {})));
}

module.exports = {
  init,
  getTenantPool,
  queryTenant,
  provisionTenantDb,
  closeTenantPool,
  closeAllPools,
  getPoolStats,
  encryptPassword,
  decryptPassword
};
