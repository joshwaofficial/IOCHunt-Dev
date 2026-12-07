const express = require('express');
const router = express.Router();
const reportController = require('../controllers/reportController');
const { requireSession } = require('../middlewares/authMiddleware');

router.get('/generate', requireSession, reportController.generateReport);
router.get('/firewall', requireSession, reportController.generateFirewallReport);
router.get('/baseline', requireSession, reportController.generateBaseline);
router.get('/export-csv', requireSession, reportController.exportReportCsv);

module.exports = router;
