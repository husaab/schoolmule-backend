// Observe → Schools: every school on SchoolMule, its place on the public
// /signup directory, its uploaded logo and its administrators. Owner-only
// (mounted behind requirePlatformOwner). Each change is written to that
// school's audit_log; audit rows never carry an email address.
const db = require('../config/database');
const logger = require('../logger');
const bridgeQ = require('../queries/plannerBridge.queries');
const audit = require('../services/audit/auditLog');
const schools = require('../services/schools/schools');
const logos = require('../services/schools/logo');
const admins = require('../services/schools/admins');
const { signupActivity } = require('../services/schools/signupActivity');

const mediaSettings = require('../services/media/settings');
const { MediaError } = require('../services/media/common');
const creditAuthority = require('../services/secondary/creditAuthority');
const { SecondaryError } = require('../services/secondary/settings');

const { billingOn } = require('../services/billing/rules');
const { BillingError, ofStripe } = require('../services/billing/refusals');
const { clientFromEnv, StripeError, WrongAccountError } = require('../services/billing/stripe');
const { bareError } = require('../utils/bareError');
const ownerActions = require('../services/billing/ownerActions');
const agreedActions = require('../services/billing/agreedActions');
const { addTax } = require('../services/billing/tax');

const { SchoolError } = schools;

const fail = (res, err, what) => {
  if (err instanceof SchoolError || err instanceof MediaError || err instanceof BillingError || err instanceof SecondaryError) {
    return res.status(err.status).json({ status: 'failed', code: err.code, message: err.message });
  }
  if (err instanceof WrongAccountError) {
    return res.status(503).json({ status: 'failed', code: 'WRONG_ACCOUNT', message: "Stripe doesn't know this school's customer, so nothing was changed. Check that the key is for the right account and mode." });
  }
  if (err instanceof StripeError) {
    logger.error({ err: bareError(err) }, `Observe schools: ${what} failed`);
    const said = ofStripe(err);
    const message = said.code === 'STRIPE_UNAVAILABLE' ? "Stripe didn't answer, so nothing was changed. Try again in a minute."
      : said.code === 'OUTCOME_UNKNOWN' ? "Stripe didn't answer, so it isn't certain what it changed. Reload, and do it again if it isn't there."
        : `Stripe refused that${err.code ? ` (${err.code})` : ''}, and nothing was changed.`;
    return res.status(said.status).json({ status: 'failed', code: said.code, message });
  }
  logger.error({ err }, `Observe schools: ${what} failed`);
  return res.status(500).json({ status: 'failed', message: `Could not ${what}. Try again.` });
};

// The page can do without Stripe's figures, and doesn't wait long for them.
const withTax = (list) => addTax(list, clientFromEnv({ timeoutMs: 6_000 }));

const record = (req, school, action, summary, extra = {}) => audit.record({
  school,
  action,
  entityType: 'school',
  summary,
  source: 'ui',
  actorUserId: req.user?.userId ?? null,
  actorView: req.user?.role ?? null,
  requestId: req.id ? String(req.id) : null,
  ...extra,
});

// GET /api/observe/schools
const listSchools = async (req, res) => {
  try {
    const [list, media, highSchool] = await Promise.all([schools.listSchools(), mediaSettings.forObserve(), creditAuthority.forObserve()]);
    await withTax(list);
    // null until media_library_migration.sql is applied: the page leaves the section out.
    return res.json({ status: 'success', data: list.map((s) => ({ ...s, mediaLibrary: media && (media.get(s.code) ?? mediaSettings.OBSERVE_OFF), highSchool: highSchool?.get(s.code) ?? null })) });
  } catch (err) {
    return fail(res, err, 'load the schools');
  }
};

