const express = require("express")
require("dotenv").config();
const cors = require("cors");
const { globalLimiter } = require('./middleware/globalRateLimit');
const verifyUser = require('./middleware/verifyUserMiddleware');
const authRoutes = require("./routes/auth.routes");
const userRoutes = require("./routes/user.routes");
const adminUserRoutes = require("./routes/adminUser.routes");
const adminApprovalRoutes = require("./routes/adminApproval.routes");
const adminStudentRequestRoutes = require("./routes/adminStudentRequest.routes");
const adminOverviewRoutes = require("./routes/adminOverview.routes");
const studentRoutes = require("./routes/student.routes")
const studentCustomFieldsRoutes = require("./routes/studentCustomFields.routes")
const classRoutes = require("./routes/class.routes")
const assessmentRoutes = require("./routes/assessment.routes")
const assessmentPublishRoutes = require("./routes/assessmentPublish.routes")
const teacherRoutes = require("./routes/teacher.routes")
const studentAssessmentRoutes = require("./routes/studentAssessment.routes")
const attendanceRoutes = require("./routes/attendance.routes")
const reportCardRoutes = require('./routes/reportCard.routes');
const dashboardRoutes = require("./routes/dashboard.routes")
const emailRoutes = require("./routes/email.routes")
const parentStudentRoutes = require("./routes/parentStudent.routes")
const parentRoutes = require("./routes/parent.routes")
const staffRoutes = require("./routes/staff.routes")
const schoolRoutes = require("./routes/school.routes")
const termRoutes = require("./routes/term.routes")
const reportsRoutes = require("./routes/reports.routes")
const progressReportsRoutes = require("./routes/progressReports.routes")
const commentBankRoutes = require("./routes/commentBank.routes")
const excludedAssessmentRoutes = require("./routes/excludedAssessment.routes")
const reportCommentsRoutes = require("./routes/reportComments.routes");
const listImportRoutes = require("./routes/listImport.routes");
const schoolAssetRoutes = require("./routes/schoolAssets.routes")
const reportEmailRoutes = require("./routes/reportEmails.routes")
const reportGenerationRoutes = require("./routes/reportGeneration.routes");
const teacherAttendanceRoutes = require("./routes/teacherAttendance.routes")
const patchNoteRoutes = require("./routes/patchNote.routes")
const tourRoutes = require("./routes/tour.routes");
const jkRoutes = require("./routes/jk.routes")
const skRoutes = require("./routes/sk.routes")
const registrationRoutes = require("./routes/registration.routes")
const registrationPublicRoutes = require("./routes/registrationPublic.routes")
const googleSheetsPublicRoutes = require("./routes/googleSheetsPublic.routes")
const financePublicRoutes = require("./routes/financePublic.routes")
const financeRoutes = require("./routes/finance.routes")
const paymentsRoutes = require("./routes/payments.routes")
const paymentsWebhookRoutes = require("./routes/paymentsWebhook.routes")
const billingRoutes = require("./routes/billing.routes");
const highSchoolRoutes = require("./routes/highSchool.routes");
const secondaryRoutes = require("./routes/secondary.routes");
const billingWebhookRoutes = require("./routes/billingWebhook.routes");
const shopRoutes = require("./routes/shop.routes")
const shopLocalImagesRoutes = require("./routes/shopLocalImages.routes")
const shopPublicRoutes = require("./routes/shopPublic.routes")
// The shop registers itself as a source of the payments ledger (its paid and
// expired hooks, the unpaid-order sweep), so the payments worker has it from the start.
require("./services/shop/ledgerSource")
const schedulePublicRoutes = require("./routes/schedulePublic.routes")
const timetablePublicRoutes = require("./routes/timetablePublic.routes")
const studentViewRoutes = require("./routes/studentView.routes")
const analyticsRoutes = require("./routes/analytics.routes")
const schoolCalendarRoutes = require("./routes/schoolCalendar.routes")
const agendaRoutes = require("./routes/agenda.routes")
const schedulePlannerRoutes = require("./routes/schedulePlanner.routes")
const parentPortalRoutes = require("./routes/parentPortal.routes")
const meetingsRoutes = require("./routes/meetings.routes")
const messagingRoutes = require("./routes/messaging.routes")
const announcementRoutes = require("./routes/announcement.routes")
const studentAccountRoutes = require("./routes/studentAccount.routes")
const classroomSettingsRoutes = require("./routes/classroomSettings.routes")
const classroomRoutes = require("./routes/classroom.routes")
const studentPortalRoutes = require("./routes/studentPortal.routes")
const profileRoutes = require("./routes/profile.routes")
const schoolYearRoutes = require("./routes/schoolYear.routes"); // created in Task 3
const aiUsageRoutes = require("./routes/aiUsage.routes");
const assistantRoutes = require("./routes/assistant.routes");
const resolveSchoolYear = require("./middleware/resolveSchoolYear");
const observeRoutes = require("./routes/observe.routes");
const observeAlertsRoutes = require("./routes/observeAlerts.routes");
const observeSchoolsRoutes = require("./routes/observeSchools.routes");
const schoolSignupRoutes = require("./routes/schoolSignup.routes");
const publicSchoolsRoutes = require("./routes/publicSchools.routes");
const schoolSetupRoutes = require("./routes/schoolSetup.routes");
const alertRequestCounter = require("./middleware/alertRequestCounter");
const observeClientEventsRoutes = require("./routes/observeClientEvents.routes");
const healthRoutes = require("./routes/health.routes");
const observeRequest = require("./middleware/observeRequest");
const { attachAccess } = require("./middleware/access");
const readOnlySchool = require("./middleware/readOnlySchool");
const parentApiGate = require("./middleware/parentApiGate");
const staffRoleRoutes = require("./routes/staffRole.routes");
const reportTemplateRoutes = require("./routes/reportTemplates.routes");
const certificateTemplateRoutes = require("./routes/certificateTemplates.routes");
const bellsRoutes = require("./routes/bells.routes");
const staffCheckInRoutes = require("./routes/staffCheckIn.routes");
const mediaLibraryRoutes = require("./routes/mediaLibrary.routes");
const bellsDeviceRoutes = require("./routes/bellsDevice.routes");
const requirePlatformOwner = require("./middleware/requirePlatformOwner");

