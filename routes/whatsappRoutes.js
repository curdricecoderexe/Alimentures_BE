'use strict';

const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/whatsappController');
const verifyToken = require('../middlewares/verifyToken');
const isAdmin = require('../middlewares/isAdmin');
const isStaff = require('../middlewares/isStaff');
const { writeLimiter } = require('../middlewares/rateLimiters');

// Meta → us. index.js mounts express.raw() for POST so the signature can be checked.
router.get('/webhook', ctrl.verifyWebhook);
router.post('/webhook', ctrl.receiveWebhook);

// Admin → WhatsApp page. Viewing + inbox: staff and admin. Changing settings,
// templates and campaigns: admin only.
const staff = [verifyToken, isStaff];
const adminOnly = [verifyToken, isAdmin];

router.get('/admin/overview', ...staff, ctrl.overview);
router.get('/admin/stats', ...staff, ctrl.stats);
router.get('/admin/conversations', ...staff, ctrl.listConversations);
router.get('/admin/conversations/:waId', ...staff, ctrl.getConversation);
router.post('/admin/conversations/:waId/messages', ...staff, writeLimiter, ctrl.reply);
router.post('/admin/conversations/:waId/template', ...staff, writeLimiter, ctrl.sendTemplate);
router.post('/admin/conversations/:waId/takeover', ...staff, writeLimiter, ctrl.takeOver);
router.post('/admin/conversations/:waId/resolve', ...staff, writeLimiter, ctrl.resolve);
router.post('/admin/conversations/:waId/read', ...staff, ctrl.markRead);
router.get('/admin/media/:mediaId', ...staff, ctrl.media);
router.get('/admin/templates', ...staff, ctrl.templates);
router.get('/admin/template-options', ...staff, ctrl.templateOptions);
router.post('/admin/templates', ...adminOnly, writeLimiter, ctrl.createTemplate);
router.delete('/admin/templates/:name', ...adminOnly, writeLimiter, ctrl.deleteTemplate);

router.get('/admin/campaigns', ...staff, ctrl.listCampaigns);
router.post('/admin/campaigns/audience', ...adminOnly, ctrl.campaignAudience);
router.post('/admin/campaigns/test', ...adminOnly, writeLimiter, ctrl.campaignTest);
router.post('/admin/campaigns', ...adminOnly, writeLimiter, ctrl.createCampaign);
router.get('/admin/campaigns/:id', ...staff, ctrl.getCampaign);
router.post('/admin/campaigns/:id/cancel', ...adminOnly, writeLimiter, ctrl.cancelCampaign);
router.post('/admin/campaigns/:id/resume', ...adminOnly, writeLimiter, ctrl.resumeCampaign);

router.get('/admin/flow', ...staff, ctrl.getFlow);
router.put('/admin/flow', ...adminOnly, writeLimiter, ctrl.updateFlow);

router.get('/admin/settings', ...staff, ctrl.getSettings);
router.put('/admin/settings', ...adminOnly, writeLimiter, ctrl.updateSettings);
router.post('/admin/test-message', ...adminOnly, writeLimiter, ctrl.testMessage);
router.post('/admin/subscribe', ...adminOnly, writeLimiter, ctrl.subscribeApp);

module.exports = router;
