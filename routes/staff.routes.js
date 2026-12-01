const express = require('express');
const router = express.Router();
const staffController = require('../controllers/staff.controller');
const { requirePermission } = require('../middleware/access');

// The directory is read by every role (the parent portal has one too) and is
// always the caller's own school; changing it is part of managing users.
const managesUsers = requirePermission('users');

// GET /api/staff - The school's directory
router.get('/', staffController.getStaffBySchool);

// GET /api/staff/settings - Who can see the directory (every role; before /:staffId)
router.get('/settings', staffController.getDirectorySettings);

// PUT /api/staff/settings - Families can see it, or staff only
router.put('/settings', managesUsers, staffController.updateDirectorySettings);

// GET /api/staff/accounts - Teacher and admin accounts, for linking (before /:staffId)
router.get('/accounts', managesUsers, staffController.getStaffAccounts);

// POST /api/staff/sync - Add and link many accounts at once
router.post('/sync', managesUsers, staffController.syncStaff);

// GET /api/staff/:staffId - One entry
router.get('/:staffId', staffController.getStaffById);

// POST /api/staff - Add an entry (typed in, or { userId } to follow an account)
router.post('/', managesUsers, staffController.createStaff);

// PATCH /api/staff/:staffId - Edit, link ({ userId }) or unlink ({ userId: null })
router.patch('/:staffId', managesUsers, staffController.updateStaff);

// DELETE /api/staff/:staffId - Remove an entry
router.delete('/:staffId', managesUsers, staffController.deleteStaff);

module.exports = router;
