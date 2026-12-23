// ════════════════════════════════════════════════════════════════
// IOC Hunt — Control Plane PostgreSQL Connection & Initializer
// ════════════════════════════════════════════════════════════════
// SaaS Architecture:
// This module manages the CONTROL PLANE database connection.
// The control plane stores: sessions, tenant registry, audit logs.
// Tenant-specific data (events, machines, incidents) is stored in
// dedicated per-tenant databases managed by tenantDbManager.js.
//
// getTableSchemaSQL() is exported and reused during tenant provisioning
// to initialize each new tenant's database with the full IOCHunt schema.
// ════════════════════════════════════════════════════════════════

const { Pool, types } = require('pg');

// Override PostgreSQL TIMESTAMP (without timezone) to always parse as UTC
types.setTypeParser(1114, function(stringValue) {
  return new Date(stringValue + 'Z');
});
const path = require('path');
const fs = require('fs');

// Load environment variables
const envPaths = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(__dirname, '../../../.env'),
  path.resolve(__dirname, '../../.env')
];
for (const p of envPaths) {
  if (fs.existsSync(p)) {
    require('dotenv').config({ path: p });
    break;
  }
}

const connectionString = process.env.CONTROL_PLANE_DB_URL
  || process.env.DATABASE_URL
  || process.env.CENTRAL_DATABASE_URL
  || `postgres://${process.env.POSTGRES_USER || 'postgres'}:${process.env.POSTGRES_PASSWORD || ''}@${process.env.DB_HOST || 'localhost'}:${process.env.POSTGRES_PORT || 5433}/${process.env.POSTGRES_DB || 'iochunt_db'}`;