// PATCH /api/observe/schools/:code/media-library { enabled?, limitGb? }
const setMediaLibrary = async (req, res) => {
  const { enabled, familiesEnabled, limitGb } = req.body ?? {};
  try {
    const school = await schools.getSchool(req.params.code);
    const { before, after } = await mediaSettings.change(school.code, { enabled, familiesEnabled, limitGb });
    const gb = (bytes) => Math.round((bytes / 1024 ** 3) * 10) / 10;
    const changes = [];
    if (before.enabled !== after.enabled) changes.push({ key: 'enabled', label: 'On', before: before.enabled, after: after.enabled });
    if (before.familiesEnabled !== after.familiesEnabled) changes.push({ key: 'families', label: 'Sharing with families', before: before.familiesEnabled, after: after.familiesEnabled });
    if (before.limitBytes !== after.limitBytes) changes.push({ key: 'limit', label: 'Limit (GB)', before: gb(before.limitBytes), after: gb(after.limitBytes) });
    if (changes.length) await record(req, school.code, 'school.media_library', 'Media Library changed from Observe', { changes });
    const all = await mediaSettings.forObserve();
    return res.json({ status: 'success', data: all.get(school.code) });
  } catch (err) {
    return fail(res, err, 'change the Media Library');
  }
};

// POST /api/observe/schools/:code/credit-authority { grantedOn, endedOn?, note? }
const addCreditAuthority = async (req, res) => {
  try {
    const school = await schools.getSchool(req.params.code);
    const period = await creditAuthority.addPeriod(school.code, req.body ?? {}, req.user.userId);
    await record(req, school.code, 'high_school.credit_authority', `SchoolMule confirmed the school can grant credits from ${period.grantedOn}`, {
      changes: [{ key: 'grantedOn', label: 'Can grant credits from', before: null, after: period.grantedOn }, { key: 'endedOn', label: 'Until', before: null, after: period.endedOn }],
    });
    return res.status(201).json({ status: 'success', data: (await creditAuthority.forObserve()).get(school.code) });
  } catch (err) {
    return fail(res, err, 'save the credit authority');
  }
};

// PATCH /api/observe/schools/:code/credit-authority/:authorityId { grantedOn?, endedOn?, note? }
const changeCreditAuthority = async (req, res) => {
  try {
    const school = await schools.getSchool(req.params.code);
    const { before, after } = await creditAuthority.changePeriod(school.code, req.params.authorityId, req.body ?? {}, req.user.userId);
    const changes = [['grantedOn', 'Can grant credits from'], ['endedOn', 'Until']]
      .filter(([k]) => before[k] !== after[k]).map(([key, label]) => ({ key, label, before: before[key], after: after[key] }));
    if (changes.length) await record(req, school.code, 'high_school.credit_authority', 'SchoolMule changed when the school could grant credits', { changes });
    return res.json({ status: 'success', data: (await creditAuthority.forObserve()).get(school.code) });
  } catch (err) {
    return fail(res, err, 'save the credit authority');
  }
};

// POST /api/observe/schools { name, showOnSignup?, position?, admins?: [{ honorific?, firstName, lastName, email }] }
// The logo is a second request (PUT /:code/logo). Admin invites are checked
// before the school is made, so a typo in an email doesn't leave a school behind.
const createSchool = async (req, res) => {
  const body = req.body ?? {};
  const adminInputs = Array.isArray(body.admins) ? body.admins : [];
  if (adminInputs.length > 10) {
    return res.status(400).json({ status: 'failed', code: 'BAD_INPUT', message: 'Invite at most 10 admins at a time.' });
  }
  try {
    adminInputs.forEach((a) => admins.readAdminInput(a));
    const position = body.position === undefined || body.position === null ? null : Number(body.position);
    const school = await schools.createSchool({
      name: body.name,
      showOnSignup: body.showOnSignup !== false,
      position: Number.isInteger(position) ? position : null,
    });
    await record(req, school.code, 'school.create', `School created from Observe: ${school.name}`);

    const invites = [];
    for (const input of adminInputs) {
      try {
        const { admin, inviteSent } = await admins.inviteAdmin(school.code, input);
        invites.push({ userId: admin.userId, email: admin.email, inviteSent });
        await record(req, school.code, 'school.admin_invite', 'Administrator invited from Observe', { entityId: admin.userId });
      } catch (err) {
        invites.push({ email: String(input.email || ''), inviteSent: false, error: err instanceof SchoolError ? err.message : 'Could not invite.' });
      }
    }
    return res.status(201).json({ status: 'success', data: { school: await schools.getSchool(school.code), invites } });
  } catch (err) {
    return fail(res, err, 'create the school');
  }
};