const logger = require('./logger')
const { realClientIp } = require("./middleware/realClientIp");
const httpLogger = require("./middleware/httpLogger")
const errorHandler = require("./middleware/errorHandler")

// instantiating
const app = express();

// Railway terminates TLS and proxies to us (req.protocol / req.secure need
// this). It does NOT give us the visitor's address: the hops in front of us
// vary, so req.ip landed on shared edge addresses. realClientIp reads the
// X-Real-IP header Railway's edge sets instead; it runs before anything that
// reads req.ip (limiters, logs, sign-in events, check-in network test).
app.set('trust proxy', 1);
app.use(realClientIp);

// Local dev is reachable as both localhost and 127.0.0.1; the browser treats
// them as different origins, so allow the twin too. No effect in production.
const allowedOrigins = [
  ...new Set(
    [process.env.CROSS_ORIGIN_URL, process.env.CROSS_ORIGIN_URL?.replace('localhost', '127.0.0.1')].filter(Boolean)
  ),
];

const corsOptions = {
  origin: allowedOrigins.length === 1 ? allowedOrigins[0] : allowedOrigins,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  // Idempotency-Key: Muley's Save and Undo send one, so a press retried after a dropped connection is done once.
  // X-Workspace-Token: the free timetable generator's own workspace token (never a session).
  allowedHeaders: ['Content-Type', 'Authorization', 'X-School-Year', 'Idempotency-Key', 'X-Muley-Client', 'X-Workspace-Token'],
  // Lets the browser read download filenames (CSV/PDF exports) across origins,
  // and which students a QR-card print skipped.
  // The report designer's server preview says its page count and warnings.
  exposedHeaders: ['Content-Disposition', 'X-Request-Id', 'X-Skipped-Students', 'X-Skipped-Count', 'X-Report-Pages', 'X-Report-Warnings'],
};

