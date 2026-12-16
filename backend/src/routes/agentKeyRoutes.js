// ════════════════════════════════════════════════════════════════
// IOC Hunt — Agent Key Management Routes
// ════════════════════════════════════════════════════════════════

const express = require('express');
const router = express.Router();
const agentKeyController = require('../controllers/agentKeyController');
const { requireSession, requireAdmin, requireStepUpMfa } = require('../middlewares/authMiddleware');

// All agent key management routes require active admin web session
router.use(requireSession, requireAdmin);

// Step-up MFA ("Sudo Mode") status & verification
router.get('/step-up/status', agentKeyController.getStepUpStatus);
router.post('/step-up/verify', agentKeyController.verifyStepUp);

// Bulk generate keys (always requires fresh MFA)
router.post('/generate', requireStepUpMfa({ alwaysPrompt: true }), agentKeyController.generateKeys);

// Email generated keys CSV securely via SMTP
router.post('/email-keys', agentKeyController.emailKeys);

// List keys and fleet metrics
router.get('/', agentKeyController.listKeys);

// Bulk action on multiple keys (always requires fresh MFA)
router.post('/bulk-action', requireStepUpMfa({ alwaysPrompt: true }), agentKeyController.bulkAction);

// Initiate / cancel dual-key rotation ("New Token")
router.post('/:id/rotate', requireStepUpMfa(), agentKeyController.rotateKey);
router.post('/:id/cancel-rotation', requireStepUpMfa(), agentKeyController.cancelRotation);

// Revoke a specific key
router.post('/:id/revoke', requireStepUpMfa(), agentKeyController.revokeKey);

// Reset a key (clear machine binding)
router.post('/:id/reset', requireStepUpMfa(), agentKeyController.resetKey);

// Delete a key permanently
router.delete('/:id', requireStepUpMfa(), agentKeyController.deleteKey);

module.exports = router;