// PATCH /api/observe/schools/:code { name?, showOnSignup? }
const updateSchool = async (req, res) => {
  const { name, showOnSignup } = req.body ?? {};
  try {
    const { before, after } = await schools.updateSchool(req.params.code, { name, showOnSignup });
    const changes = [];
    if (before.name !== after.name) changes.push({ key: 'name', label: 'Name', before: before.name, after: after.name });
    if (before.showOnSignup !== after.showOnSignup) {
      changes.push({ key: 'signup', label: 'On the signup page', before: before.showOnSignup, after: after.showOnSignup });
    }
    if (changes.length) await record(req, after.code, 'school.update', 'School changed from Observe', { changes });
    return res.json({ status: 'success', data: after });
  } catch (err) {
    return fail(res, err, 'save the school');
  }
};

// POST /api/observe/schools/:code/move { direction: 'up' | 'down' }
const moveSchool = async (req, res) => {
  try {
    const school = await schools.moveSchool(req.params.code, req.body?.direction);
    return res.json({ status: 'success', data: school });
  } catch (err) {
    return fail(res, err, 'move the school');
  }
};

// The school's log records that it was suspended, never why: the reason is the
// owner's own note, and this log belongs to the school.
const changeStatus = (status, what) => async (req, res) => {
  const { code } = req.params;
  const reason = req.body?.reason;
  if (reason !== undefined && reason !== null && typeof reason !== 'string') {
    return res.status(400).json({ status: 'failed', code: 'BAD_INPUT', message: 'The reason must be text.' });
  }
  try {
    const before = await schools.getSchool(code);
    // Nothing said about the reason keeps the one there is.
    const after = await schools.setSchoolStatus(code, { status, reason: reason === undefined ? before.suspendedReason : reason });
    if (before.status !== after.status) {
      const [action, summary] = status === 'suspended' ? ['school.suspend', 'School suspended from Observe'] : ['school.resume', 'School resumed from Observe'];
      await record(req, code, action, summary, { changes: [{ key: 'status', label: 'Status', before: before.status, after: after.status }] });
    } else if (before.suspendedReason !== after.suspendedReason) {
      await record(req, code, 'school.suspend_reason', 'Reason for the suspension changed from Observe');
    }
    return res.json({ status: 'success', data: after });
  } catch (err) {
    return fail(res, err, what);
  }
};

// POST /api/observe/schools/:code/suspend { reason? } (again, to change the reason)
const suspendSchool = changeStatus('suspended', 'suspend the school');
// POST /api/observe/schools/:code/resume
const resumeSchool = changeStatus('active', 'resume the school');

// The owner's say over a school's bill. A 404 while BILLING is off. Each
// answers with the school, and is written to its log when it changed something.
const changeBilling = (what, act, { action, summary, key, label }) => async (req, res) => {
  if (!billingOn()) return res.status(404).json({ status: 'failed', code: 'NOT_FOUND', message: 'Not found' });
  const { code } = req.params;
  try {
    const { before, after } = await act(code, req.body ?? {});
    const [was, is] = [before, after].map((v) => (v instanceof Date ? v.toISOString() : v));
    if (was !== is) await record(req, code, action, summary, { changes: [{ key, label, before: was, after: is }] });
    const [school] = await withTax([await schools.getSchool(code)]);
    return res.json({ status: 'success', data: school });
  } catch (err) {
    return fail(res, err, what);
  }
};