// core modules
app.use(cors(corsOptions));
// The finance roster import posts the whole roster JSON + customer-map CSV
// (~150 KB for Al Haadi), above the 100 KB default. body-parser skips a body
// it has already parsed, so the global parser below leaves this one alone.
app.use("/api/finance/families/import", express.json({ limit: "2mb" }));
// Report templates carry their uploaded images inline and need more than
// 100 KB; their router parses its own bodies after sign-in, so an anonymous
// caller can never make the server buffer a large body. Starting a school
// (/api/public/school-signup) parses its own too: its bodies carry a code or a
// ticket, and one that can't be read must not end up in the error log.
// Stripe signs the exact bytes it sent, so its webhook must reach the handler
// unparsed. body-parser skips a body it has already read, so the global JSON
// parser below leaves this one alone.
app.use("/api/payments/stripe/webhook", express.raw({ type: "application/json", limit: "1mb" }));
// The same for schools paying SchoolMule, a separate endpoint with its own secret.
app.use("/api/billing/stripe/webhook", express.raw({ type: "application/json", limit: "1mb" }));
// A form response may name hundreds of uploaded files and carry a drawn
// signature. The files themselves go straight to Storage, never through here.
app.use("/api/registration/public", express.json({ limit: "1mb" }));
// One action on the Media Library may name thousands of files by id.
app.use("/api/media-library", express.json({ limit: "1mb" }));
// Prepare next term names every student and class it was asked to add.
app.use("/api/terms/next-term/apply", express.json({ limit: "2mb" }));
// The timetable reader's routes and the planner's swap check and setup save
// read their own bodies (uploads, setups and weeks up to 1 MB) after their
// rate limit, and after sign-in in the planner. Every route with its own
// parser bigger than 100 KB must be listed here, or this one refuses it first.
// School sign-up parses its own, smaller body (10 KB), so it is listed too.
// Routes match without regard to case or a trailing slash, and so does this.
const OWN_BODY_PREFIXES = ["/api/report-templates", "/api/timetable/", "/api/public/school-signup"];
const OWN_BODY_PATHS = new Set([
  "/api/schedule-planner/read",
  "/api/schedule-planner/revise",
  "/api/schedule-planner/check-swap",
  "/api/schedule-planner/apply-setup",
]);
const routePath = (path) => path.toLowerCase().replace(/\/+$/, "");
const ownBody = (path) => OWN_BODY_PATHS.has(routePath(path)) || OWN_BODY_PREFIXES.some((p) => path.toLowerCase().startsWith(p));
const defaultJson = express.json();
const jsonBodies = (req, res, next) => (ownBody(req.path) ? next() : defaultJson(req, res, next));
app.use(jsonBodies);

// 1000 requests a minute per signed-in user (anonymous: per network), on
// every request: a school's users share one public IP (final review I3).
app.use(globalLimiter);
app.use(httpLogger);
// Counts every response for Observe alerts, signed in or not (ALERTS_ENABLED only).
app.use(alertRequestCounter);

