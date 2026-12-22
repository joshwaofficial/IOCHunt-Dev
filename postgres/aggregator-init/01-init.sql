-- ════════════════════════════════════════════════════════════════
-- IOC Hunt — Branch Aggregator PostgreSQL Initialization
-- ════════════════════════════════════════════════════════════════
-- Minimal isolated database init for Aggregator nodes only.
-- Intentionally excludes central SaaS control-plane tables
-- (tenants, super_admins, super_sessions, syslog_port_map)
-- and hardcoded default credentials.
-- Application schema tables are created automatically by db.initDB().
-- ════════════════════════════════════════════════════════════════

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