// POST /api/observe/schools/:code/trial { days: 1 to 90 }
const extendTrial = changeBilling('extend the trial', (code, { days }) => ownerActions.extendTrial(code, days),
  { action: 'school.trial_extend', summary: 'Trial extended from Observe', key: 'trialEndsAt', label: 'Trial ends' });
// POST /api/observe/schools/:code/billing-exempt { exempt: boolean }
const setBillingExempt = changeBilling('change that', (code, { exempt }) => ownerActions.setExempt(code, exempt),
  { action: 'school.billing_exempt', summary: 'Paying for SchoolMule changed from Observe', key: 'exempt', label: 'Pays nothing' });
// POST /api/observe/schools/:code/custom-price { monthlyCents: integer | null }
const setCustomPrice = changeBilling('set the price', (code, { monthlyCents }) => ownerActions.setCustomPrice(code, monthlyCents),
  { action: 'school.custom_price', summary: 'Custom price changed from Observe', key: 'customMonthlyCents', label: 'Monthly price (cents)' });
// POST /api/observe/schools/:code/forget-stripe-customer
const forgetStripeCustomer = changeBilling('forget its Stripe customer', (code) => ownerActions.forgetStripeCustomer(code, clientFromEnv()),
  { action: 'school.stripe_customer_forget', summary: 'Stripe customer forgotten from Observe', key: 'stripeCustomer', label: 'Stripe customer' });

// Billing a founder school at a price agreed with it. `terms`: [{ from: '2027-01', monthlyCents: 7500 | null }], in order.
const TERMS = { key: 'terms', label: 'Monthly price from (cents)' };
// POST /api/observe/schools/:code/billing/start { terms }
const startBilling = changeBilling('start billing', (code, { terms }) => agreedActions.startBilling(code, terms, clientFromEnv()),
  { action: 'school.billing_start', summary: 'Billing started from Observe', ...TERMS });
// PUT /api/observe/schools/:code/billing/terms { terms }: all of them, the billed months as they were
const editTerms = changeBilling('change the schedule', (code, { terms }) => agreedActions.editTerms(code, terms, clientFromEnv()),
  { action: 'school.billing_terms', summary: 'Billing schedule changed from Observe', ...TERMS });
// POST /api/observe/schools/:code/billing/stop
const stopBilling = changeBilling('stop billing', (code) => agreedActions.stopBilling(code, clientFromEnv()),
  { action: 'school.billing_stop', summary: 'Billing stopped from Observe', ...TERMS });
// POST /api/observe/schools/:code/billing/enforced { enforced: boolean }
const setEnforced = changeBilling('change that', (code, { enforced }) => agreedActions.setEnforced(code, enforced),
  { action: 'school.billing_enforced', summary: 'Read-only for not paying changed from Observe', key: 'enforced', label: 'Read-only when it does not pay' });

// GET /api/observe/schools/signups
const listSignups = async (req, res) => {
  try {
    return res.json({ status: 'success', data: await signupActivity() });
  } catch (err) {
    return fail(res, err, 'load the sign-ups');
  }
};

// DELETE /api/observe/schools/:code (an empty school only)
const deleteSchool = async (req, res) => {
  try {
    const row = await schools.deleteSchool(req.params.code);
    await logos.removeAllLogoFiles(row.code);
    logger.info({ code: row.code, userId: req.user?.userId }, 'School deleted from Observe');
    return res.json({ status: 'success', data: { code: row.code } });
  } catch (err) {
    return fail(res, err, 'delete the school');
  }
};

// PUT /api/observe/schools/:code/logo (multipart "logo": JPEG, PNG or WebP)
const setLogo = async (req, res) => {
  try {
    const out = await logos.setSchoolLogo(req.params.code, req.image.buffer);
    if (!out) return res.status(404).json({ status: 'failed', code: 'SCHOOL_NOT_FOUND', message: "That school doesn't exist." });
    await record(req, req.params.code, 'school.logo_set', 'School logo uploaded from Observe');
    return res.json({ status: 'success', data: out });
  } catch (err) {
    return fail(res, err, 'save the logo');
  }
};

