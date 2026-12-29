const rules = require('../../../../services/schoolSignup/rules');

const VARS = {
  maxSchoolsPerDay: ['SELF_SERVE_MAX_SCHOOLS_PER_DAY', 20],
  maxCodesPerDay: ['SELF_SERVE_MAX_CODES_PER_DAY', 300],
  dailyEmailCap: ['SELF_SERVE_DAILY_EMAIL_CAP', 500],
  dailyInvites: ['SELF_SERVE_DAILY_INVITES', 100],
  trialAiTokens: ['AI_TRIAL_SCHOOL_MONTHLY_TOKENS', 2_000_000],
};

describe('sign-up rules', () => {
  const names = ['SELF_SERVE_SIGNUP', ...Object.values(VARS).map(([name]) => name)];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const reset = (values) => names.forEach((name) => {
    if (values[name] === undefined) delete process.env[name];
    else process.env[name] = values[name];
  });
  beforeEach(() => reset({}));
  afterAll(() => reset(before));

  it('keeps the agreed values', () => {
    expect(rules).toMatchObject({
      CODE_TTL_MINUTES: 10,
      CODE_MAX_ATTEMPTS: 5,
      RESEND_WAIT_SECONDS: 60,
      MAX_SENDS_PER_EMAIL_PER_HOUR: 3,
      MAX_SIGNUPS_PER_IP_PER_DAY: 10,
      TICKET_TTL_MINUTES: 60,
      MAX_SCHOOLS_PER_IP_PER_DAY: 3,
      TRIAL_DAYS: 30,
      MAX_OWNER_NOTICES_PER_HOUR: 10,
    });
  });

  it('is closed unless SELF_SERVE_SIGNUP is exactly "on"', () => {
    expect(rules.signupOpen()).toBe(false);
    for (const value of ['', 'off', 'true', '1']) {
      process.env.SELF_SERVE_SIGNUP = value;
      expect(rules.signupOpen()).toBe(false);
    }
    process.env.SELF_SERVE_SIGNUP = 'on';
    expect(rules.signupOpen()).toBe(true);
  });

  it.each(Object.entries(VARS))('%s reads its variable on each call', (fn, [name, fallback]) => {
    expect(rules[fn]()).toBe(fallback);
    process.env[name] = '7';
    expect(rules[fn]()).toBe(7);
    process.env[name] = '0';
    expect(rules[fn]()).toBe(0);
  });

  it.each(Object.entries(VARS))('%s keeps its default when the variable is not a count', (fn, [name, fallback]) => {
    for (const value of ['', ' ', 'lots', '-1', '2.5']) {
      process.env[name] = value;
      expect(rules[fn]()).toBe(fallback);
    }
  });

  it('a trial ends with the Toronto day 30 days on, whatever the hour and across the clock changes', () => {
    const end = (now) => rules.trialEnd(new Date(now)).toISOString();
    // 9 pm on December 29 in Toronto, already the 30th in UTC.
    expect(end('2026-12-30T02:00:00Z')).toBe('2027-01-29T04:59:59.999Z'); // January 28
    expect(end('2026-12-29T05:00:00Z')).toBe('2027-01-29T04:59:59.999Z'); // the first minute of the same day
    expect(end('2027-03-01T17:00:00Z')).toBe('2027-04-01T03:59:59.999Z'); // March 31, daylight time
    expect(end('2027-10-20T16:00:00Z')).toBe('2027-11-20T04:59:59.999Z'); // November 19, standard time
  });
});
