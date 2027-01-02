// config/readOnlyAllowed.js
//
// What a read-only school (one that stopped paying, services/billing/state.js)
// may still ask for with a POST, PUT, PATCH or DELETE. Everything else that
// isn't a GET is refused by middleware/readOnlySchool.js.
//
// A line belongs in AREAS or ROUTES only when the request changes nothing the
// school would call its data: it reads, prints or exports and is a POST because
// it carries a long list, or it is the person's own note about themselves.
// Whatever queues work (new report runs), sends an email, saves a file or asks
// an AI stays refused, however it is called. Read the handler before adding one.
// The one email that goes out is the one to SchoolMule.
//
// __tests__/unit/middleware/readOnlySchool.test.js checks that each path is a
// real route and lets through that one alone.

/** Whole areas: everything under them. */
const AREAS = Object.freeze([
  ['/api/billing', 'choosing a plan and updating the card is the way out'],
  ['/api/profile', "the person's own phone, photo, signature and notifications: every route is keyed on req.user"],
]);

/** Single routes; ':x' stands for one part of the path. */
const ROUTES = Object.freeze([
  // Printing and exporting. Not the sheets of QR sign-in cards: printing one
  // makes new cards, and those the students hold stop working.
  ['POST', '/api/reports/student-summary/:studentId', "draws a student's term summary as a PDF, kept nowhere"],
  ['POST', '/api/reports/student-summary/:studentId/:classId', 'the same for one class'],
  ['POST', '/api/meetings/events/:eventId/print', "prints a teacher's day of meetings"],
  ['POST', '/api/meetings/events/:eventId/print-day', "prints the office's day of meetings"],
  ['POST', '/api/student-views/:viewId/certificates.pdf', 'prints certificates, kept nowhere'],
  ['POST', '/api/students/export', "the student list as a spreadsheet: a school can always take its own records out"],

  // Asking for help: a school that can't pay, or doesn't know why nothing is saved, has to be able to reach us.
  ['POST', '/api/email/ticket', "Help and contact: a message to SchoolMule, kept nowhere here (its router stands ahead of the check today; open wherever it stands)"],

  // Reading
  ['POST', '/api/student-views/preview', 'lists the students who match'],
  ['POST', '/api/student-views/:viewId/evaluate', 'lists the students of a saved view'],
  ['POST', '/api/media-library/links', "links to open or download files; adds their size to the month's downloads, SchoolMule's own count"],
  ['POST', '/api/media-library/manifest', 'the names and sizes for downloading a folder'],
  ['POST', '/api/media-library/sharing/look', 'who has access'],
  ['POST', '/api/media-library/duplicates', 'which files are there already'],
  ['POST', '/api/certificate-templates/preview', 'draws a certificate as a page'],
  ['POST', '/api/certificate-templates/preview.pdf', 'draws a certificate as a PDF, kept nowhere'],
  ['POST', '/api/certificate-templates/preview.png', 'draws a certificate as a picture, kept nowhere'],
  ['POST', '/api/certificate-templates/free-layout', 'answers the same design as loose pieces, kept nowhere'],
  ['POST', '/api/report-templates/preview/pdf', 'draws a report template as a PDF, kept nowhere'],
  ['POST', '/api/assessment-publications/classes/:classId/preview', 'shows what publishing would say'],
  ['POST', '/api/announcements/preview', 'counts who an announcement would reach'],
  ['POST', '/api/shop/orders/quote', 'adds up a cart'],
  ['POST', '/api/finance/statements/preview', "lists what each family's tuition statement would say; notes the months that were picked, to offer them the next time"],
  ['POST', '/api/finance/statements/families/:familyId/email', 'shows the email a family would get with its statement; sends nothing'],
  ['POST', '/api/registration/forms/:formId/import/preview', 'shows what an import would do'],
  ['POST', '/api/admin/student-accounts/emails/parse', 'reads a file and answers what is in it, kept nowhere'],
  ['POST', '/api/admin/student-accounts/emails/preview', 'shows what an import would do'],
  ['POST', '/api/analytics/invalidate-cache', "works the numbers out again from what is there"],
  ['POST', '/api/dashboard/refresh-grade-cache', "works the average out again from what is there"],
  ['POST', '/api/ai-usage/record', "what an AI answer already given used, SchoolMule's own count; asking for a new one is refused"],
  ['POST', '/api/schedule-planner/check-swap', "checks a hand swap of two lessons against the planner's rules and answers; saves nothing (saving the swap is refused)"],

  // The person's own note that they read something. Refused, opening a message would be an error.
  ['POST', '/api/messaging/conversations/:id/read', 'opening a conversation; the email about it, no longer needed, is dropped'],
  ['POST', '/api/announcements/:id/read', 'opening an announcement'],
  ['POST', '/api/student/conversations/:conversationId/read', 'a student opening a conversation'],
  ['POST', '/api/student/announcements/:id/read', 'a student opening an announcement'],
  ['POST', '/api/parent-portal/recent-publications/seen', 'a parent seeing new grades'],
  ['POST', '/api/patch-notes/dismiss', "closing What's New, which would come back on every page"],
  ['POST', '/api/tours/:tourId/event', 'closing a guided tour, which would come back on every page'],
]);

/**
 * What the apps send on their own, with nobody pressing "save": answered as if
 * it were done, and not done. Refused, a teacher who only opened SchoolMule
 * would be told that something wasn't saved. Full paths, no ':x'.
 */
const QUIET = Object.freeze([
  ['POST', '/api/staff-check-in/seen', "sent when SchoolMule opens: the office's board would note the person as seen at school that day"],
  ['POST', '/api/school-setup/shared', 'sent when the sign-up link is copied: would tick that step of Get started'],
]);

/**
 * What asks an AI: refused like any other, in words about the AI. "This wasn't
 * saved" would answer a question nobody asked. All are a POST. Full paths.
 */
const ASKS_AI = Object.freeze([
  '/api/assistant/turns', '/api/assistant/transcribe', '/api/assistant/notice', '/api/ai-usage/start', '/api/certificate-templates/suggest',
  // The Schedule Planner's timetable reader: reading a description, and "Change anything".
  '/api/schedule-planner/read', '/api/schedule-planner/revise',
]);

module.exports = { AREAS, ROUTES, QUIET, ASKS_AI };