// DELETE /api/observe/schools/:code/logo
const removeLogo = async (req, res) => {
  try {
    const removed = await logos.removeSchoolLogo(req.params.code);
    if (!removed) return res.status(404).json({ status: 'failed', code: 'SCHOOL_NOT_FOUND', message: "That school doesn't exist." });
    await record(req, req.params.code, 'school.logo_remove', 'Uploaded school logo removed from Observe');
    return res.json({ status: 'success', data: { logoUrl: null } });
  } catch (err) {
    return fail(res, err, 'remove the logo');
  }
};

// GET /api/observe/schools/:code/admins
const listAdmins = async (req, res) => {
  try {
    return res.json({ status: 'success', data: await admins.listAdmins(req.params.code) });
  } catch (err) {
    return fail(res, err, 'load the administrators');
  }
};

// POST /api/observe/schools/:code/admins { honorific?, firstName, lastName, email }
const inviteAdmin = async (req, res) => {
  try {
    const { admin, inviteSent } = await admins.inviteAdmin(req.params.code, req.body);
    await record(req, req.params.code, 'school.admin_invite', 'Administrator invited from Observe', { entityId: admin.userId });
    return res.status(201).json({
      status: 'success',
      message: inviteSent ? 'Invite sent' : 'The account was made, but the email could not be sent. Try sending it again.',
      data: { admin, inviteSent },
    });
  } catch (err) {
    return fail(res, err, 'invite the administrator');
  }
};

// POST /api/observe/schools/:code/admins/:userId/resend
const resendAdminInvite = async (req, res) => {
  try {
    const admin = await admins.resendAdminInvite(req.params.code, req.params.userId);
    return res.json({ status: 'success', message: 'Invite sent again', data: admin });
  } catch (err) {
    return fail(res, err, 'send the invite again');
  }
};

// DELETE /api/observe/schools/:code/admins/:userId (an invitation not taken up)
const revokeAdminInvite = async (req, res) => {
  try {
    const admin = await admins.revokeAdminInvite(req.params.code, req.params.userId);
    await record(req, req.params.code, 'school.admin_revoke', 'Administrator invitation withdrawn from Observe', { entityId: admin.userId });
    return res.json({ status: 'success', message: 'Invite revoked', data: { userId: admin.userId } });
  } catch (err) {
    return fail(res, err, 'revoke the invite');
  }
};

// GET /api/observe/schools/:code/school-years -> [{ schoolYearId, label, isActive }], newest first
const listSchoolYears = async (req, res) => {
  try {
    await schools.getSchool(req.params.code);
    const { rows } = await db.query(bridgeQ.selectSchoolYears, [req.params.code]);
    return res.json({
      status: 'success',
      data: rows.map((r) => ({ schoolYearId: r.school_year_id, label: r.label, isActive: r.is_active })),
    });
  } catch (err) {
    return fail(res, err, 'load the school years');
  }
};

// GET /api/public/schools (no sign-in): the /signup directory.
const listDirectory = async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=60');
    return res.json({ status: 'success', data: await schools.listDirectory() });
  } catch (err) {
    logger.error({ err }, 'Public school directory failed');
    return res.status(500).json({ status: 'failed', message: 'Could not load the schools.' });
  }
};

module.exports = {
  listSchools,
  setMediaLibrary, addCreditAuthority, changeCreditAuthority,
  createSchool,
  updateSchool,
  moveSchool,
  suspendSchool,
  resumeSchool,
  extendTrial,
  setBillingExempt,
  setCustomPrice,
  forgetStripeCustomer,
  startBilling,
  editTerms,
  stopBilling,
  setEnforced,
  listSignups,
  deleteSchool,
  setLogo,
  removeLogo,
  listAdmins,
  listSchoolYears,
  inviteAdmin,
  resendAdminInvite,
  revokeAdminInvite,
  listDirectory,
};