app.use("/api/health", healthRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/email", emailRoutes);
app.use("/api/registration/public", registrationPublicRoutes);
// The /signup directory and finding one school by link or search: no sign-in, names and logos only.
app.use("/api/public/schools", publicSchoolsRoutes);
// Starting a school on /start: no sign-in until the school exists. Open only
// where SELF_SERVE_SIGNUP=on.
app.use("/api/public/school-signup", schoolSignupRoutes);
// Google's OAuth callback lands here with no Authorization header, so it must
// be mounted ahead of verifyUser. Non-matching /google/* paths fall through to
// the authenticated registration router below.
app.use("/api/registration/google", googleSheetsPublicRoutes);
// Intuit OAuth callback: no JWT on the redirect, school comes from the signed state.
app.use("/api/finance/qbo", financePublicRoutes);
app.use("/api/schedule/public", schedulePublicRoutes);
// The free timetable generator: no sign-in, rate limited per address. Its
// free workspaces use their own X-Workspace-Token (allowedHeaders above).
app.use("/api/timetable", timetablePublicRoutes);
// A bell device (the tablet by the school's speakers): its own token, no user.
app.use("/api/bells/device", bellsDeviceRoutes);
// Stripe's webhook: no JWT, the request is proven by its signature.
app.use("/api/payments/stripe/webhook", paymentsWebhookRoutes);
app.use("/api/billing/stripe/webhook", billingWebhookRoutes);
// Shop product photos kept on local disk (local development and tests only):
// public, like the Supabase bucket they stand in for. Never mounted in
// production, where SHOP_IMAGES_LOCAL_DIR is unset.
if (process.env.SHOP_IMAGES_LOCAL_DIR) app.use("/api/shop/local-images", shopLocalImagesRoutes);
// The School Shop's public pages: the shop, a cart's quote, placing an order.
// An optional bearer token (a parent, or the school's own shop staff for a preview).
app.use("/api/shop/public", shopPublicRoutes);
// Any signed-in browser may report its own errors, verified or not: an
// unverified or pending account is exactly the one stuck in a redirect loop.
// So it sits ahead of the global guard with a token-only check (bad tokens
// still 401). Not recorded by observeRequest; these are events themselves.
app.use("/api/observe/client-events", verifyUser.tokenOnly, observeClientEventsRoutes);

app.use(verifyUser);
app.use(observeRequest);
// RBAC: req.access (permissions) for every signed-in request, read from the
// database so a role change or an archived account applies at once. Then
// parent views are held to the parent portal's API areas.
app.use(attachAccess);
// A school that stopped paying can read and not write. Only where BILLING=on.
app.use(readOnlySchool);
app.use(parentApiGate);
// Owner-gated console. Cross-school by design: mounted before resolveSchoolYear.
app.use("/api/observe/alerts", requirePlatformOwner, observeAlertsRoutes);
app.use("/api/observe/schools", requirePlatformOwner, observeSchoolsRoutes);
app.use("/api/observe", requirePlatformOwner, observeRoutes);

app.use("/api/school-years", schoolYearRoutes); // year mgmt itself needs no year context
// School entities themselves are also exempt: creating a school is a
// bootstrapping operation (the new school by definition has no years yet),
// and school.controller.js is not school-year-scoped (no req.schoolYear
// usage) — same rationale as /api/school-years above.
app.use("/api/schools", schoolRoutes);
// Setting up a school (Get started, its logo, its sign-up page) is about the
// school itself, not one of its years.
app.use("/api/school-setup", schoolSetupRoutes);
// Grades 9 to 12: the school's own switch and its right to grant credits.
app.use("/api/high-school", highSchoolRoutes);
// The school's plan and what it pays SchoolMule. Open only where BILLING=on.
app.use("/api/billing", billingRoutes);
// AI usage is counted per person and school, not per school year, and the
// web server reports it without a year header: no year context needed.
app.use("/api/ai-usage", aiUsageRoutes);
// School bells belong to no school year.
app.use("/api/bells", bellsRoutes);
// Staff check-in belongs to no school year: a teacher with last year picked still checks in today.
app.use("/api/staff-check-in", staffCheckInRoutes);
// The Media Library belongs to no school year: its folders stay when the year changes.
app.use("/api/media-library", mediaLibraryRoutes);
// Muley. A question about a past school year is a POST, which
// resolveSchoolYear refuses for most staff: the assistant resolves the year
// itself and its tools still go through the year rules of the routes they call.
app.use("/api/assistant", assistantRoutes);
app.use(resolveSchoolYear);
app.use("/api/high-school", secondaryRoutes);

// Bring in your lists: a batch belongs to the school year it was dropped in.
// Open only where LIST_IMPORT=on.
app.use("/api/list-import", listImportRoutes);

app.use("/api/users", userRoutes);
app.use("/api/admin/roles", staffRoleRoutes);
app.use("/api/admin/users", adminUserRoutes);
app.use("/api/admin/approvals", adminApprovalRoutes);
app.use("/api/admin/student-requests", adminStudentRequestRoutes);
app.use("/api/admin/overview", adminOverviewRoutes);
app.use("/api/students", studentRoutes);
app.use("/api/student-custom-fields", studentCustomFieldsRoutes);
app.use("/api/classes", classRoutes);
app.use("/api/assessments", assessmentRoutes);
app.use("/api/assessment-publications", assessmentPublishRoutes);
app.use("/api/teachers", teacherRoutes);
app.use('/api/studentAssessments', studentAssessmentRoutes);
app.use("/api/attendance", attendanceRoutes);
app.use("/api/report-cards", reportCardRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/parent-students", parentStudentRoutes);
app.use("/api/parents", parentRoutes);
app.use("/api/staff", staffRoutes);
app.use("/api/terms", termRoutes);
app.use("/api/reports", reportsRoutes);
app.use("/api/progress-reports", progressReportsRoutes);
app.use("/api/comment-banks", commentBankRoutes);
app.use("/api/excluded-assessments", excludedAssessmentRoutes);
app.use("/api/school-assets", schoolAssetRoutes);
app.use("/api/report-comments", reportCommentsRoutes);
app.use("/api/report-emails", reportEmailRoutes);
app.use("/api/report-generation", reportGenerationRoutes);
app.use("/api/teacher-attendance", teacherAttendanceRoutes);
app.use("/api/patch-notes", patchNoteRoutes);
app.use("/api/tours", tourRoutes);
app.use("/api/jk", jkRoutes);
app.use("/api/sk", skRoutes);
app.use("/api/registration", registrationRoutes);
app.use("/api/student-views", studentViewRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/calendar-events", schoolCalendarRoutes);
app.use("/api/agendas", agendaRoutes);
app.use("/api/schedule-planner", schedulePlannerRoutes);
app.use("/api/parent-portal", parentPortalRoutes);
app.use("/api/meetings", meetingsRoutes);
app.use("/api/messaging", messagingRoutes);
app.use("/api/announcements", announcementRoutes);
app.use("/api/admin/student-accounts", studentAccountRoutes);
app.use("/api/admin/classroom-settings", classroomSettingsRoutes);
app.use("/api/classroom", classroomRoutes);
app.use("/api/student", studentPortalRoutes);
app.use("/api/profile", profileRoutes);
app.use("/api/finance", financeRoutes);
app.use("/api/payments", paymentsRoutes);
app.use("/api/shop", shopRoutes);
app.use("/api/report-templates", reportTemplateRoutes);
app.use("/api/certificate-templates", certificateTemplateRoutes);

// Global error handler — must be after all routes
app.use(errorHandler);

// Export app for testing
module.exports = app;

// Only start the server if this file is run directly
if (require.main === module) {
  // app start up
  const PORT = process.env.PORT || 4000;
  app.listen(PORT, () => {
      logger.info(`server is running on port ${PORT}`)
      logger.info(`cross origin enabled for ${process.env.CROSS_ORIGIN_URL}`)
  });

  // School names for the emails this process sends.
  require("./services/schools/nameCache").start();

  // Drains the Google Sheets sync outbox. Deliberately started here rather
  // than at module load: every test suite requires this file, and a poller
  // started on import would leave timers running across the whole suite.
  require("./services/google/sheetSyncWorker").startWorker();
  require("./services/finance/financeSyncWorker").startWorker();
  // Acts on what Stripe tells us. Only where STRIPE_SECRET_KEY is set.
  require("./services/payments/paymentsWorker").startWorker();
  // Emails about trials, plans and payments, once a day. Only where BILLING=on
  // and BILLING_WORKER=on (Railway): a local backend uses the prod database.
  require("./services/billing/worker").startWorker();
  require("./services/schedulePlanner/goLiveWorker").startWorker();
  require("./services/messageNotifier").startWorker();
  require("./services/observe/eventBuffer").start();
  require("./services/observe/retentionWorker").startWorker();
  // Muley conversations past their school's retention period.
  require("./services/assistant/retentionWorker").startWorker();
  // The rows of lists brought in more than 30 days ago.
  require("./services/listImport/retentionWorker").startWorker();
  // Emails and pushes the owner when production misbehaves. Only where
  // ALERTS_ENABLED=true (Railway): a local backend uses the prod database.
  require("./services/observe/alerts/worker").startWorker();
  // Prints queued report cards and progress reports. Only where
  // REPORT_GENERATION_WORKER=true (Railway): a local backend uses the prod database.
  require("./services/reportGeneration/worker").startWorker();
  // Emails a school whose bell device stopped. Only where BELLS_WORKER=true
  // (Railway): a local backend uses the prod database.
  require("./services/bells/healthWorker").startWorker();
  // Deletes form files whose response is gone or was never sent. Railway only
  // (or FORM_FILES_WORKER=true): a local backend can't reach the storage.
  require("./services/forms/cleanup").startWorker();
  // Empties old trash and erases deleted Media Library files. Railway only (or MEDIA_LIBRARY_WORKER=true).
  require("./services/media/cleanup").startWorker();
  // Pushes staff check-in reminders. Only where STAFF_CHECK_IN_REMINDERS=true
  // (Railway): a local backend uses the prod database.
  require("./services/staffCheckIn/reminderWorker").startWorker();

  // A crash should leave a trace in error_events before Railway restarts us.
  process.on("unhandledRejection", (reason) => {
    logger.error({ err: reason instanceof Error ? reason : new Error(String(reason)), source: "process" }, "Unhandled promise rejection");
  });
  process.on("uncaughtException", (err) => {
    logger.fatal({ err, source: "process" }, "Uncaught exception; exiting");
    require("./services/observe/eventBuffer").flushNow().finally(() => process.exit(1));
  });
}