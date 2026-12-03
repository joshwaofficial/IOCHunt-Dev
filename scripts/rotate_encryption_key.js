#!/usr/bin/env node
/**
 * Safe one-time ENCRYPTION_KEY rotation script.
 * Decrypts all stored secrets with OLD_ENCRYPTION_KEY and re-encrypts with NEW_ENCRYPTION_KEY:
 *   1. Control plane `tenants` (db_password_encrypted, api_key_encrypted)
 *   2. Control plane & every tenant DB `settings.threat_intel_config` (encryptedApiKey)
 *   3. Control plane & every tenant DB `smtp_config.password`
 *
 * Usage (run inside the running app container or with DATABASE_URL set):
 *   OLD_ENCRYPTION_KEY="<old>" NEW_ENCRYPTION_KEY="<new>" node scripts/rotate_encryption_key.js
 */

const crypto = require('crypto');
const { Pool } = require('pg');

function parseKey(keyHex, label) {
  if (!keyHex || typeof keyHex !== 'string') {
    throw new Error(`${label} is required.`);
  }
  const trimmed = keyHex.trim();
  if (/^[a-f0-9]{64}$/i.test(trimmed)) return Buffer.from(trimmed, 'hex');
  if (Buffer.byteLength(keyHex, 'utf8') === 32) return Buffer.from(keyHex, 'utf8');
  throw new Error(`${label} must be 64 hex chars (32 bytes).`);
}

function decryptCbc(val, keyBuf) {
  if (!val || typeof val !== 'string' || !val.includes(':')) return val;
  const parts = val.split(':');
  const iv = Buffer.from(parts.shift(), 'hex');
  const encrypted = parts.join(':');
  const decipher = crypto.createDecipheriv('aes-256-cbc', keyBuf, iv);
  let out = decipher.update(encrypted, 'hex', 'utf8');
  out += decipher.final('utf8');
  return out;
}

function encryptCbc(plain, keyBuf) {
  if (!plain) return plain;
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', keyBuf, iv);
  let out = cipher.update(plain, 'utf8', 'hex');
  out += cipher.final('hex');
  return iv.toString('hex') + ':' + out;
}

function decryptGcmOrCbc(val, keyBuf) {
  if (!val || typeof val !== 'string') return val;
  if (val.startsWith('v1:')) {
    const [, ivHex, tagHex, ctHex] = val.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]).toString('utf8');
  }
  if (/^[a-f0-9]{32}:[a-f0-9]+$/i.test(val)) {
    return decryptCbc(val, keyBuf);
  }
  return val;
}

function encryptGcm(plain, keyBuf) {
  if (!plain) return plain;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('hex'), cipher.getAuthTag().toString('hex'), enc.toString('hex')].join(':');
}

async function rotateAppDbSecrets(pool, oldKey, newKey, label) {
  let updated = 0;

  // 1. settings.threat_intel_config.encryptedApiKey
  try {
    const sRes = await pool.query('SELECT id, threat_intel_config FROM settings');
    for (const row of sRes.rows) {
      if (!row.threat_intel_config) continue;
      let cfg;
      try { cfg = typeof row.threat_intel_config === 'string' ? JSON.parse(row.threat_intel_config) : row.threat_intel_config; } catch (_) { continue; }
      if (cfg && cfg.encryptedApiKey) {
        const plain = decryptGcmOrCbc(cfg.encryptedApiKey, oldKey);
        cfg.encryptedApiKey = encryptGcm(plain, newKey);
        await pool.query('UPDATE settings SET threat_intel_config = $1 WHERE id = $2', [JSON.stringify(cfg), row.id]);
        updated++;
      }
    }
  } catch (e) {
    if (!e.message.includes('does not exist')) throw e;
  }

  // 2. smtp_config.password
  try {
    const mRes = await pool.query('SELECT id, password FROM smtp_config');
    for (const row of mRes.rows) {
      if (!row.password) continue;
      const plain = decryptGcmOrCbc(row.password, oldKey);
      const next = encryptGcm(plain, newKey);
      await pool.query('UPDATE smtp_config SET password = $1 WHERE id = $2', [next, row.id]);
      updated++;
    }
  } catch (e) {
    if (!e.message.includes('does not exist')) throw e;
  }

  console.log(`[RotateKey:${label}] Re-encrypted ${updated} app secret(s).`);
}

