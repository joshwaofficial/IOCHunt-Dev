const { getRedisClient } = require('../config/redisClient');

const STREAM_MAXLEN = parseInt(process.env.REDIS_STREAM_MAXLEN || '100000', 10);

/**
 * Publishes parsed events into a Redis Stream for bulk processing.
 * Bounds stream length with approximate MAXLEN to prevent unbounded memory growth.
 *
 * @param {string} streamKey - The Redis stream key (e.g., 'ingest:syslog' or 'ingest:agent')
 * @param {string} tenantId - The tenant's logical database ID
 * @param {Array<Object>} events - Array of parsed event objects
 */
async function publishToStream(streamKey, tenantId, events) {
  if (!events || events.length === 0) return;

  // Create a pipeline to batch XADD commands
  const redis = getRedisClient();
  const pipeline = redis.pipeline();

  for (const event of events) {
    // Stringify the payload and associate it with the tenantId
    const payload = JSON.stringify(event);
    pipeline.xadd(streamKey, 'MAXLEN', '~', STREAM_MAXLEN, '*', 'tenant_id', tenantId, 'payload', payload);
  }

  const results = await pipeline.exec();
  if (Array.isArray(results)) {
    const failed = results.find(([err]) => err);
    if (failed) {
      throw failed[0];
    }
  }
}

module.exports = {
  get redis() { return getRedisClient(); },
  publishToStream
};
