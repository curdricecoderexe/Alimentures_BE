const express = require('express');
const router = express.Router();
const verifyToken = require('../middlewares/verifyToken');
const isAdmin = require('../middlewares/isAdmin');
const c = require('../controllers/securityController');

// Admin → Blue Team console. Admin only, every route.
router.use(verifyToken, isAdmin);

router.get('/overview', c.overview);
router.get('/events', c.events);
router.get('/requests', c.requests);
router.get('/ips', c.ips);
router.get('/ips/:ip', c.ipDetail);
router.get('/alerts', c.alerts);
router.patch('/alerts/:id', c.updateAlert);
router.get('/blocklist', c.blocklist);
router.post('/blocklist', c.blockIp);
router.delete('/blocklist/:id', c.unblockIp);
router.get('/lockouts', c.lockouts);
router.delete('/lockouts/:id', c.clearLockout);
router.get('/audit', c.audit);
router.get('/privileged', c.privileged);
router.post('/sessions/:uid/revoke', c.revokeSessions);
router.get('/rules', c.rules);

module.exports = router;