async function main() {
  const oldKey = parseKey(process.env.OLD_ENCRYPTION_KEY, 'OLD_ENCRYPTION_KEY');
  const newKey = parseKey(process.env.NEW_ENCRYPTION_KEY, 'NEW_ENCRYPTION_KEY');
  if (oldKey.equals(newKey)) {
    throw new Error('OLD_ENCRYPTION_KEY and NEW_ENCRYPTION_KEY must be different.');
  }

  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error('DATABASE_URL is required.');

  const parsedUrl = new URL(dbUrl);
  const controlPool = new Pool({ connectionString: dbUrl });

  try {
    await controlPool.query('BEGIN');

    // Rotate control plane app secrets (if any)
    await rotateAppDbSecrets(controlPool, oldKey, newKey, 'control_plane');

    // Rotate tenants table & collect tenant DBs
    const tenantConfigs = [];
    try {
      const tRes = await controlPool.query(
        'SELECT id, tenant_id, db_host, db_port, db_name, db_user, db_password_encrypted, api_key_encrypted FROM tenants'
      );
      for (const t of tRes.rows) {
        let plainDbPass = t.db_password_encrypted;
        let nextDbPass = t.db_password_encrypted;
        if (t.db_password_encrypted && t.db_password_encrypted.includes(':')) {
          plainDbPass = decryptCbc(t.db_password_encrypted, oldKey);
          nextDbPass = encryptCbc(plainDbPass, newKey);
        }

        let nextApiKey = t.api_key_encrypted;
        if (t.api_key_encrypted && t.api_key_encrypted.includes(':')) {
          const plainApi = decryptCbc(t.api_key_encrypted, oldKey);
          nextApiKey = encryptCbc(plainApi, newKey);
        }

        await controlPool.query(
          'UPDATE tenants SET db_password_encrypted = $1, api_key_encrypted = $2 WHERE id = $3',
          [nextDbPass, nextApiKey, t.id]
        );

        tenantConfigs.push({
          tenant_id: t.tenant_id,
          host: t.db_host || parsedUrl.hostname,
          port: t.db_port || parsedUrl.port || 5432,
          database: t.db_name,
          user: t.db_user,
          password: plainDbPass
        });
      }
      console.log(`[RotateKey:tenants] Re-encrypted ${tRes.rows.length} tenant record(s).`);
    } catch (e) {
      if (!e.message.includes('does not exist')) throw e;
    }

    // Rotate secrets inside each tenant DB
    for (const tc of tenantConfigs) {
      const tPool = new Pool({
        host: tc.host,
        port: tc.port,
        database: tc.database,
        user: tc.user,
        password: tc.password,
        max: 1
      });
      try {
        await tPool.query('BEGIN');
        await rotateAppDbSecrets(tPool, oldKey, newKey, tc.tenant_id);
        await tPool.query('COMMIT');
      } catch (tErr) {
        await tPool.query('ROLLBACK').catch(() => {});
        throw new Error(`Tenant ${tc.tenant_id} failed: ${tErr.message}`);
      } finally {
        await tPool.end().catch(() => {});
      }
    }

    await controlPool.query('COMMIT');
    console.log('ENCRYPTION_KEY_ROTATION_COMPLETE');
  } catch (err) {
    await controlPool.query('ROLLBACK').catch(() => {});
    console.error('[RotateKey] Rolled back due to error:', err.message);
    process.exitCode = 1;
  } finally {
    await controlPool.end().catch(() => {});
  }
}

main();
