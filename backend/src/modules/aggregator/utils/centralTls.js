// ════════════════════════════════════════════════════════════════
// IOC Hunt — Aggregator Central Server TLS & API Key Helpers
// ════════════════════════════════════════════════════════════════

const fs = require('fs');
const https = require('https');
const { encryptText, decryptText } = require('../../../utils/cryptoHelper');

let insecureWarningLogged = false;

/**
 * Builds an HTTPS agent for Aggregator -> Central Server communication.
 * - If CENTRAL_CA_CERT_PATH points to a readable PEM file: enforces strict TLS against that CA.
 * - If ALLOW_INSECURE_CENTRAL_TLS === 'false': enforces strict TLS against system CAs.
 * - Otherwise: falls back to rejectUnauthorized: false (for self-signed LAN certs) and logs a one-time warning.
 */
function createCentralHttpsAgent() {
  const caPath = process.env.CENTRAL_CA_CERT_PATH;
  if (caPath && fs.existsSync(caPath)) {
    try {
      const ca = fs.readFileSync(caPath);
      return new https.Agent({ ca, rejectUnauthorized: true });
    } catch (err) {
      console.error(`[AggregatorTLS] Failed to load CENTRAL_CA_CERT_PATH (${caPath}):`, err.message);
    }
  }

  if (process.env.ALLOW_INSECURE_CENTRAL_TLS === 'false') {
    return new https.Agent({ rejectUnauthorized: true });
  }

  if (!insecureWarningLogged) {
    insecureWarningLogged = true;
    console.warn('[AggregatorTLS] Warning: rejectUnauthorized=false active for Central Server sync. Set CENTRAL_CA_CERT_PATH or ALLOW_INSECURE_CENTRAL_TLS=false in production.');
  }
  return new https.Agent({ rejectUnauthorized: false });
}

/**
 * Encrypts the Central Server API key with AES-256-GCM before storing in settings.
 */
function encryptCentralKey(plainKey) {
  if (!plainKey || typeof plainKey !== 'string') return '';
  if (plainKey.startsWith('v1:')) return plainKey;
  return encryptText(plainKey);
}

/**
 * Decrypts the Central Server API key. Backwards-compatible with legacy plaintext values.
 */
function decryptCentralKey(storedKey) {
  if (!storedKey || typeof storedKey !== 'string') return '';
  if (!storedKey.startsWith('v1:')) return storedKey;
  try {
    return decryptText(storedKey);
  } catch (err) {
    console.error('[AggregatorTLS] Failed to decrypt central_api_key:', err.message);
    return '';
  }
}

module.exports = {
  createCentralHttpsAgent,
  encryptCentralKey,
  decryptCentralKey
};
