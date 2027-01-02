// controllers/highSchool.controller.js: /api/high-school
//
// School Settings -> High school: the school's own switch, its highest grade,
// its Ministry number, and asking SchoolMule to confirm it can grant credits.
// The school is always the signed-in person's own.
const audit = require('../services/audit/auditLog');
const settings = require('../services/secondary/settings');
const authority = require('../services/secondary/creditAuthority');
const { answer } = require('./secondary/answer');
const { tellOwner } = require('../services/email/ownerNotice');
const { paragraph, facts, escapeHtml } = require('../templates/emailLayout');

async function view(school) {
  const current = await settings.settingsOf(school);
  const periods = await authority.periodsOf(school);
  return {
    ...current,
    credits: {
      granted: current.enabled && authority.covers(periods, authority.today()),
      requestedAt: await authority.requestedAt(school),
      periods: periods.map(({ grantedOn, endedOn }) => ({ grantedOn, endedOn })),
    },
  };
}

// GET /api/high-school/settings
const getSettings = answer('load the high school settings', (req) => view(req.user.school));

const LABELS = {
  enabled: 'High school', topGrade: 'Highest grade', ministrySchoolNumber: 'Ministry school number', boardName: 'School board', boardNumber: 'Board number', familiesSee: 'Families see final marks',
};

// PUT /api/high-school/settings { enabled, topGrade, ministrySchoolNumber?, boardName?, boardNumber? }
const putSettings = answer('save the high school settings', async (req) => {
  const { before, after } = await settings.saveSettings(req.user.school, req.body, req.user.userId);
  const changes = Object.keys(LABELS).filter((k) => before[k] !== after[k]).map((k) => ({ key: k, label: LABELS[k], before: before[k], after: after[k] }));
  if (changes.length) {
    const summary = before.enabled === after.enabled ? 'High school settings changed' : `High school grades turned ${after.enabled ? 'on' : 'off'}`;
    await audit.record({ ...audit.actorOf(req), action: 'high_school.settings', entityType: 'school', summary, changes });
  }
  return view(req.user.school);
});

// POST /api/high-school/credit-request
const requestCredits = answer('send the request', async (req) => {
  const { school, userId } = req.user;
  const { ministrySchoolNumber } = await authority.request(school, userId);
  await audit.record({ ...audit.actorOf(req), action: 'high_school.credit_request', entityType: 'school', summary: 'Asked SchoolMule to confirm the school can grant credits' });
  await tellOwner({
    kind: `credits:${school}`, pushKind: 'school_signup', urgent: true,
    title: `${school}: confirm credit authority`,
    heading: 'A school wants to grant Ontario credits',
    preheader: `Ministry number ${ministrySchoolNumber}.`,
    content: paragraph('It asked SchoolMule to confirm that it can grant Ontario credits. Check its number on the Ministry of Education\'s list of schools, then add the date in Observe.')
      + facts([['School', escapeHtml(school)], ['Ministry number', escapeHtml(ministrySchoolNumber)]]),
    push: `Ministry number ${ministrySchoolNumber}`,
  });
  return view(school);
});

module.exports = { getSettings, putSettings, requestCredits };
