// What every sign-in and /auth/me say about the school (services/account/
// sessionExtras.js). It must never fail a sign-in. Made-up people and schools.
const db = require('../../../../config/database');
const { sessionExtras } = require('../../../../services/account/sessionExtras');
const { trialEnd } = require('../../../../services/schoolSignup/rules');

const FOUNDER = { user_id: '550e8400-e29b-41d4-a716-446655440100', school: 'MAPLEGROVE', role: 'ADMIN' };
const ROW = {
  has_password: false, name: 'Maple Grove Academy', logo_path: null, logo_email_path: null, last_updated_at: new Date(),
  origin: 'self_serve', billing_exempt: false, trial_ends_at: new Date('2027-01-29T04:59:59.999Z'), subscription_status: null, setup_open: true,
};

describe('sessionExtras', () => {
  it('says where the sign-up page is, when the trial ends and that the checklist is open', async () => {
    db.query.mockResolvedValueOnce({ rows: [ROW] });
    expect(await sessionExtras(FOUNDER)).toEqual({
      schoolName: 'Maple Grove Academy',
      schoolLogoUrl: null,
      hasPassword: false,
      schoolSlug: 'maplegrove',
      schoolTrialEndsAt: '2027-01-29T04:59:59.999Z',
      schoolSetupOpen: true,
      schoolBilling: null,
      highSchool: null,
    });
    expect(db.query).toHaveBeenCalledTimes(2); // the account, and the high school switch
  });

  it("says how the school's reports are worded, and nothing about it when it can't be read", async () => {
    db.query.mockResolvedValueOnce({ rows: [{ ...ROW, report_wording: 'islamic' }] });
    expect(await sessionExtras(FOUNDER)).toMatchObject({ schoolReportWording: 'islamic' });
    db.query.mockRejectedValueOnce(new Error('down'));
    expect(await sessionExtras(FOUNDER)).not.toHaveProperty('schoolReportWording');
  });

  it('a school without a trial or a checklist', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ ...ROW, has_password: true, trial_ends_at: null, setup_open: false }] });
    expect(await sessionExtras({ ...FOUNDER, school: 'ALHAADIACADEMY' })).toMatchObject({
      schoolSlug: 'alhaadiacademy', schoolTrialEndsAt: null, schoolSetupOpen: false,
    });
  });

  it.each([
    ['the account is gone', () => db.query.mockResolvedValueOnce({ rows: [] })],
    ['the database fails', () => db.query.mockRejectedValueOnce(new Error('down'))],
  ])('when %s, it still answers, and offers no trial and no checklist', async (_name, arrange) => {
    arrange();
    expect(await sessionExtras(FOUNDER)).toEqual({
      schoolName: null, schoolLogoUrl: null, hasPassword: true, schoolSlug: 'maplegrove', schoolTrialEndsAt: null, schoolSetupOpen: false, schoolBilling: null, highSchool: null,
    });
  });

  it('an account whose school has no record (setup_open reads null) has no checklist', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ has_password: true, name: null, trial_ends_at: null, setup_open: null }] });
    expect(await sessionExtras(FOUNDER)).toMatchObject({ schoolName: null, schoolTrialEndsAt: null, schoolSetupOpen: false });
  });

  describe('the bill', () => {
    afterEach(() => { delete process.env.BILLING; });
    const extras = async (fields) => { db.query.mockResolvedValueOnce({ rows: [{ ...ROW, ...fields }] }); return sessionExtras(FOUNDER); };
    const OVER = { trial_ends_at: new Date('2020-01-01T04:59:59.999Z') };
    const PAYS = { stripe_subscription_id: 'sub_1', subscription_status: 'active', subscription_first_paid_at: new Date('2026-12-01T00:00:00Z') };
    const NONE = { ownerSet: false, lastDay: null, ending: false, firstChargeOn: null, readOnlyFrom: null, cancelledBeforeStart: false, chooseAgainFrom: null };
    const midnightAfter = (n) => new Date(trialEnd(new Date(), n).getTime() + 1).toISOString();
    const dayIn = (n) => new Date(trialEnd(new Date(), n)).toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

    it('says nothing while BILLING is off, however long ago the trial ended', async () => {
      expect(await extras(OVER)).toMatchObject({ schoolBilling: null, schoolTrialEndsAt: '2020-01-01T04:59:59.999Z' });
      expect(await extras(PAYS)).toMatchObject({ schoolBilling: null, schoolTrialEndsAt: '2027-01-29T04:59:59.999Z' });
    });

    it('says the state, the days left and until when, in the same read as the account', async () => {
      process.env.BILLING = 'on';
      // The end of a Toronto day, so many days from today.
      const ends = trialEnd(new Date(), 3);
      expect(await extras({ trial_ends_at: ends })).toMatchObject({
        schoolBilling: { ...NONE, state: 'trial', daysLeft: 3, until: ends.toISOString(), lastDay: dayIn(3), readOnlyFrom: midnightAfter(10) }, schoolTrialEndsAt: ends.toISOString(),
      });
      expect(db.query).toHaveBeenCalledTimes(2); // and the high school switch
      const ended = trialEnd(new Date(), -4);
      expect((await extras({ trial_ends_at: ended })).schoolBilling).toEqual({ ...NONE, state: 'grace', daysLeft: 3, until: trialEnd(new Date(), 3).toISOString(), lastDay: dayIn(3), readOnlyFrom: midnightAfter(3) });
      expect((await extras(OVER)).schoolBilling).toEqual({ ...NONE, state: 'read_only', daysLeft: null, until: null, readOnlyFrom: '2020-01-08T05:00:00.000Z' });
      expect((await extras({ ...PAYS, subscription_status: 'past_due', past_due_since: trialEnd(new Date(), -1) })).schoolBilling)
        .toEqual({ ...NONE, state: 'past_due', daysLeft: 6, until: trialEnd(new Date(), 6).toISOString(), lastDay: dayIn(6), readOnlyFrom: midnightAfter(6) });
    });

    it('a school that pays, or was let off, has no trial any more; a founder school hears nothing', async () => {
      process.env.BILLING = 'on';
      expect(await extras(PAYS)).toMatchObject({ schoolBilling: { ...NONE, state: 'active', daysLeft: null, until: null }, schoolTrialEndsAt: null });
      const ends = trialEnd(new Date(), 5);
      expect((await extras({ ...PAYS, ...OVER, cancel_at_period_end: true, current_period_end: ends })).schoolBilling)
        .toEqual({ ...NONE, state: 'active', daysLeft: 5, until: ends.toISOString(), lastDay: dayIn(5), ending: true, readOnlyFrom: midnightAfter(5) });
      expect(await extras({ billing_exempt: true })).toMatchObject({ schoolBilling: null, schoolTrialEndsAt: null });
      expect(await extras({ origin: 'founder', trial_ends_at: null })).toMatchObject({ schoolBilling: null, schoolTrialEndsAt: null });
    });

    it('a founder school that billing was started for: its full administrators alone, unless it is read-only', async () => {
      process.env.BILLING = 'on';
      const started = { origin: 'founder', billing_started_at: new Date('2026-12-01T00:00:00Z'), billing_first_month: '2027-01' }; // trial days by mistake are none
      expect(await extras({ ...started, full_admin: true })).toMatchObject({ schoolBilling: { ...NONE, ownerSet: true, state: 'invited', daysLeft: null, until: null }, schoolTrialEndsAt: null });
      expect(await extras({ ...started, full_admin: false })).toMatchObject({ schoolBilling: null, schoolTrialEndsAt: null });
      const held = { ...started, billing_started_at: new Date('2020-01-01'), billing_first_month: '2020-01', billing_enforced: true, billing_enforced_at: new Date('2020-01-01') };
      expect(await extras({ ...held, full_admin: false })).toMatchObject({ schoolBilling: { ownerSet: true, state: 'read_only' } });
    });
  });
});
