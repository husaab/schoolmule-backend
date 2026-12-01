// routes/assistant.routes.js
//
// Muley, the in-product assistant. Mounted at /api/assistant after the token
// check and the parent gate, and ahead of resolveSchoolYear (the controller
// resolves the year itself: see yearOf there).
//
//   settings        any signed-in account: is Muley on for me?
//   turns           one message in, a stream of JSON lines out
//   conversations   the caller's own, in their current view
//   actions         apply, undo or dismiss a change Muley prepared
//   platform/...    the platform owner switches a school on, and reads
//                   every school's conversations
//
// Students never reach this router (the student fence), and an admin "view
// as" preview is refused: see middleware/requireAssistant.js.
const express = require('express');
const router = express.Router();
const requireAssistant = require('../middleware/requireAssistant');
const requireNotice = require('../middleware/requireNotice');
const requirePlatformOwner = require('../middleware/requirePlatformOwner');
const { requireFullAdmin } = require('../middleware/access');
const { createGlobalLimiter } = require('../middleware/globalRateLimit');
const assistant = require('../controllers/assistant.controller');
const config = require('../services/assistant/config');

// A person sends a message every few seconds at most: this stops a loop.
const turnLimiter = createGlobalLimiter({ windowMs: 60_000, max: config.turnsPerMinute() });

router.get('/settings', assistant.getSettings);
router.post('/notice', requireAssistant, assistant.acceptNotice);

router.post('/turns', requireAssistant, requireNotice, turnLimiter, assistant.startTurn);

router.get('/conversations', requireAssistant, assistant.listConversations);
router.get('/conversations/:conversationId', requireAssistant, assistant.getConversation);
router.patch('/conversations/:conversationId', requireAssistant, assistant.renameConversation);
router.delete('/conversations/:conversationId', requireAssistant, assistant.deleteConversation);

// A change Muley prepared: only the person it was shown to may apply, undo or dismiss it.
router.post('/attachments', requireAssistant, requireNotice, assistant.receiveAttachment, assistant.uploadAttachment);
router.post('/transcribe', requireAssistant, requireNotice, turnLimiter, assistant.receiveAudio, assistant.transcribeAudio);
router.get('/actions/:actionId', requireAssistant, assistant.getAction);
router.post('/actions/:actionId/apply', requireAssistant, assistant.applyAction);
router.post('/actions/:actionId/undo', requireAssistant, assistant.undoAction);
router.post('/actions/:actionId/dismiss', requireAssistant, assistant.dismissAction);

// The school's log of changes prepared through Muley: full admins, whether or not Muley is on now.
router.get('/log', requireFullAdmin, assistant.getSchoolLog);
router.get('/platform/settings', requirePlatformOwner, assistant.listSchoolSettings);
router.get('/platform/settings/:school', requirePlatformOwner, assistant.getSchoolSettings);
router.put('/platform/settings/:school', requirePlatformOwner, assistant.saveSchoolSettings);
// Every school's conversations, and any one as the person saw it (each reading is audited).
router.get('/platform/conversations', requirePlatformOwner, assistant.listAllConversations);
router.get('/platform/conversations/:conversationId', requirePlatformOwner, assistant.getAnyConversation);

module.exports = router;
