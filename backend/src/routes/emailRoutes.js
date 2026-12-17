const express = require('express');
const router = express.Router();
const emailController = require('../controllers/emailController');
const { requireSession, requireAdmin } = require('../middlewares/authMiddleware');
const { requireCentralServer } = require('../middlewares/modeGuard');

router.use(requireCentralServer);
router.use(requireSession);

// SMTP Configuration (admin only)
router.get('/config', requireAdmin, emailController.getSmtpConfig);
router.post('/config', requireAdmin, emailController.updateSmtpConfig);
router.patch('/config/enabled', requireAdmin, emailController.toggleSmtpEnabled);
router.post('/test', requireAdmin, emailController.testSmtp);

// Email Schedules (Admin only)
router.get('/preview-pdf', requireAdmin, emailController.previewPdf);
router.get('/schedules/:id/preview-pdf', requireAdmin, emailController.previewSchedulePdf);
router.get('/schedules', requireAdmin, emailController.getSchedules);
router.post('/schedules', requireAdmin, emailController.createSchedule);
router.patch('/schedules/:id', requireAdmin, emailController.updateSchedule);
router.delete('/schedules/:id', requireAdmin, emailController.deleteSchedule);
router.post('/schedules/:id/run', requireAdmin, emailController.runSchedule);

module.exports = router;
