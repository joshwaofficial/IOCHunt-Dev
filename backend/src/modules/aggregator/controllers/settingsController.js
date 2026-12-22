const { getDbForRequest, getAggregatorPool } = require('../../../config/aggregatorDbManager');
const db = require('../../../config/db');
const axios = require('axios');
const { isValidSafeUrl, parseSafeInt, isString } = require('../../../utils/inputValidator');
const { createCentralHttpsAgent, encryptCentralKey, decryptCentralKey } = require('../utils/centralTls');

const getSettings = async (req, res) => {
  try {
    const pool = getDbForRequest(req);
    await pool.query(`
      ALTER TABLE settings ADD COLUMN IF NOT EXISTS retention_events_days INTEGER DEFAULT 30;
      ALTER TABLE settings ADD COLUMN IF NOT EXISTS retention_fw_days INTEGER DEFAULT 30;
      ALTER TABLE settings ADD COLUMN IF NOT EXISTS last_cleanup_at TIMESTAMP;
      ALTER TABLE settings ADD COLUMN IF NOT EXISTS last_cleanup_count INTEGER DEFAULT 0;
      ALTER TABLE settings ADD COLUMN IF NOT EXISTS last_sync_at TIMESTAMP;
    `).catch(() => {});

    const result = await pool.query(
      'SELECT central_server_url, updated_at, last_sync_at, local_retention_days, retention_events_days, retention_fw_days, last_cleanup_at, last_cleanup_count FROM settings LIMIT 1'
    );
    const settings = result.rows.length > 0 ? result.rows[0] : null;
    
    let stats = {
      events_forwarded: 0,
      last_sync: null,
      status: 'Offline'
    };

    if (settings && settings.central_server_url) {
      // Get total forwarded events count
      const eventCount = await pool.query('SELECT COUNT(*) FROM events WHERE is_forwarded = TRUE');
      stats.events_forwarded = parseInt(eventCount.rows[0]?.count || 0, 10);
      stats.last_sync = settings.last_sync_at || null;
      stats.status = 'Active';
    }

    res.json({ 
      central_server_url: settings?.central_server_url || '',
      last_sync_at: settings?.last_sync_at || null,
      local_retention_days: settings?.local_retention_days || 30,
      retention_events_days: settings?.retention_events_days || settings?.local_retention_days || 30,
      retention_fw_days: settings?.retention_fw_days || 30,
      last_cleanup_at: settings?.last_cleanup_at || null,
      last_cleanup_count: settings?.last_cleanup_count || 0,
      stats
    });
  } catch (error) {
    console.error('[Settings] Get error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

const pairCentral = async (req, res) => {
  try {
    const { url, pairing_code } = req.body;
    if (!isString(url, 1, 2048) || !isString(pairing_code, 1, 64)) {
      return res.status(400).json({ error: 'URL and pairing code are required strings' });
    }

    if (!isValidSafeUrl(url)) {
      return res.status(400).json({ error: 'Invalid or prohibited central server URL' });
    }

    // Ensure URL is clean
    const cleanUrl = url.trim().replace(/\/$/, '');
    const aggregatorName = req.session?.aggregator_name || req.user?.aggregator_name || process.env.AGGREGATOR_NAME || process.env.TENANT_ID || 'branch-1';
    const pool = getDbForRequest(req);

    // Call Central Server to exchange code for API Key
    const response = await axios.post(`${cleanUrl}/api/aggregators/pair`, {
      pairing_code: pairing_code.trim(),
      aggregator_name: aggregatorName
    }, { httpsAgent: createCentralHttpsAgent() });

    if (response.data && response.data.api_key) {
      const encryptedKey = encryptCentralKey(response.data.api_key);
      
      // Upsert encrypted API key into aggregator database settings table
      const existing = await pool.query('SELECT id FROM settings LIMIT 1');
      if (existing.rows.length > 0) {
        await pool.query(
          'UPDATE settings SET central_server_url = $1, central_api_key = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3',
          [cleanUrl, encryptedKey, existing.rows[0].id]
        );
      } else {
        await pool.query(
          'INSERT INTO settings (central_server_url, central_api_key) VALUES ($1, $2)',
          [cleanUrl, encryptedKey]
        );
      }

      res.json({ success: true, message: 'Successfully paired to Central Server!' });
    } else {
      res.status(400).json({ error: 'Invalid response from Central Server' });
    }
  } catch (error) {
    console.error('[Settings] Pairing error:', error.response?.data || error.message);
    res.status(400).json({ error: error.response?.data?.error || 'Failed to connect to Central Server' });
  }
};

const disconnectCentral = async (req, res) => {
  try {
    const pool = getDbForRequest(req);
    const currentRes = await pool.query('SELECT central_server_url, central_api_key FROM settings LIMIT 1');
    const current = currentRes.rows[0];

    // Best-effort notification to Central Server so it marks this aggregator disconnected/pending
    const plainCentralKey = decryptCentralKey(current?.central_api_key);
    if (current?.central_server_url && plainCentralKey) {
      const cleanUrl = current.central_server_url.trim().replace(/\/$/, '');
      try {
        await axios.post(`${cleanUrl}/api/aggregators/disconnect`, {}, {
          headers: { 'x-aggregator-key': plainCentralKey },
          httpsAgent: createCentralHttpsAgent(),
          timeout: 8000
        });
      } catch (e) {
        console.warn('[Settings] Failed to notify Central Server on disconnect:', e.response?.data || e.message);
      }
    }

    await pool.query('UPDATE settings SET central_server_url = NULL, central_api_key = NULL, last_sync_at = NULL');

    res.json({ success: true, message: 'Disconnected from Central Server' });
  } catch (error) {
    console.error('[Settings] Disconnect error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

const updateRetention = async (req, res) => {
  try {
    const { local_retention_days, retention_events_days, retention_fw_days } = req.body || {};
    const days = local_retention_days ? parseSafeInt(local_retention_days, null, 1, 3650) : null;
    const evDays = retention_events_days ? parseSafeInt(retention_events_days, null, 1, 3650) : null;
    const fwDays = retention_fw_days ? parseSafeInt(retention_fw_days, null, 1, 3650) : null;

    if (days === null && evDays === null && fwDays === null) {
      return res.status(400).json({ error: 'Retention days must be an integer between 1 and 3650' });
    }

    const pool = getDbForRequest(req);
    await pool.query(`
      ALTER TABLE settings ADD COLUMN IF NOT EXISTS retention_events_days INTEGER DEFAULT 30;
      ALTER TABLE settings ADD COLUMN IF NOT EXISTS retention_fw_days INTEGER DEFAULT 30;
    `).catch(() => {});

    const existing = await pool.query('SELECT id, retention_events_days, retention_fw_days, local_retention_days FROM settings LIMIT 1');
    const finalEv = evDays !== null ? evDays : (existing.rows[0]?.retention_events_days ?? 30);
    const finalFw = fwDays !== null ? fwDays : (existing.rows[0]?.retention_fw_days ?? 30);
    const finalGen = days !== null ? days : finalEv;

    if (existing.rows.length > 0) {
      await pool.query(
        'UPDATE settings SET local_retention_days = $1, retention_events_days = $2, retention_fw_days = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $4',
        [finalGen, finalEv, finalFw, existing.rows[0].id]
      );
    } else {
      await pool.query(
        'INSERT INTO settings (local_retention_days, retention_events_days, retention_fw_days, updated_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)',
        [finalGen, finalEv, finalFw]
      );
    }
    res.json({
      success: true,
      local_retention_days: finalGen,
      retention_events_days: finalEv,
      retention_fw_days: finalFw,
      message: 'Retention policy updated successfully'
    });
  } catch (error) {
    console.error('[Settings] Update retention error:', error);
    res.status(500).json({ error: 'Failed to update retention policy' });
  }
};

module.exports = {
  getSettings,
  pairCentral,
  disconnectCentral,
  updateRetention
};
