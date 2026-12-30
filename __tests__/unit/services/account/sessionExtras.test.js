// What every sign-in and /auth/me say about the school (services/account/
// sessionExtras.js). It must never fail a sign-in. Made-up people and schools.
const db = require('../../../../config/database');
const { sessionExtras } = require('../../../../services/account/sessionExtras');

const FOUNDER = { user_id: '550e8400-e29b-41d4-a716-446655440100', school: 'MAPLEGROVE', role: 'ADMIN' };
const ROW = {
  has_password: false, name: 'Maple Grove Academy', logo_path: null, logo_email_path: null, last_updated_at: new Date(),
  trial_ends_at: new Date('2027-01-29T04:59:59.999Z'), setup_open: true,
};

describe('sessionExtras', () => {
  it('says where the sign-up page is, when the trial ends and that the checklist is open, in one read', async () => {
    db.query.mockResolvedValueOnce({ rows: [ROW] });
    expect(await sessionExtras(FOUNDER)).toEqual({
      schoolName: 'Maple Grove Academy',
      schoolLogoUrl: null,
      hasPassword: false,
      schoolSlug: 'maplegrove',
      schoolTrialEndsAt: '2027-01-29T04:59:59.999Z',
      schoolSetupOpen: true,
    });
    expect(db.query).toHaveBeenCalledTimes(1);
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
      schoolName: null, schoolLogoUrl: null, hasPassword: true, schoolSlug: 'maplegrove', schoolTrialEndsAt: null, schoolSetupOpen: false,
    });
  });

  it('an account whose school has no record (setup_open reads null) has no checklist', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ has_password: true, name: null, trial_ends_at: null, setup_open: null }] });
    expect(await sessionExtras(FOUNDER)).toMatchObject({ schoolName: null, schoolTrialEndsAt: null, schoolSetupOpen: false });
  });
});
