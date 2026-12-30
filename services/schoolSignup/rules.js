// services/schoolSignup/rules.js
//
// Every limit of the self-serve school sign-up (/start) in one place. The ones
// the owner may want to change without a deploy are functions that read the
// environment on each call; the rest are constants. Counting is always done in
// Postgres: the in-memory limiters reset on every deploy.

const { instantAt, addDays } = require('../staffCheckIn/clock');
const { torontoDay } = require('../schools/defaults');

// Codes emailed to prove an address.
const CODE_TTL_MINUTES = 10;
const CODE_MAX_ATTEMPTS = 5;
const RESEND_WAIT_SECONDS = 60;
const MAX_SENDS_PER_EMAIL_PER_HOUR = 3;
const MAX_SENDS_PER_EMAIL_PER_DAY = 6;
const MAX_SENDS_PER_IP_PER_DAY = 15;
const MAX_SIGNUPS_PER_IP_PER_DAY = 10;

// From a proven email to a school.
const TICKET_TTL_MINUTES = 60;
const MAX_SCHOOLS_PER_IP_PER_DAY = 3;
const TRIAL_DAYS = 30;

// About how many students a school has (schools.size_band), and how each reads.
const SIZE_LABELS = { under_50: 'Under 50', '50_150': '50 to 150', '150_300': '150 to 300', over_300: 'Over 300' };

// Notices to the owner (services/email/ownerNotice.js); the rest are dropped.
const MAX_OWNER_NOTICES_PER_HOUR = 10;

// A count from the environment. Anything that isn't one keeps the default, so
// a typo can't lift a limit; 0 is a real value (none allowed).
const countFrom = (name, fallback) => {
  const raw = String(process.env[name] ?? '').trim();
  return /^\d+$/.test(raw) ? Number(raw) : fallback;
};

/** When a trial begun now ends: with the Toronto day `days` from today, so "30 days left" is true all of today. */
const trialEnd = (now = new Date(), days = TRIAL_DAYS) => new Date(instantAt(addDays(torontoDay(now), days + 1), 0).getTime() - 1);

/** Sign-up is closed unless SELF_SERVE_SIGNUP is exactly `on`. */
const signupOpen = () => process.env.SELF_SERVE_SIGNUP === 'on';

// Across the platform, each day.
const maxSchoolsPerDay = () => countFrom('SELF_SERVE_MAX_SCHOOLS_PER_DAY', 20);
const maxCodesPerDay = () => countFrom('SELF_SERVE_MAX_CODES_PER_DAY', 300);

// For one self-serve school whose trial_ends_at is set.
const dailyEmailCap = () => countFrom('SELF_SERVE_DAILY_EMAIL_CAP', 500);
const dailyInvites = () => countFrom('SELF_SERVE_DAILY_INVITES', 100);
const trialAiTokens = () => countFrom('AI_TRIAL_SCHOOL_MONTHLY_TOKENS', 2_000_000);

module.exports = {
  CODE_TTL_MINUTES,
  CODE_MAX_ATTEMPTS,
  RESEND_WAIT_SECONDS,
  MAX_SENDS_PER_EMAIL_PER_HOUR,
  MAX_SENDS_PER_EMAIL_PER_DAY,
  MAX_SENDS_PER_IP_PER_DAY,
  MAX_SIGNUPS_PER_IP_PER_DAY,
  TICKET_TTL_MINUTES,
  MAX_SCHOOLS_PER_IP_PER_DAY,
  TRIAL_DAYS,
  SIZE_LABELS,
  MAX_OWNER_NOTICES_PER_HOUR,
  trialEnd,
  signupOpen,
  maxSchoolsPerDay,
  maxCodesPerDay,
  dailyEmailCap,
  dailyInvites,
  trialAiTokens,
};