const poolConfig = {
  connectionString,
  max: parseInt(process.env.DB_POOL_MAX || '30', 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000
};

// Enable SSL if explicitly configured in environment (e.g. AWS RDS or external managed DB)
if (process.env.DATABASE_SSL === 'true') {
  poolConfig.ssl = { rejectUnauthorized: false };
}

const pool = new Pool(poolConfig);

pool.on('connect', (client) => {
  client.query("SET timezone = 'UTC'").catch((err) => {
    console.error('[DB] Error setting timezone to UTC:', err.message);
  });
});

pool.on('error', (err) => {
  console.error('[DB] Unexpected error on idle PostgreSQL client:', err.message);
});

/**
 * Returns raw SQL string to initialize all security tables in any target PostgreSQL database
 */
function getTableSchemaSQL() {
  return `
    CREATE TABLE IF NOT EXISTS instance_config (
      id INTEGER PRIMARY KEY DEFAULT 1,
      instance_mode VARCHAR(50) NOT NULL DEFAULT 'unconfigured',
      deployment_mode VARCHAR(50) DEFAULT 'onprem',
      company_id VARCHAR(64) DEFAULT '',
      company_name VARCHAR(255) DEFAULT '',
      instance_name VARCHAR(255) DEFAULT 'IOC Hunt',
      setup_complete BOOLEAN DEFAULT FALSE,
      created_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW())
    );

    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      role TEXT DEFAULT 'ADMIN',
      email TEXT DEFAULT '',
      force_password_change INTEGER DEFAULT 1,
      mfa_secret TEXT,
      mfa_enabled INTEGER DEFAULT 0,
      aggregator_name TEXT DEFAULT NULL,
      display_name TEXT DEFAULT NULL,
      session_policy VARCHAR(50) DEFAULT 'inherit',
      custom_session_hours INTEGER DEFAULT NULL,
      custom_idle_mins INTEGER DEFAULT NULL,
      created_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
      last_login BIGINT
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token VARCHAR(128) PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username VARCHAR(255) NOT NULL,
      role VARCHAR(50) NOT NULL,
      tenant_id VARCHAR(64) DEFAULT '',
      aggregator_name VARCHAR(255) DEFAULT NULL,
      display_name VARCHAR(255) DEFAULT NULL,
      force_password_change INTEGER DEFAULT 0,
      ip_address VARCHAR(45) DEFAULT '',
      user_agent TEXT DEFAULT '',
      last_activity_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
      idle_timeout_mins INTEGER DEFAULT 0,
      step_up_mfa_until BIGINT DEFAULT 0,
      created_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
      expires_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mfa_pending (
      token VARCHAR(128) PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username VARCHAR(255) NOT NULL,
      role VARCHAR(50) NOT NULL,
      tenant_id VARCHAR(64) DEFAULT '',
      expires_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS aggregators (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) UNIQUE NOT NULL,
      display_name VARCHAR(255) DEFAULT '',
      tenant_id VARCHAR(64),
      api_key_hash VARCHAR(255),
      pairing_code_hash VARCHAR(255),
      pairing_expires TIMESTAMP,
      status VARCHAR(50) DEFAULT 'pending',
      database_name VARCHAR(255) DEFAULT '',
      database_host VARCHAR(255) DEFAULT 'localhost',
      database_port INTEGER DEFAULT 5433,
      database_user VARCHAR(255) DEFAULT 'postgres',
      database_password_encrypted TEXT DEFAULT '',
      last_sync TIMESTAMP,
      agent_count INTEGER DEFAULT 0,
      retention_events_days INTEGER DEFAULT 30,
      retention_fw_days INTEGER DEFAULT 30,
      last_cleanup_at TIMESTAMP,
      last_cleanup_count INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(64);
    ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS retention_events_days INTEGER DEFAULT 30;
    ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS retention_fw_days INTEGER DEFAULT 30;
    ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS last_cleanup_at TIMESTAMP;
    ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS last_cleanup_count INTEGER DEFAULT 0;

    CREATE TABLE IF NOT EXISTS events (
      id BIGSERIAL PRIMARY KEY,
      aggregator_name VARCHAR(255) DEFAULT 'direct',
      machine VARCHAR(255) NOT NULL,
      label VARCHAR(255) DEFAULT '',
      tag VARCHAR(255) NOT NULL DEFAULT '',
      severity VARCHAR(50) DEFAULT 'info',
      category VARCHAR(255) DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      ts TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      received BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
      is_noise BOOLEAN DEFAULT FALSE,
      is_alert BOOLEAN DEFAULT FALSE,
      is_forwarded BOOLEAN DEFAULT FALSE,
      pid INTEGER DEFAULT NULL,
      ppid INTEGER DEFAULT NULL,
      user_name VARCHAR(128) DEFAULT NULL,
      process_name VARCHAR(255) DEFAULT NULL,
      parent_name VARCHAR(255) DEFAULT NULL,
      exe_path VARCHAR(512) DEFAULT NULL,
      cmdline VARCHAR(512) DEFAULT NULL,
      sha256 VARCHAR(64) DEFAULT NULL,
      signer VARCHAR(255) DEFAULT NULL,
      src_ip VARCHAR(64) DEFAULT NULL,
      src_port INTEGER DEFAULT NULL,
      dst_ip VARCHAR(64) DEFAULT NULL,
      dst_port INTEGER DEFAULT NULL,
      protocol VARCHAR(16) DEFAULT NULL,
      domain VARCHAR(255) DEFAULT NULL,
      file_path VARCHAR(512) DEFAULT NULL,
      action_taken VARCHAR(64) DEFAULT NULL,
      os_name VARCHAR(32) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_events_unforwarded ON events (id) WHERE is_forwarded = FALSE;
    CREATE INDEX IF NOT EXISTS idx_events_ts_noise ON events (ts DESC, is_noise);
    CREATE INDEX IF NOT EXISTS idx_events_machine_ts ON events (machine, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_events_severity ON events (severity);
    CREATE INDEX IF NOT EXISTS idx_events_aggregator ON events (aggregator_name);
    CREATE INDEX IF NOT EXISTS idx_events_category ON events (category);
    CREATE INDEX IF NOT EXISTS idx_events_sha256 ON events (sha256) WHERE sha256 IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_events_dst_ip ON events (dst_ip) WHERE dst_ip IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_events_domain ON events (domain) WHERE domain IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_events_user_name ON events (user_name) WHERE user_name IS NOT NULL;

    CREATE TABLE IF NOT EXISTS fw_events (
      id BIGSERIAL PRIMARY KEY,
      aggregator_name VARCHAR(255) DEFAULT 'direct',
      ts TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      received BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
      devname VARCHAR(255) DEFAULT '',
      src_ip VARCHAR(50) DEFAULT '',
      src_port INTEGER DEFAULT 0,
      dst_ip VARCHAR(50) DEFAULT '',
      dst_port INTEGER DEFAULT 0,
      action VARCHAR(50) DEFAULT '',
      service VARCHAR(255) DEFAULT '',
      policy VARCHAR(255) DEFAULT '',
      proto VARCHAR(50) DEFAULT '',
      src_country VARCHAR(100) DEFAULT '',
      dst_country VARCHAR(100) DEFAULT '',
      sent_bytes BIGINT DEFAULT 0,
      rcv_bytes BIGINT DEFAULT 0,
      duration INTEGER DEFAULT 0,
      session_id VARCHAR(255) DEFAULT '',
      severity VARCHAR(50) DEFAULT 'info',
      raw TEXT DEFAULT '',
      is_forwarded BOOLEAN DEFAULT FALSE,
      fw_user VARCHAR(255) DEFAULT '',
      fw_ui VARCHAR(255) DEFAULT '',
      msg TEXT DEFAULT '',
      subtype VARCHAR(100) DEFAULT '',
      log_type VARCHAR(100) DEFAULT '',
      cfgpath VARCHAR(500) DEFAULT '',
      cfgobj VARCHAR(255) DEFAULT '',
      cfgattr TEXT DEFAULT '',
      logdesc VARCHAR(500) DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_fw_events_unforwarded ON fw_events (id) WHERE is_forwarded = FALSE;
    CREATE INDEX IF NOT EXISTS idx_fw_events_src_ip ON fw_events (src_ip, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_fw_events_devname ON fw_events (devname, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_fw_events_action ON fw_events (action);
    CREATE INDEX IF NOT EXISTS idx_fw_events_severity ON fw_events (severity);
    CREATE INDEX IF NOT EXISTS idx_fw_events_aggregator ON fw_events (aggregator_name);

    CREATE TABLE IF NOT EXISTS fw_sources (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      log_path TEXT UNIQUE NOT NULL,
      enabled INTEGER DEFAULT 1,
      created BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
      last_read BIGINT DEFAULT 0,
      last_size BIGINT DEFAULT 0,
      lines_ingested BIGINT DEFAULT 0,
      source_timezone VARCHAR(50) DEFAULT 'UTC'
    );

    CREATE TABLE IF NOT EXISTS machines (
      id VARCHAR(255) PRIMARY KEY,
      aggregator_name VARCHAR(255) DEFAULT 'direct',
      name VARCHAR(255) DEFAULT '',
      label VARCHAR(255) DEFAULT '',
      first_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      last_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      os VARCHAR(255) DEFAULT 'unknown',
      ip VARCHAR(50) DEFAULT '',
      "user" VARCHAR(255) DEFAULT 'system',
      event_count INTEGER DEFAULT 0,
      agent_version VARCHAR(32) DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS machine_daily_uptime (
      machine VARCHAR(255) NOT NULL,
      day_date DATE NOT NULL,
      bitmap BYTEA NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (machine, day_date)
    );
    CREATE INDEX IF NOT EXISTS idx_machine_daily_uptime_day ON machine_daily_uptime (day_date DESC);

    CREATE TABLE IF NOT EXISTS pol_groups (
      id VARCHAR(64) PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      policy_json TEXT DEFAULT '{}',
      updated_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW())
    );

    CREATE TABLE IF NOT EXISTS machine_groups (
      machine VARCHAR(255) NOT NULL,
      group_id VARCHAR(64) REFERENCES pol_groups(id) ON DELETE CASCADE,
      PRIMARY KEY (machine, group_id)
    );

    CREATE TABLE IF NOT EXISTS policies (
      machine VARCHAR(255) PRIMARY KEY,
      policy_json TEXT DEFAULT '{}',
      current_json TEXT DEFAULT '{}',
      updated_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
      applied_at BIGINT
    );

    CREATE TABLE IF NOT EXISTS incidents (
      id SERIAL PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      description TEXT DEFAULT '',
      status VARCHAR(50) DEFAULT 'new',
      priority VARCHAR(50) DEFAULT 'P2',
      assigned_to VARCHAR(255),
      machine VARCHAR(255) DEFAULT '',
      created_by VARCHAR(255) DEFAULT 'system',
      created_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
      updated_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
      resolved_at BIGINT,
      closed_at BIGINT,
      source_chain_id VARCHAR(255)
    );
    CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents (status);
    CREATE INDEX IF NOT EXISTS idx_incidents_priority ON incidents (priority);
    CREATE INDEX IF NOT EXISTS idx_incidents_created_at ON incidents (created_at DESC);

    CREATE TABLE IF NOT EXISTS incident_notes (
      id SERIAL PRIMARY KEY,
      incident_id INTEGER REFERENCES incidents(id) ON DELETE CASCADE,
      author VARCHAR(255) NOT NULL,
      body TEXT NOT NULL,
      created_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
      note_type VARCHAR(50) DEFAULT 'comment'
    );
    CREATE INDEX IF NOT EXISTS idx_incident_notes_incident_id ON incident_notes (incident_id);

    CREATE TABLE IF NOT EXISTS incident_events (
      id SERIAL PRIMARY KEY,
      incident_id INTEGER REFERENCES incidents(id) ON DELETE CASCADE,
      event_id INTEGER,
      linked_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
      linked_by VARCHAR(255) DEFAULT 'system',
      UNIQUE (incident_id, event_id)
    );

    CREATE TABLE IF NOT EXISTS smtp_config (
      id INTEGER PRIMARY KEY DEFAULT 1,
      host TEXT DEFAULT '',
      port INTEGER DEFAULT 587,
      secure INTEGER DEFAULT 0,
      username TEXT DEFAULT '',
      password TEXT DEFAULT '',
      from_addr TEXT DEFAULT '',
      from_name TEXT DEFAULT 'IOC Hunt',
      enabled INTEGER DEFAULT 0,
      updated_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW())
    );

    CREATE TABLE IF NOT EXISTS email_schedules (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      recipients TEXT NOT NULL DEFAULT '',
      cron_expr TEXT NOT NULL DEFAULT '0 8 * * 1',
      duration INTEGER DEFAULT 24,
      aggregator TEXT DEFAULT '',
      machine TEXT DEFAULT '',
      severity TEXT DEFAULT '',
      category TEXT DEFAULT '',
      include_fw INTEGER DEFAULT 1,
      enabled INTEGER DEFAULT 1,
      last_run BIGINT,
      last_status TEXT DEFAULT '',
      created_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW())
    );

    CREATE TABLE IF NOT EXISTS threat_intel_iocs (
      id BIGSERIAL PRIMARY KEY,
      ioc_type VARCHAR(20) NOT NULL,
      ioc_value VARCHAR(255) NOT NULL,
      malware_family VARCHAR(100) DEFAULT '',
      source_feed VARCHAR(50) NOT NULL,
      confidence_level INTEGER DEFAULT 100,
      status VARCHAR(20) DEFAULT 'online',
      first_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      last_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      hit_count INTEGER DEFAULT 0,
      CONSTRAINT unique_ioc_type_value UNIQUE (ioc_type, ioc_value)
    );
    CREATE INDEX IF NOT EXISTS idx_threat_type_val ON threat_intel_iocs (ioc_type, ioc_value);
    CREATE INDEX IF NOT EXISTS idx_threat_last_seen ON threat_intel_iocs (last_seen);
    ALTER TABLE threat_intel_iocs ADD COLUMN IF NOT EXISTS confidence_level INTEGER DEFAULT 100;
    ALTER TABLE threat_intel_iocs ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'online';

    CREATE TABLE IF NOT EXISTS threat_intel_whitelist (
      id BIGSERIAL PRIMARY KEY,
      ioc_type VARCHAR(20) NOT NULL,
      ioc_value VARCHAR(255) NOT NULL,
      reason TEXT DEFAULT '',
      added_by VARCHAR(100) DEFAULT 'admin',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT unique_whitelist_type_value UNIQUE (ioc_type, ioc_value)
    );
    CREATE INDEX IF NOT EXISTS idx_whitelist_val ON threat_intel_whitelist (ioc_type, ioc_value);
    CREATE INDEX IF NOT EXISTS idx_fw_events_dst_ip ON fw_events (dst_ip, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_fw_events_cfgobj ON fw_events (cfgobj, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_fw_events_ts ON fw_events (ts DESC);
    UPDATE fw_events
    SET cfgobj = SUBSTRING(logdesc FROM '\\[THREAT DANGER\\] Matched Known Threat: ([^ ]+)')
    WHERE (cfgobj IS NULL OR cfgobj = '' OR cfgobj ~ '^([0-9]{1,3}\.){3}[0-9]{1,3}$')
      AND logdesc LIKE '%[THREAT DANGER] Matched Known Threat: %'
      AND SUBSTRING(logdesc FROM '\\[THREAT DANGER\\] Matched Known Threat: ([^ ]+)') ~* '[a-zA-Z]';

    CREATE TABLE IF NOT EXISTS threat_retrohunt_matches (
      id BIGSERIAL PRIMARY KEY,
      ts TIMESTAMP NOT NULL,
      source_type VARCHAR(50) DEFAULT 'firewall',
      aggregator_name VARCHAR(255) DEFAULT 'syslog',
      endpoint VARCHAR(255) NOT NULL,
      src_ip VARCHAR(100),
      dst_ip VARCHAR(100),
      indicator VARCHAR(255) NOT NULL,
      indicator_type VARCHAR(20) NOT NULL,
      malware_family VARCHAR(255) DEFAULT 'Malicious C2',
      source_feed VARCHAR(100) DEFAULT 'ThreatFox',
      confidence_level INTEGER DEFAULT 100,
      severity VARCHAR(50) DEFAULT 'critical',
      details TEXT,
      discovered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT unique_retrohunt_match UNIQUE (ts, endpoint, indicator)
    );
    CREATE INDEX IF NOT EXISTS idx_retrohunt_ts ON threat_retrohunt_matches (ts DESC);
    CREATE INDEX IF NOT EXISTS idx_retrohunt_indicator ON threat_retrohunt_matches (indicator);
    CREATE INDEX IF NOT EXISTS idx_retrohunt_endpoint ON threat_retrohunt_matches (endpoint);

    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY DEFAULT 1,
      central_server_url VARCHAR(255),
      central_api_key VARCHAR(255),
      aggregator_name VARCHAR(255) DEFAULT '',
      agent_api_key_hash VARCHAR(255),
      agent_api_key_plain VARCHAR(255),
      session_policy VARCHAR(50) DEFAULT 'soc_shift_8h',
      session_lifetime_hours INTEGER DEFAULT 8,
      idle_timeout_mins INTEGER DEFAULT 0,
      local_retention_days INTEGER DEFAULT 30,
      retention_events_days INTEGER DEFAULT 30,
      retention_fw_days INTEGER DEFAULT 30,
      last_cleanup_at TIMESTAMP,
      last_cleanup_count INTEGER DEFAULT 0,
      last_sync_at TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id BIGSERIAL PRIMARY KEY,
      tenant_id VARCHAR(64) DEFAULT '',
      user_id INTEGER,
      username VARCHAR(255) NOT NULL,
      action VARCHAR(100) NOT NULL,
      resource VARCHAR(100) DEFAULT 'sessions',
      detail TEXT DEFAULT '',
      ip_address VARCHAR(45) DEFAULT '',
      user_agent TEXT DEFAULT '',
      result VARCHAR(50) DEFAULT 'SUCCESS',
      created_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW())
    );

    CREATE INDEX IF NOT EXISTS idx_audit_log_tenant_created ON audit_log (tenant_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_log_username ON audit_log (username);
    CREATE INDEX IF NOT EXISTS idx_sessions_tenant_expires ON sessions (tenant_id, expires_at DESC);
    CREATE TABLE IF NOT EXISTS agent_keys (
      id SERIAL PRIMARY KEY,
      tenant_id VARCHAR(64) DEFAULT 'default',
      key_prefix VARCHAR(16) NOT NULL,
      key_hash VARCHAR(64) NOT NULL,
      bound_machine VARCHAR(128) DEFAULT NULL,
      label VARCHAR(128) DEFAULT '',
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      created_by VARCHAR(100) DEFAULT 'admin',
      created_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
      activated_at BIGINT DEFAULT NULL,
      last_used_at BIGINT DEFAULT NULL,
      pending_key_hash VARCHAR(64) DEFAULT NULL,
      pending_key_prefix VARCHAR(16) DEFAULT NULL,
      pending_key_expires_at BIGINT DEFAULT NULL,
      last_rotated_at BIGINT DEFAULT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_keys_hash ON agent_keys (key_hash);
    CREATE INDEX IF NOT EXISTS idx_agent_keys_tenant_status ON agent_keys (tenant_id, status);
    CREATE INDEX IF NOT EXISTS idx_agent_keys_bound_machine ON agent_keys (tenant_id, bound_machine);

    INSERT INTO smtp_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    INSERT INTO settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
  `;
}

/**
 * Initialize database schema and default initial administrative state
 */
const initDB = async (retries = 10, delay = 3000) => {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const client = await pool.connect();
      try {
        console.log(`[DB] Connected to PostgreSQL (${connectionString.replace(/:[^:@]+@/, ':****@')}) (attempt ${attempt})`);

        // Create all tables
        await client.query(getTableSchemaSQL());

        // Dynamic table migrations for existing databases
        await client.query(`
          ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS display_name VARCHAR(255) DEFAULT '';
          ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS database_name VARCHAR(255) DEFAULT '';
          ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS database_host VARCHAR(255) DEFAULT 'localhost';
          ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS database_port INTEGER DEFAULT 5433;
          ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS database_user VARCHAR(255) DEFAULT 'postgres';
          ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS database_password_encrypted TEXT DEFAULT '';
          ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS retention_events_days INTEGER DEFAULT 30;
          ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS retention_fw_days INTEGER DEFAULT 30;
          ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS last_cleanup_at TIMESTAMP;
          ALTER TABLE aggregators ADD COLUMN IF NOT EXISTS last_cleanup_count INTEGER DEFAULT 0;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS force_password_change INTEGER DEFAULT 1;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS aggregator_name TEXT DEFAULT NULL;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT DEFAULT NULL;
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS aggregator_name VARCHAR(255) DEFAULT '';
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS agent_api_key_hash VARCHAR(255);
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS agent_api_key_plain VARCHAR(255);
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS session_policy VARCHAR(50) DEFAULT 'soc_shift_8h';
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS session_lifetime_hours INTEGER DEFAULT 8;
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS idle_timeout_mins INTEGER DEFAULT 0;
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS local_retention_days INTEGER DEFAULT 30;
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS retention_events_days INTEGER DEFAULT 30;
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS retention_fw_days INTEGER DEFAULT 30;
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS last_cleanup_at TIMESTAMP;
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS last_cleanup_count INTEGER DEFAULT 0;
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS last_sync_at TIMESTAMP;
          ALTER TABLE settings ADD COLUMN IF NOT EXISTS threat_intel_config TEXT DEFAULT '{}';
          ALTER TABLE machines ADD COLUMN IF NOT EXISTS agent_version VARCHAR(32) DEFAULT '';
          CREATE TABLE IF NOT EXISTS threat_intel_iocs (
            id BIGSERIAL PRIMARY KEY,
            ioc_type VARCHAR(20) NOT NULL,
            ioc_value VARCHAR(255) NOT NULL,
            malware_family VARCHAR(100) DEFAULT '',
            source_feed VARCHAR(50) NOT NULL,
            first_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            last_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            hit_count INTEGER DEFAULT 0,
            CONSTRAINT unique_ioc_type_value UNIQUE (ioc_type, ioc_value)
          );
          CREATE INDEX IF NOT EXISTS idx_threat_type_val ON threat_intel_iocs (ioc_type, ioc_value);
          CREATE INDEX IF NOT EXISTS idx_threat_last_seen ON threat_intel_iocs (last_seen);
          ALTER TABLE threat_intel_iocs ADD COLUMN IF NOT EXISTS confidence_level INTEGER DEFAULT 100;
          ALTER TABLE threat_intel_iocs ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'online';

          CREATE TABLE IF NOT EXISTS threat_intel_whitelist (
            id BIGSERIAL PRIMARY KEY,
            ioc_type VARCHAR(20) NOT NULL,
            ioc_value VARCHAR(255) NOT NULL,
            reason TEXT DEFAULT '',
            added_by VARCHAR(100) DEFAULT 'admin',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT unique_whitelist_type_value UNIQUE (ioc_type, ioc_value)
          );
          CREATE INDEX IF NOT EXISTS idx_whitelist_val ON threat_intel_whitelist (ioc_type, ioc_value);
          CREATE INDEX IF NOT EXISTS idx_fw_events_dst_ip ON fw_events (dst_ip, ts DESC);
          CREATE INDEX IF NOT EXISTS idx_fw_events_cfgobj ON fw_events (cfgobj, ts DESC);
          CREATE INDEX IF NOT EXISTS idx_fw_events_ts ON fw_events (ts DESC);
          ALTER TABLE events ADD COLUMN IF NOT EXISTS pid INTEGER DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS ppid INTEGER DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS user_name VARCHAR(128) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS process_name VARCHAR(255) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS parent_name VARCHAR(255) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS exe_path VARCHAR(512) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS cmdline VARCHAR(512) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS sha256 VARCHAR(64) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS signer VARCHAR(255) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS src_ip VARCHAR(64) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS src_port INTEGER DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS dst_ip VARCHAR(64) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS dst_port INTEGER DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS protocol VARCHAR(16) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS domain VARCHAR(255) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS file_path VARCHAR(512) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS action_taken VARCHAR(64) DEFAULT NULL;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS os_name VARCHAR(32) DEFAULT NULL;
          CREATE INDEX IF NOT EXISTS idx_events_sha256 ON events (sha256) WHERE sha256 IS NOT NULL;
          CREATE INDEX IF NOT EXISTS idx_events_dst_ip ON events (dst_ip) WHERE dst_ip IS NOT NULL;
          CREATE INDEX IF NOT EXISTS idx_events_domain ON events (domain) WHERE domain IS NOT NULL;
          CREATE INDEX IF NOT EXISTS idx_events_user_name ON events (user_name) WHERE user_name IS NOT NULL;
          UPDATE fw_events
          SET cfgobj = SUBSTRING(logdesc FROM '\\[THREAT DANGER\\] Matched Known Threat: ([^ ]+)')
          WHERE (cfgobj IS NULL OR cfgobj = '')
            AND logdesc LIKE '%[THREAT DANGER] Matched Known Threat: %'
            AND SUBSTRING(logdesc FROM '\\[THREAT DANGER\\] Matched Known Threat: ([^ ]+)') ~* '[a-zA-Z]';
          ALTER TABLE sessions ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(64) DEFAULT '';
          ALTER TABLE sessions ADD COLUMN IF NOT EXISTS force_password_change INTEGER DEFAULT 0;
          ALTER TABLE sessions ADD COLUMN IF NOT EXISTS aggregator_name VARCHAR(255) DEFAULT NULL;
          ALTER TABLE sessions ADD COLUMN IF NOT EXISTS display_name VARCHAR(255) DEFAULT NULL;
          ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ip_address VARCHAR(45) DEFAULT '';
          ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_agent TEXT DEFAULT '';
          ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_activity_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW());
          ALTER TABLE sessions ADD COLUMN IF NOT EXISTS idle_timeout_mins INTEGER DEFAULT 0;
          ALTER TABLE sessions ADD COLUMN IF NOT EXISTS step_up_mfa_until BIGINT DEFAULT 0;
          ALTER TABLE agent_keys ADD COLUMN IF NOT EXISTS pending_key_hash VARCHAR(64) DEFAULT NULL;
          ALTER TABLE agent_keys ADD COLUMN IF NOT EXISTS pending_key_prefix VARCHAR(16) DEFAULT NULL;
          ALTER TABLE agent_keys ADD COLUMN IF NOT EXISTS pending_key_expires_at BIGINT DEFAULT NULL;
          ALTER TABLE agent_keys ADD COLUMN IF NOT EXISTS last_rotated_at BIGINT DEFAULT NULL;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_keys_pending_hash ON agent_keys (pending_key_hash) WHERE pending_key_hash IS NOT NULL;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS session_policy VARCHAR(50) DEFAULT 'inherit';
          ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_session_hours INTEGER DEFAULT NULL;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_idle_mins INTEGER DEFAULT NULL;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS last_idle_signout BIGINT DEFAULT NULL;
          ALTER TABLE mfa_pending ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(64) DEFAULT '';
          ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS fw_user VARCHAR(255) DEFAULT '';
          ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS fw_ui VARCHAR(255) DEFAULT '';
          ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS msg TEXT DEFAULT '';
          ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS subtype VARCHAR(100) DEFAULT '';
          ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS log_type VARCHAR(100) DEFAULT '';
          ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS cfgpath VARCHAR(500) DEFAULT '';
          ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS cfgobj VARCHAR(255) DEFAULT '';
          ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS cfgattr TEXT DEFAULT '';
          ALTER TABLE fw_events ADD COLUMN IF NOT EXISTS logdesc VARCHAR(500) DEFAULT '';
          CREATE INDEX IF NOT EXISTS idx_events_ts_noise ON events (ts DESC, is_noise);
          CREATE INDEX IF NOT EXISTS idx_events_machine_ts ON events (machine, ts DESC);
          CREATE INDEX IF NOT EXISTS idx_events_severity ON events (severity);
          CREATE INDEX IF NOT EXISTS idx_events_aggregator ON events (aggregator_name);
          CREATE INDEX IF NOT EXISTS idx_events_category ON events (category);
          UPDATE events SET severity = 'medium' WHERE (tag ILIKE '%BEHAVIORAL-IOC%' OR tag ILIKE '%BEHAVIORAL%' OR message ILIKE '%BEHAVIORAL-IOC%') AND LOWER(severity) != 'medium';
          CREATE TABLE IF NOT EXISTS audit_log (
            id BIGSERIAL PRIMARY KEY,
            tenant_id VARCHAR(64) DEFAULT '',
            user_id INTEGER,
            username VARCHAR(255) NOT NULL,
            action VARCHAR(100) NOT NULL,
            resource VARCHAR(100) DEFAULT 'sessions',
            detail TEXT DEFAULT '',
            ip_address VARCHAR(45) DEFAULT '',
            user_agent TEXT DEFAULT '',
            result VARCHAR(50) DEFAULT 'SUCCESS',
            created_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW())
          );
          CREATE INDEX IF NOT EXISTS idx_audit_log_tenant_created ON audit_log (tenant_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_audit_log_username ON audit_log (username);
          CREATE INDEX IF NOT EXISTS idx_sessions_tenant_expires ON sessions (tenant_id, expires_at DESC);
          CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions (user_id);
          CREATE TABLE IF NOT EXISTS agent_keys (
            id SERIAL PRIMARY KEY,
            tenant_id VARCHAR(64) DEFAULT 'default',
            key_prefix VARCHAR(16) NOT NULL,
            key_hash VARCHAR(64) NOT NULL,
            bound_machine VARCHAR(128) DEFAULT NULL,
            label VARCHAR(128) DEFAULT '',
            status VARCHAR(20) NOT NULL DEFAULT 'pending',
            created_by VARCHAR(100) DEFAULT 'admin',
            created_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
            activated_at BIGINT DEFAULT NULL,
            last_used_at BIGINT DEFAULT NULL,
            pending_key_hash VARCHAR(64) DEFAULT NULL,
            pending_key_prefix VARCHAR(16) DEFAULT NULL,
            pending_key_expires_at BIGINT DEFAULT NULL,
            last_rotated_at BIGINT DEFAULT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_keys_hash ON agent_keys (key_hash);
          CREATE INDEX IF NOT EXISTS idx_agent_keys_tenant_status ON agent_keys (tenant_id, status);
          CREATE INDEX IF NOT EXISTS idx_agent_keys_bound_machine ON agent_keys (tenant_id, bound_machine);
        `);

        try {
          await client.query(`
            ALTER TABLE tenants ADD COLUMN IF NOT EXISTS session_policy VARCHAR(50) DEFAULT 'soc_shift_8h';
            ALTER TABLE tenants ADD COLUMN IF NOT EXISTS session_lifetime_hours INTEGER DEFAULT 8;
            ALTER TABLE tenants ADD COLUMN IF NOT EXISTS idle_timeout_mins INTEGER DEFAULT 0;
          `);

          // Proactively auto-migrate all existing tenant databases
          const tenantsRes = await client.query("SELECT db_name, db_user, db_host, db_port FROM tenants WHERE status = 'active'");
          for (const t of tenantsRes.rows) {
            try {
              const tHost = t.db_host || 'iochunt-db-default';
              const tPort = t.db_port || 5432;
              const tPool = new Pool({
                host: tHost,
                port: tPort,
                user: process.env.POSTGRES_USER || 'postgres',
                password: process.env.POSTGRES_PASSWORD || '',
                database: t.db_name,
                max: 1
              });
              await tPool.query(`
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
                ALTER TABLE machines ADD COLUMN IF NOT EXISTS agent_version VARCHAR(32) DEFAULT '';
                ALTER TABLE agent_keys ADD COLUMN IF NOT EXISTS pending_key_hash VARCHAR(64) DEFAULT NULL;
                ALTER TABLE agent_keys ADD COLUMN IF NOT EXISTS pending_key_prefix VARCHAR(16) DEFAULT NULL;
                ALTER TABLE agent_keys ADD COLUMN IF NOT EXISTS pending_key_expires_at BIGINT DEFAULT NULL;
                ALTER TABLE agent_keys ADD COLUMN IF NOT EXISTS last_rotated_at BIGINT DEFAULT NULL;
                CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_keys_pending_hash ON agent_keys (pending_key_hash) WHERE pending_key_hash IS NOT NULL;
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
                CREATE TABLE IF NOT EXISTS threat_retrohunt_matches (
                  id BIGSERIAL PRIMARY KEY,
                  ts TIMESTAMP NOT NULL,
                  source_type VARCHAR(50) DEFAULT 'firewall',
                  aggregator_name VARCHAR(255) DEFAULT 'syslog',
                  endpoint VARCHAR(255) NOT NULL,
                  src_ip VARCHAR(100),
                  dst_ip VARCHAR(100),
                  indicator VARCHAR(255) NOT NULL,
                  indicator_type VARCHAR(20) NOT NULL,
                  malware_family VARCHAR(255) DEFAULT 'Malicious C2',
                  source_feed VARCHAR(100) DEFAULT 'ThreatFox',
                  confidence_level INTEGER DEFAULT 100,
                  severity VARCHAR(50) DEFAULT 'critical',
                  details TEXT,
                  discovered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                  CONSTRAINT unique_retrohunt_match UNIQUE (ts, endpoint, indicator)
                );
                CREATE INDEX IF NOT EXISTS idx_retrohunt_ts ON threat_retrohunt_matches (ts DESC);
                CREATE INDEX IF NOT EXISTS idx_retrohunt_indicator ON threat_retrohunt_matches (indicator);
                CREATE INDEX IF NOT EXISTS idx_retrohunt_endpoint ON threat_retrohunt_matches (endpoint);
                ALTER TABLE events ADD COLUMN IF NOT EXISTS pid INTEGER DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS ppid INTEGER DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS user_name VARCHAR(128) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS process_name VARCHAR(255) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS parent_name VARCHAR(255) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS exe_path VARCHAR(512) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS cmdline VARCHAR(512) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS sha256 VARCHAR(64) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS signer VARCHAR(255) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS src_ip VARCHAR(64) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS src_port INTEGER DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS dst_ip VARCHAR(64) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS dst_port INTEGER DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS protocol VARCHAR(16) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS domain VARCHAR(255) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS file_path VARCHAR(512) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS action_taken VARCHAR(64) DEFAULT NULL;
                ALTER TABLE events ADD COLUMN IF NOT EXISTS os_name VARCHAR(32) DEFAULT NULL;
                CREATE INDEX IF NOT EXISTS idx_events_sha256 ON events (sha256) WHERE sha256 IS NOT NULL;
                CREATE INDEX IF NOT EXISTS idx_events_dst_ip ON events (dst_ip) WHERE dst_ip IS NOT NULL;
                CREATE INDEX IF NOT EXISTS idx_events_domain ON events (domain) WHERE domain IS NOT NULL;
                CREATE INDEX IF NOT EXISTS idx_events_user_name ON events (user_name) WHERE user_name IS NOT NULL;
                UPDATE events SET severity = 'medium' WHERE (tag ILIKE '%BEHAVIORAL-IOC%' OR tag ILIKE '%BEHAVIORAL%' OR message ILIKE '%BEHAVIORAL-IOC%') AND LOWER(severity) != 'medium';
                GRANT ALL ON ALL TABLES IN SCHEMA public TO "${t.db_user}";
                GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${t.db_user}";
              `);
              await tPool.end().catch(() => {});
              console.log(`[DB] Auto-migrated tenant database: ${t.db_name}`);
            } catch (tErr) {
              console.warn(`[DB] Tenant ${t.db_name} migration note:`, tErr.message);
            }
          }
        } catch (_) {}

        // Instance Configuration Initialization
        const envDeployment = process.env.DEPLOYMENT_MODE || 'onprem';
        const isCentral = (process.env.INSTANCE_MODE || '').toLowerCase() !== 'aggregator' && process.env.IS_CENTRAL_SERVER !== 'false';
        const instanceMode = isCentral ? 'central_server' : 'aggregator';
        const instanceName = isCentral ? 'IOC Hunt Central Command Hub' : (process.env.INSTANCE_NAME || 'Branch Aggregator');

        await client.query(`
          INSERT INTO instance_config (id, instance_mode, deployment_mode, instance_name, setup_complete)
          VALUES (1, $1, $2, $3, TRUE)
          ON CONFLICT (id) DO UPDATE SET
            instance_mode = EXCLUDED.instance_mode,
            instance_name = EXCLUDED.instance_name,
            setup_complete = TRUE
        `, [instanceMode, envDeployment, instanceName]);

        const cryptoHelper = require('../utils/cryptoHelper');

        if (isCentral) {
          // Default Central Super Administrator Seeding (admin / admin with mandatory password change)
          const userRes = await client.query("SELECT * FROM users WHERE role='ADMIN'");
          if (userRes.rows.length === 0) {
            const { hash, salt } = await cryptoHelper.hashPassword('admin');
            const createdAt = Math.floor(Date.now() / 1000);
            await client.query(
              "INSERT INTO users (username, password_hash, salt, role, force_password_change, created_at) VALUES ('admin', $1, $2, 'ADMIN', 1, $3)",
              [hash, salt, createdAt]
            );
            console.log('[DB] Default Central Admin initialized (admin / admin).');
          } else {
            console.log('[DB] Central Admin already exists. Skipping default seeding.');
          }
        } else {
          // Branch Aggregator Administrator Seeding
          const branchName = process.env.AGGREGATOR_NAME || process.env.INSTANCE_NAME || 'aggregator';
          const defaultUsername = 'admin'; // Changed to standard admin
          const userRes = await client.query("SELECT * FROM users WHERE role='AGGREGATOR_ADMIN'");
          if (userRes.rows.length === 0) {
            const { hash, salt } = await cryptoHelper.hashPassword('admin');
            const createdAt = Math.floor(Date.now() / 1000);
            await client.query(
              "INSERT INTO users (username, password_hash, salt, role, aggregator_name, force_password_change, created_at) VALUES ($1, $2, $3, 'AGGREGATOR_ADMIN', $4, 1, $5)",
              [defaultUsername, hash, salt, branchName, createdAt]
            );
            console.log(`[DB] Default Branch Admin initialized (${defaultUsername} / admin).`);
          }
        }

        console.log('[DB] Control Plane Database Tables Initialized Successfully.');

        // Generate Aggregator Agent API Key if in Aggregator mode or On-Premise Central Server
        if (!isCentral || envDeployment === 'onprem') {
          const crypto = require('crypto');
          const hash = (data) => crypto.createHash('sha256').update(data).digest('hex');
          // Initialize Global Settings
          const settingsRes = await client.query('SELECT agent_api_key_hash, agent_api_key_plain FROM settings WHERE id = 1');
          if (settingsRes.rows.length > 0) {
            if (!settingsRes.rows[0].agent_api_key_hash || !settingsRes.rows[0].agent_api_key_plain) {
              // Generate default API key on first run or if plain key is missing from a migration
              const defaultPlain = crypto.randomBytes(16).toString('base64url');
              const defaultHash = hash(defaultPlain);
              await client.query(
                'UPDATE settings SET agent_api_key_hash = $1, agent_api_key_plain = $2 WHERE id = 1',
                [defaultHash, defaultPlain]
              );
              console.log(`[Bootstrap] Generated new Aggregator Agent API Key.`);
            }
          }
        }

        // Initialize the Tenant DB Manager with this control plane pool
        const tenantDbManager = require('./tenantDbManager');
        tenantDbManager.init(pool);
        console.log('[DB] Tenant Database Pool Manager initialized.');
      } finally {
        client.release();
      }
      return;
    } catch (error) {
      console.error(`[DB] Connection attempt ${attempt}/${retries} failed:`, error.message);
      if (attempt < retries) {
        console.log(`[DB] Retrying in ${delay / 1000}s...`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      } else {
        console.error('[DB-FATAL] All PostgreSQL connection attempts failed. Exiting.');
        throw error;
      }
    }
  }
};

/**
 * Standard query execution helper
 */
const query = async (text, params = []) => {
  return pool.query(text, params);
};

module.exports = {
  pool,
  query,
  connect: () => pool.connect(),
  initDB,
  getTableSchemaSQL
};
