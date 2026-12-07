// Re-export securityLogger so controllers requiring ../services/auditLogService resolve cleanly
module.exports = require('../utils/securityLogger');
