// templates/timetableEmails.js
//
// The free timetable generator's emails. Each returns { subject, html, text }.
//
//   codeEmail({ code })     the 6-digit code that saves or opens a free
//                           workspace. Transactional: no tips, no news, no links.
//   ownerEmail(kind, lead)  to the platform owner: a new workspace, a move
//                           request, someone wanting more, or the daily build
//                           cap. `lead` holds only { schoolName, personName,
//                           role, email, template, limit } (services/timetable/notifyOwner.js).

const { SCHOOLMULE_BRAND, COLORS, escapeHtml, paragraph, finePrint, facts, button, renderEmail } = require('./emailLayout');

const FONT_DISPLAY = "Outfit, 'Helvetica Neue', Helvetica, Arial, sans-serif";

const CODE_SUBJECT = 'Your SchoolMule timetable code';
const CODE_LASTS = 'It works for 10 minutes.';
const CODE_IGNORE = "If you didn't ask for this, you can ignore this email.";

// The code, large and spaced so it reads at a glance.
const codeBlock = (code) => `
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px;">
    <tr>
      <td style="padding:14px 22px;background:${COLORS.noteBg};border-radius:8px;font-family:${FONT_DISPLAY};font-size:32px;font-weight:600;letter-spacing:6px;line-height:1.2;color:${COLORS.heading};">${escapeHtml(code)}</td>
    </tr>
  </table>`;

function codeEmail({ code }) {
  const html = renderEmail({
    brand: SCHOOLMULE_BRAND,
    heading: 'Your timetable code',
    preheader: CODE_LASTS,
    content: [codeBlock(code), paragraph(CODE_LASTS), finePrint(CODE_IGNORE)].join(''),
  });
  const text = [`Your SchoolMule timetable code: ${code}`, CODE_LASTS, CODE_IGNORE].join('\n\n');
  return { subject: CODE_SUBJECT, html, text };
}

// ─── To the owner ──────────────────────────────────────────────────────────

const LEADS_PATH = '/observe/timetable-leads';
const leadsUrl = () => `${(process.env.FRONTEND_URL || '').replace(/\/+$/, '')}${LEADS_PATH}`;
const nameOf = (lead) => lead.schoolName || 'Someone';

const OWNER_COPY = {
  new_workspace: {
    subject: (lead) => `New free timetable workspace: ${nameOf(lead)}`,
    heading: 'A new free timetable workspace',
    lead: 'Someone saved their work on the free timetable generator.',
  },
  move_request: {
    subject: (lead) => `${nameOf(lead)} wants to move their timetable into SchoolMule`,
    heading: 'A school wants to move into SchoolMule',
    lead: 'They asked to bring their school and its timetable into SchoolMule.',
  },
  want_more: {
    subject: (lead) => `${nameOf(lead)} wants more free timetables`,
    heading: 'Someone wants more timetables',
    lead: 'They used their free timetables and asked for more.',
  },
  daily_cap_reached: {
    subject: () => 'The free timetable generator reached its daily cap',
    heading: 'The daily build cap was reached',
    lead: 'New builds on the free timetable generator are refused until the cap resets.',
  },
};

const TEMPLATE_WORDS = { school: 'School', camp: 'Camp', event: 'Event', league: 'League' };

function ownerEmail(kind, lead) {
  const copy = OWNER_COPY[kind];
  if (!copy) throw new Error(`Unknown owner email: ${kind}`);
  const school = !lead.template || lead.template === 'school';
  const rows = [
    [school ? 'School' : 'Organization', lead.schoolName],
    ['Person', lead.personName],
    ['Role', lead.role],
    ['Email', lead.email],
    ['Template', TEMPLATE_WORDS[lead.template] || lead.template],
    ['Daily cap', kind === 'daily_cap_reached' && Number.isInteger(lead.limit) ? `${lead.limit.toLocaleString('en-US')} builds` : null],
  ].filter(([, value]) => value);

  const html = renderEmail({
    brand: SCHOOLMULE_BRAND,
    heading: copy.heading,
    preheader: copy.lead,
    content: [
      paragraph(escapeHtml(copy.lead)),
      rows.length ? facts(rows.map(([label, value]) => [label, escapeHtml(value)])) : '',
      button('Open timetable leads', leadsUrl()),
    ].join(''),
  });
  const text = [copy.lead, '', ...rows.map(([label, value]) => `${label}: ${value}`), '', leadsUrl()].join('\n');
  return { subject: copy.subject(lead), html, text };
}

module.exports = { codeEmail, ownerEmail, OWNER_KINDS: Object.keys(OWNER_COPY), CODE_SUBJECT };
