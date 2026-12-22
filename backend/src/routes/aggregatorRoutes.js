// ════════════════════════════════════════════════════════════════
// IOC Hunt — Aggregator Routes (Central Server Mode Only)
// ════════════════════════════════════════════════════════════════

const express = require('express');
const router = express.Router();
const aggregatorController = require('../controllers/aggregatorController');
const { requireSession, requireAdmin } = require('../middlewares/authMiddleware');
const { aggregatorPairLimiter } = require('../middlewares/rateLimiters');

// Admin creating a new aggregator (with separate database)
router.post('/', requireSession, requireAdmin, aggregatorController.createAggregator);

// Admin generating pairing code for an aggregator
router.post('/generate-code', requireSession, requireAdmin, aggregatorController.generateCode);

// Aggregator node consuming pairing code (public/unauthenticated endpoint)
router.post('/pair', aggregatorPairLimiter, aggregatorController.pair);

// Aggregator node disconnecting itself (authenticated via x-aggregator-key)
router.post('/disconnect', aggregatorPairLimiter, aggregatorController.disconnectAggregator);


// Admin listing aggregators & health
router.get('/', requireSession, requireAdmin, aggregatorController.getAggregators);

// View logs for a specific aggregator (Admin only)
router.get('/:id/logs', requireSession, requireAdmin, aggregatorController.getAggregatorLogs);

// Admin deleting aggregator
router.delete('/:id', requireSession, requireAdmin, aggregatorController.deleteAggregator);

module.exports = router;
