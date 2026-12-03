const express = require('express');
const router = express.Router();
const threatHuntingController = require('../controllers/threatHuntingController');
const { requireSession, requireAdmin } = require('../middlewares/authMiddleware');

router.use(requireSession);

// Status and Threat Hunting Dashboard
router.get('/status', threatHuntingController.getStatus);
router.get('/matches', threatHuntingController.getMatches);
router.get('/indicators', threatHuntingController.getIndicators);

// Retroactive Threat Hunting & Blast Radius Analytics
router.post('/retrohunt', requireAdmin, threatHuntingController.runRetrohunt);
router.get('/retrohunt-matches', threatHuntingController.getRetrohuntMatches);
router.delete('/retrohunt-matches/:id', requireAdmin, threatHuntingController.deleteRetrohuntMatch);
router.get('/blast-radius', threatHuntingController.getBlastRadius);
router.get('/schedule', threatHuntingController.getSchedule);
router.post('/schedule', requireAdmin, threatHuntingController.saveSchedule);

// False Positive Suppression & Whitelist Management
router.get('/whitelist', threatHuntingController.getWhitelist);
router.post('/whitelist', requireAdmin, threatHuntingController.addToWhitelist);
router.delete('/whitelist/:id', requireAdmin, threatHuntingController.removeFromWhitelist);

// Administration & Ingestion Management
router.post('/config', requireAdmin, threatHuntingController.saveConfig);
router.post('/sync-now', requireAdmin, threatHuntingController.syncNow);

module.exports = router;
