// services/assistant/guide/catalog.js
//
// The site guide: where each thing in SchoolMule lives and how to get
// there, so Muley can answer "where are the report templates?" or "how do I
// leave a student out of the class average?" with a link and the steps.
//
// One entry per thing a person might look for:
//   title     what the page or action is called in the app
//   words     other words people use for it (matched by find)
//   path      the page, as the web app and the mobile app both route it;
//             ":classId" is filled in when the conversation has a class
//   needs     who can open it: 'staff' (any teacher or admin), 'fullAdmin',
//             'parent', or the permission keys of config/permissions.js (any one)
//   own       the person's own page or setting (My signature, My Attendance):
//             it ranks first when they ask about "my" something
//   steps     how to get there by hand, in the app's own labels
//   highSchool  only a school with Grades 9 to 12 has it (tools/staff/guide.js
//             leaves it out for any other)
//   muley     the Muley tool that can do it, when there is one; a list
//             gives the tool to name first where the conversation has it
//             (a change tool only where the school allows changes)
//
// The sidebar and Admin Panel labels here are the ones in
// schoolmule/src/components/sidebar/Sidebar.tsx and src/lib/adminPanelNav.ts;
// the permissions mirror ROUTE_RULES in src/lib/permissions.ts. When a page
// is added, renamed or moved there, change it here too.

const STAFF = 'staff';
const FULL_ADMIN = 'fullAdmin';
// The parent portal's pages (and a parent's own Settings): found only by a
// parent, and only for them.
const PARENT = 'parent';

const ENTRIES = [
  // ── Everyday ────────────────────────────────────────────────
  { id: 'dashboard', title: 'Dashboard', words: ['home', 'overview', 'briefing', 'today'], path: '/dashboard', needs: STAFF,
    steps: ['In the sidebar, choose Dashboard.'] },
  { id: 'classes', title: 'Classes', words: ['class list', 'my classes', 'create class', 'new class', 'classwork'], path: '/classes', needs: STAFF, own: true,
    steps: ['In the sidebar, choose Classes.', 'Open a class to see its classwork, students and settings.'], muley: 'list_classes' },
  { id: 'gradebook', title: 'Gradebook', words: ['grades', 'marks', 'scores', 'enter grades', 'assessments', 'quiz marks', 'test marks', 'grading'], path: '/gradebook', classPath: '/gradebook/:classId', needs: STAFF,
    steps: ['In the sidebar, choose Classes and open the class.', 'Go to its gradebook: each student is a row and each assessment a column.', 'Type a score in a cell; it saves by itself.'], muley: ['propose_scores', 'get_gradebook'] },
  { id: 'class-attendance', title: 'Class Attendance', words: ['attendance', 'take attendance', 'roll', 'register', 'absent', 'late', 'present'], path: '/attendance/class', classPath: '/attendance/class/:classId', needs: STAFF,
    steps: ['In the sidebar, open Attendance and choose Class Attendance.', 'Pick the class and the day, mark each student, then Save.', 'For a student who is absent or late you can choose Add reason to pick a reason and type a note for staff.'], muley: ['propose_class_attendance', 'get_class_attendance'] },
  { id: 'general-attendance', title: 'General Attendance', words: ['daily attendance', 'whole school attendance', 'homeroom attendance', 'morning attendance', 'take attendance', 'mark present', 'mark absent', 'absent today', 'late today', 'roll call'], path: '/attendance/general', needs: ['attendance.daily'],
    steps: ['In the sidebar, open Attendance and choose General Attendance.', 'Pick the day, mark each student, then Save. Each mark is also copied into the student\'s classes for that day.', 'For a student who is absent or late you can choose Add reason to pick a reason and type a note for staff.'], muley: ['propose_general_attendance', 'get_daily_attendance'] },
  { id: 'students', title: 'Students', words: ['student list', 'directory', 'student profile', 'add student', 'archive student', 'deleted students', 'custom fields', 'homeroom', 'assign homeroom', 'homeroom teacher', 'no homeroom', 'export students', 'student spreadsheet', 'download the student list', 'class list in excel'], path: '/students', needs: ['students'],
    steps: ['In the sidebar, choose Students.', 'Open a student to see their profile.', 'To give many students a homeroom teacher, pick a grade, press Assign homeroom (shown while someone in the list has none), tick the students and press Choose teacher.', 'To save the list as a spreadsheet, press Export and tick the columns you want. Administrators have Export, and so does anyone whose role includes Export students.'] },
  { id: 'messages', title: 'Messages', words: ['inbox', 'message a parent', 'send a message', 'message parents', 'email a parent', 'contact a parent', 'write to a parent', 'talk to a parent', 'reach a family', 'text a parent', 'whatsapp a parent', 'conversations', 'chat with parents'], path: '/messages', needs: STAFF,
    steps: ['In the sidebar, choose Messages.', 'Choose New message, pick the student, and write to their family.'] },
  { id: 'media-library', title: 'Media Library', words: ['photos', 'pictures', 'photo library', 'shared drive', 'school files', 'upload photos', 'school photos', 'albums', 'event photos', 'shared folder', 'shared with me', 'share a folder', 'share photos with staff', 'videos', 'upload a video', 'share photos with parents', 'share photos with families', 'photo album for parents', 'approve photos', 'hide a photo from families', 'stop sharing photos'], path: '/media-library', needs: STAFF,
    steps: ['In the sidebar, choose Media Library. Teachers and admins have it; with another role it shows when the role includes it or once something is shared with you. If it isn’t there, ask a school admin.', 'You see what you added and what is shared with you. Shared with me lists what others have shared.', 'Choose New to make a folder, upload files or upload a whole folder. On a computer you can also drag files and folders onto the page. A video can be played a few minutes after it is added.', 'Click a file to select it and double-click to open it; on a phone, press and hold to select. Select all takes everything in the folder.', 'To share, right-click a file or folder and choose Share, then pick staff or All staff and what they can do. Copy link gives a link for staff at your school.', 'Move, download, pin or delete what is selected, or drag it onto a folder. Undo is at the bottom left, and deleted files stay in Trash for 30 days.', 'Someone who manages the library can share a folder with families: right-click it, choose Share with families, pick classes, grades or the whole school, look at the preview, then Share. Photos and videos added later wait: open the folder and choose Review to approve or hide them. Stop sharing is in the same window. If the choice isn’t there, sharing with families is off for the school.'] },
  { id: 'announcements', title: 'Announcements', words: ['announce', 'new announcement', 'post an announcement', 'notice to parents', 'tell every family', 'read receipts'], path: '/messages', needs: STAFF,
    steps: ['In the sidebar, choose Messages, then the Announcements tab.', 'Choose New announcement, pick who it is for (A class, A grade, Whole school or Custom), write it, then Post announcement.', 'Whole school needs the School announcements permission; A grade is for admins and homeroom teachers.'] },
  { id: 'analytics', title: 'Analytics', words: ['averages', 'at risk', 'trends', 'insights', 'performance', 'term comparison'], path: '/analytics', needs: ['analytics'],
    steps: ['In the sidebar, choose Analytics.'], muley: ['get_students_needing_attention', 'get_class_insights'] },
  { id: 'report-cards', title: 'Report Cards', words: ['generate report cards', 'report card comments', 'term reports', 'print report cards', 'download report cards', 'email report cards'], path: '/report-cards', needs: ['report_cards'],
    steps: ['In the sidebar, choose Report Cards and pick the term.', 'Select the students (or all of them), then choose Save PDFs to download them for printing, or Email to send them to families.'] },
  { id: 'reports', title: 'Reports', words: ['progress reports', 'generate progress reports', 'email progress reports', 'student summary', 'interim report'], path: '/reports', needs: ['report_cards'],
    steps: ['In the sidebar, choose Reports.', 'Progress Reports and Student Summary are inside it.'] },
  { id: 'student-views', title: 'Student Views', words: ['saved lists', 'filters', 'student groups'], path: '/student-views', needs: ['students'],
    steps: ['In the sidebar, choose Student Views.'] },
  { id: 'school-schedule', title: 'School Schedule', words: ['timetable', 'periods', 'whole school schedule'], path: '/school-schedule', needs: STAFF,
    steps: ['In the sidebar, choose School Schedule.'] },
  { id: 'my-schedule', title: 'My Schedule', words: ['my timetable', 'my periods'], path: '/my-schedule', needs: STAFF, own: true,
    steps: ['On the web, choose Today\'s schedule in the sidebar, then View full schedule.', 'In the phone app, press Full schedule on your home screen.'] },
  { id: 'absences', title: 'Absences', words: ['absence reasons', 'excused absences', 'unexcused absences', 'why was a student absent', 'list of absences', 'export absences', 'absence notes', 'late list', 'attendance export'], path: '/attendance/absences', needs: ['attendance.daily'],
    steps: ['In the sidebar, open Attendance and choose Absences.', 'Pick the dates, then narrow by reason, excused or unexcused, grade or name.', 'Export CSV saves the list you see.'] },
  { id: 'my-attendance', title: 'My Attendance', words: ['check in', 'check out', 'clock out', 'my hours', 'sign in for work', 'clock in', 'my pay', 'pay day', 'next pay day', 'when do i get paid', 'paid', 'pay history', 'previous pay days', 'hours this pay period', 'paycheque', 'payday'], path: '/my-attendance', needs: STAFF, own: true,
    steps: ['In the sidebar, choose My Attendance.', 'Check in, Check out and Absent are at the top; at a school that checks its Wi-Fi, check in on the school Wi-Fi.', 'Your next pay day comes next, with your hours and days worked so far; Previous pay days are further down.'] },
  { id: 'staff-attendance', title: 'Staff Attendance', words: ['staff hours', 'staff pay periods', 'pay periods for all staff', 'staff pay schedule', 'teacher attendance', 'hours sheet', 'every teacher hours', 'who checked in', 'staff check-in times', 'late staff', 'export check-in times', 'school wifi', 'wifi not needed', 'check-in settings', 'fix a check-in'], path: '/staff-attendance', needs: ['staff_attendance'],
    steps: ['In the sidebar, choose Staff Attendance.', 'Today shows who has checked in and out, and Fix changes a tap with a reason.', 'Check-in settings holds the school Wi-Fi, days the Wi-Fi isn\'t needed, start times and reminders; Export check-in times gives an Excel file.'] },
  { id: 'tuition', title: 'Tuition', words: ['finance', 'invoices', 'fees', 'payments', 'quickbooks', 'families'], path: '/finance/tuition', needs: ['finance'],
    steps: ['In the sidebar, open Finance and choose Tuition.'] },
  { id: 'tuition-statements', title: 'Tuition statements', words: ['tuition statement', 'statement of account', 'balance statement', 'tuition report', 'term report', 'how much a family owes', 'email balances', 'send balances to parents', 'paid in full', 'outstanding balance letter', 'fees owing'], path: '/finance/tuition/statements', needs: ['finance'],
    steps: ['In the sidebar, open Finance, choose Tuition, then Statements.', 'Pick the period (a month, a run of months, a term or the whole year) and which families; each family\'s PDF says what it owes or that it is paid in full.', 'Preview each family, send a test to yourself, then Send. History shows each send with Retry, Resend and the PDF as sent.'] },
  { id: 'payments', title: 'Payments', words: ['stripe', 'connect stripe', 'online payments', 'take payments online', 'collect payments', 'trip fees', 'book money', 'payouts', 'card payments'], path: '/finance/payments', needs: ['finance'],
    steps: ['In the sidebar, open Finance and choose Payments.', 'Choose Connect Stripe and fill in Stripe\'s sign-up; Stripe sends you back here when you are done.', 'Money goes straight to the school\'s bank account. Turn off payments stops online payments and leaves the Stripe account as it is.'] },
  { id: 'settings', title: 'Settings', words: ['my account', 'account settings', 'password', 'change password', 'reset password', 'forgot password', 'username', 'change username', 'phone number', 'notifications', 'profile photo', 'avatar', 'delete my account'], path: '/settings', needs: STAFF, own: true,
    steps: ['At the bottom of the sidebar, choose Settings.', 'Your photo and avatar are at the top; Change Username, Phone number, My signature and Change Password each have their own card.'] },
  { id: 'my-signature', title: 'My signature', words: ['signature', 'upload signature', 'draw signature', 'sign report cards', 'signature on report cards', 'signature on progress reports', 'kindergarten signature', 'jk sk signature'], path: '/settings', needs: STAFF, own: true,
    steps: ['At the bottom of the sidebar, choose Settings.', 'Under My signature, choose Draw signature, or Upload image for a photo or scan of it.', 'It prints on every JK and SK progress report and report card where you are the teacher or the teacher assistant. Generate a report again to pick up a change.'] },
  { id: 'whats-new', title: "What's New", words: ['release notes', 'updates', 'patch notes'], path: '/whats-new', needs: STAFF,
    steps: ["In the sidebar, choose What's New."] },
  // Titled "Help", not the page's "Help and contact": a title word counts most, and "contact" is what people ask about parents and teachers.
  { id: 'support', title: 'Help', button: 'Open Help and contact', words: ['help', 'contact support', 'contact schoolmule', 'report a problem', 'text schoolmule', 'whatsapp', 'guides'], path: '/support', needs: STAFF,
    steps: ['In the sidebar, choose Help.', 'Text, WhatsApp or email SchoolMule, or send a message from the page.'] },

  // ── Forms ───────────────────────────────────────────────────
  { id: 'forms', title: 'Form Builder', words: ['forms', 'registration form', 'create a form', 'sign-up form'], path: '/admin-panel/forms', needs: ['forms'],
    steps: ['In the sidebar, open Forms and choose Form Builder.'] },
  { id: 'form-submissions', title: 'Form Submissions', words: ['registrations', 'applications', 'responses', 'import students from a form'], path: '/admin-panel/forms/submissions', needs: ['forms'],
    steps: ['In the sidebar, open Forms and choose Submissions.'] },

  // ── A school that made itself ───────────────────────────────
  { id: 'get-started', title: 'Get started', words: ['setup checklist'], path: '/get-started', needs: FULL_ADMIN,
    steps: ['In the sidebar, choose Get started: the checklist for setting up a new school.', 'Hide this page takes it out of the sidebar. To bring it back, open Admin Panel, choose School Settings, then Show the setup checklist again.'] },

  // ── Admin Panel: People ─────────────────────────────────────
  { id: 'users', title: 'Users', words: ['staff accounts', 'parent accounts', 'invite a teacher', 'add a teacher', 'add a parent', 'add a user', 'invite parents', 'invite every parent', 'add many parents', 'archive a user'], path: '/admin-panel/users', needs: ['users'],
    steps: ['In the sidebar, open Admin Panel.', 'Under People, choose Users.', 'To add anyone, press Add people and choose Teachers and staff, or Parents. A parent is added together with their children.', 'Under Parents, From your student files invites the parents already written on your students’ files, all at once.'] },
  { id: 'staff-directory', title: 'Staff Directory', words: ['staff directory', 'add to the staff directory', 'staff list', 'staff contact list', 'contact list for parents', 'staff contacts in the parent portal', 'staff phone numbers', 'contact hours', 'edit staff contact info', 'sync teachers', 'add all teachers to the directory', 'link a teacher account'], path: '/admin-panel/staff-directory', needs: ['users'],
    steps: ['In the sidebar, open Admin Panel.', 'Under People, choose Staff Directory.', 'Press Sync with staff accounts to add teachers from their accounts (their classes and homeroom then stay up to date by themselves), or Add staff member for someone without an account. Families see this list under Staff Directory in the parent portal.'] },
  { id: 'roles', title: 'Roles', words: ['permissions', 'access', 'office staff role', 'what can teachers do'], path: '/admin-panel/roles', needs: FULL_ADMIN,
    steps: ['In the sidebar, open Admin Panel.', 'Under People, choose Roles.'] },
  { id: 'student-accounts', title: 'Student accounts', words: ['student logins', 'student portal accounts', 'invite all students', 'create student accounts', 'qr cards', 'student passwords', 'reset a student password'], path: '/admin-panel/student-accounts', needs: ['users'],
    steps: ['In the sidebar, open Admin Panel.', 'Under People, choose Student accounts.', 'Invite all who are ready sends an invite to every student with an email and no login yet. Import emails adds the emails from a list.'] },
  { id: 'sign-up-page', title: 'Sign-up page', words: ['signup page', 'sign-up link', 'signup link', 'where parents sign up', 'sign-up poster', 'sign-up code'], path: '/admin-panel/sign-up-page', needs: ['users'],
    steps: ['In the sidebar, open Admin Panel.', 'Under People, choose Sign-up page.', 'Copy the link, download the QR code, or print the poster. Whoever signs up there waits under User Approvals until you approve them.'] },
  { id: 'approvals', title: 'User Approvals', words: ['pending sign-ups', 'pending signups', 'approve a parent', 'approve a teacher', 'new accounts'], path: '/admin-panel/approvals', needs: ['users'],
    steps: ['In the sidebar, open Admin Panel.', 'Under People, choose User Approvals.'] },
  { id: 'relations', title: 'Parent Relations', words: ['link a parent to a student', 'add a parent to a student', 'guardians', 'siblings', 'parent links'], path: '/admin-panel/relations', needs: ['users'],
    steps: ['In the sidebar, open Admin Panel.', 'Under People, choose Parent Relations.', 'Press Add parents to add a parent and their children together. For a parent who already has an account, press Link an account.'] },
  { id: 'all-messages', title: 'All Messages', words: ['every conversation', 'school inbox', 'monitor messages'], path: '/admin-panel/messages', needs: ['messages.all'],
    steps: ['In the sidebar, open Admin Panel.', 'Under People, choose All Messages.'] },

  // ── Admin Panel: School setup ───────────────────────────────
  { id: 'school-settings', title: 'School Settings', words: ['school name', 'principal', 'school board', 'address', 'grading scale', 'student custom fields', 'weekly summary for parents', 'classroom and parent emails', 'class emails'], path: '/admin-panel/school-settings', needs: ['school_setup'],
    steps: ['In the sidebar, open Admin Panel.', 'Under School setup, choose School Settings.', 'Classroom & parent emails there covers student sign-in, class emails and the weekly summary for parents.'] },
  { id: 'list-import', title: 'Bring in your lists', words: ['import a list', 'import a spreadsheet', 'import students', 'import staff', 'import parents', 'import classes', 'upload a student list', 'upload a class list', 'excel file', 'csv file', 'add many students at once', 'undo an import'], path: '/admin-panel/import', needs: FULL_ADMIN,
    steps: ['In the sidebar, open Admin Panel.', 'Under School setup, choose Bring in your lists.', 'Drop in your spreadsheets of students, staff, parents or classes (.xlsx or .csv) and check what each column goes to.', 'Choose Check to see what would come in, then Bring them in. An import can be undone for 30 days.', 'For one kind alone there is a shorter way on the website: Import students on Students, Import classes on Classes, and Add people on Users for staff and parents.'] },
  { id: 'plan-and-billing', title: 'Plan and billing', words: ['choose a plan', 'upgrade', 'subscription', 'subscribe', 'pricing', 'what schoolmule costs', 'free trial', 'credit card', 'cancel schoolmule', 'read-only'], path: '/admin-panel/billing', needs: FULL_ADMIN,
    steps: ['In the sidebar, open Admin Panel.', 'Under School setup, choose Plan and billing.', 'Pick monthly or yearly, then Choose this plan, and pay by card on the same page. In the free trial, the card is charged when the trial ends.', 'With a plan, the same page has Update card, Pay now when a payment is due, your invoices, Change plan and Cancel plan. A plan you cancelled can be kept with Keep my plan.', 'If your price was agreed with SchoolMule, there is no plan to choose: the page shows what was agreed, and you add your card there.'] },
  { id: 'new-school-year', title: 'New school year', words: ['rollover', 'roll over', 'next year', 'next school year', 'start the new year', 'end of year', 'year end', 'promote students', 'school years'], path: '/admin-panel/school-settings/new-year', needs: ['school_setup'],
    steps: ['In the sidebar, open Admin Panel.', 'Under School setup, choose School Settings.', 'Under School Years, choose New school year.', 'The wizard goes through Year, Students, Classes, and Terms & extras, then a Review, before it creates the year.'] },
  { id: 'prepare-next-term', title: 'Prepare next term', words: ['next term', 'prepare term 2', 'start term 2', 'second term', 'copy classes to term 2', 'new term classes', 'move classes to the next term', 'term 2 classes'], path: '/admin-panel/school-settings/next-term', needs: ['school_setup'],
    steps: ['In the sidebar, open Admin Panel.', 'Under School setup, choose School Settings.', 'Under Academic Terms, choose Prepare beside the next term.', 'It lists the classes and students the next term is missing. Untick anything you don\'t want, then press Prepare.', 'When the term starts, set it to Active under Academic Terms.'] },
  { id: 'school-calendar', title: 'School Calendar', words: ['holidays', 'pa days', 'events', 'term dates', 'school days'], path: '/admin-panel/school-calendar', needs: ['school_setup'],
    steps: ['In the sidebar, open Admin Panel.', 'Under School setup, choose School Calendar.'] },
  { id: 'school-bells', title: 'School Bells', words: ['school bell', 'ring the bell', 'ring now', 'bell times', 'bell system', 'automatic bells', 'recess bell', 'dismissal bell', 'early dismissal bell', 'bell sound', 'bell tablet', 'pa system', 'turn off the bells', 'upload a sound', 'athan', 'adhan', 'azan', 'trim a sound'], path: '/admin-panel/bells', needs: ['bells'],
    steps: ['In the sidebar, open Admin Panel.', 'Under School setup, choose School Bells.', 'Add bells one at a time, or fill them in from the timetable.', 'For your own sound (an athan, a song), choose Upload under Sounds: an mp3 or wav up to 20 MB and 10 minutes. Drag either end to keep the part that plays, then set the bell to ring for Whole sound.', 'On the tablet or phone by the speakers, open the SchoolMule app and tap School bell device on the sign-in screen (on a computer, open schoolmule.ca/bell). Type the code from Add a bell device, then tap Start bells.'] },
  { id: 'school-assets', title: 'School Assets', words: ['logo', 'stamp', 'school stamp', 'seal', 'principal signature', 'branding', 'restore the old stamp', 'earlier versions', 'stamp on report cards', 'stamp at the bottom of progress reports', 'logo on report cards', 'principal signature on report cards'], path: '/admin-panel/school-assets', needs: ['school_setup'],
    steps: ['In the sidebar, open Admin Panel.', 'Under School setup, choose School Assets.', 'Pick a file under the logo, the principal signature or the stamp, then Upload. Report cards and progress reports use the new one from then on. The file you replace is kept under Earlier versions, where you can restore it.'],
    muley: 'propose_school_asset' },
  { id: 'attendance-reasons', title: 'Attendance Reasons', words: ['absence reasons', 'reasons list', 'add a reason', 'excused or unexcused', 'reason for absence'], path: '/admin-panel/attendance-reasons', needs: ['school_setup'],
    steps: ['In the sidebar, open Admin Panel.', 'Under School setup, choose Attendance Reasons.', 'Add, rename or reorder reasons, and say whether each is excused. A reason that is on saved attendance can be retired but not deleted.'] },
  { id: 'certificate-templates', title: 'Certificate Templates', words: ['certificates', 'certificate design', 'certificate template', 'award certificate', 'honour roll certificate', 'certificate colours', 'print certificates'], path: '/admin-panel/certificate-templates', needs: ['school_setup'],
    steps: ['In the sidebar, open Admin Panel.', 'Under School setup, choose Certificate Templates.', 'Choose New template, pick a look, then change the colours, wording, date and signers. The first template you save becomes the default.', 'To print, open a Student View and choose Certificates: pick the template and the paper, then download or email.'] },
  { id: 'report-templates', title: 'Report Templates', words: ['report card design', 'report layout', 'progress report template', 'comment limits', 'word limits', 'lock comments for review', 'reopen comments', 'subject headings'], path: '/admin-panel/report-templates', needs: ['school_setup'],
    steps: ['In the sidebar, open Admin Panel.', 'Under School setup, choose Report Templates.', 'Word limits for comments and Lock comments for review are on its Comments tab.'] },

  // ── High school (Grades 9 to 12) ────────────────────────────
  // Any school can switch it on, so this one is never left out.
  { id: 'high-school', title: 'High school settings', words: ['grades 9 to 12', 'grade 9', 'grade 12', 'turn on high school', 'switch on high school', 'bsid', 'ministry school number', 'secondary school'], path: '/admin-panel/school-settings', needs: ['school_setup'], button: 'Open School Settings',
    steps: ['In the sidebar, open Admin Panel.', 'Under School setup, choose School Settings and find High school.', 'Tick We teach high school grades, pick the highest grade and save. Your other grades stay as they are.', 'If your school grants Ontario credits, ask for them there: SchoolMule confirms it with you.'] },
  { id: 'high-school-terms', title: 'High school terms', words: ['semester dates', 'separate terms for high school', 'different term dates', 'semesters', 'terms for grades 9 to 12'], path: '/admin-panel/school-settings', needs: ['school_setup'], highSchool: true, button: 'Open School Settings',
    steps: ['In the sidebar, open Admin Panel and choose School Settings.', 'Under Academic Terms, choose Add Term and set Grades to Only Grades 9 to 12. Your other terms are then for the other grades, and each has its own active term.', 'High school classes and reporting periods still in the other terms are listed there: choose Move them.'] },
  { id: 'courses', title: 'Courses', words: ['course list', 'course code', 'add a course', 'ministry courses', 'credit courses', 'how a course mark is made up'], path: '/admin-panel/courses', needs: ['school_setup', 'classes.manage'], highSchool: true,
    steps: ['In the sidebar, open Admin Panel.', 'Under High school, choose Courses.', 'Choose Add course and find it on the Ministry\'s list, or add one of your own. Then pick the course when you add a class.'] },
  { id: 'course-marks', title: 'Course marks', words: ['reporting periods', 'midterm marks', 'final marks', 'lock marks', 'unlock marks', 'submitted marks', 'correct a locked mark'], path: '/admin-panel/course-marks', needs: ['school_setup', 'high_school_records'], highSchool: true,
    steps: ['In the sidebar, open Admin Panel.', 'Under High school, choose Course marks and pick the reporting period.', 'Open a class its teacher has submitted, check the marks and lock them. Locked marks are what report cards print, and a final mark goes on the student\'s record with its credit.'] },
  { id: 'report-card-marks', title: 'Submit course marks', words: ['report card marks', 'submit marks', 'submit midterm marks', 'submit final marks', 'learning skills for a course', 'course comments', 'grade 9 report card comments'], path: '/classes', classPath: '/classes/:classId?tab=grades&sub=course-marks', needs: STAFF, highSchool: true, button: 'Open Classes', classButton: 'Open Report card marks',
    steps: ['In the sidebar, choose Classes and open the class.', 'Choose Grades, then Report card marks, and pick the reporting period.', 'Check each mark, add learning skills and a comment, then submit them. The office locks them.'] },
  { id: 'student-credits', title: 'Diploma progress and transcripts', words: ['credits', 'ossd', 'community hours', 'volunteer hours', 'literacy requirement', 'osslt', 'transcript', 'ost', 'credits earned', 'credits from another school', 'graduation requirements'], path: '/students', needs: ['students'], highSchool: true, button: 'Open Students',
    steps: ['In the sidebar, choose Students and open the student.', 'Choose the High school tab: credits, courses, what is left for the diploma, and community hours.', 'With the High school records permission you can add credits from another school, hours and requirements there, and issue a transcript.'] },

  // ── Admin Panel: Planning ───────────────────────────────────
  { id: 'schedule-planner', title: 'Schedule Planner', words: ['build the timetable', 'schedule builder', 'assign periods', 'rooms'], path: '/admin-panel/schedule-planner', needs: ['scheduling'],
    steps: ['In the sidebar, open Admin Panel.', 'Under Planning, choose Schedule Planner.'] },
  { id: 'agendas', title: 'Agenda Editor', words: ['student agenda', 'planner pages', 'agenda book'], path: '/admin-panel/agendas', needs: ['scheduling'],
    steps: ['In the sidebar, open Admin Panel.', 'Under Planning, choose Agenda Editor.'] },
  { id: 'my-meetings', title: 'My Meetings', words: ['my meetings', 'parent teacher meeting', 'meeting with a parent', 'parent interview', 'who booked me', 'my bookings', 'close my times', 'open my times', 'print my day', 'my hours'], path: '/my-meetings', needs: STAFF, own: true,
    steps: ['In the sidebar, choose My Meetings (it shows while a meetings round is on).', 'See each day\'s times and who booked them, close or reopen your own open times and hours, and Print my day.', 'Families book the times themselves from the parent portal; the office sets up the round.'] },
  { id: 'meetings', title: 'Parent–Teacher Meetings', words: ['interviews', 'conference night', 'book meetings', 'meeting slots', 'set up parent teacher meetings', 'set up interviews', 'meeting days', 'meetings round', 'booking for families', 'all meetings', 'every teacher\'s meetings'], path: '/admin-panel/parent-teacher-meetings', needs: ['scheduling'],
    steps: ['In the sidebar, open Admin Panel.', 'Under Planning, choose Parent–Teacher Meetings.'] },

  // ── Things done inside a page ───────────────────────────────
  { id: 'class-average-exclusion', title: 'Leave a student out of the class average', button: 'Open the gradebook', classButton: 'Open the class', words: ['omit a student from the class average', 'exclude from average', 'who counts in the class average', 'do not count a student', 'class statistics', 'median', 'rank'], path: '/classes', classPath: '/classes/:classId', needs: STAFF,
    steps: ['Open the class and go to its Settings.', 'Under Class options, choose "Who counts in the class average".', 'Switch the student off. They keep every mark and their own term grade; they are only left out of the class average, median and rank.', 'To leave a student out of one assessment only, open the gradebook, open that cell\'s menu and choose "Leave out of the class average".'],
    muley: 'propose_class_average_exclusion' },
  { id: 'create-classwork', title: 'Post an assignment or quiz', button: 'Open Classes', classButton: 'Open the class', words: ['new assignment', 'add an assignment', 'create an assignment', 'post an assignment', 'assign homework', 'add homework', 'homework', 'online quiz', 'post a quiz', 'material', 'post a link', 'share a file with the class'], path: '/classes', classPath: '/classes/:classId', needs: STAFF,
    steps: ['In the sidebar, choose Classes and open the class.', 'Go to its Classwork tab and choose Create, then Assignment (students turn something in online), Quiz (online questions, graded for you) or Material (a file or link, no grade).', 'Fill it in and Post. For a test you mark yourself, choose Assessment instead.'] },
  { id: 'create-assessment', title: 'Create an assessment', button: 'Open the gradebook', words: ['new assessment', 'add an assessment', 'add a test', 'new test', 'new quiz', 'add a quiz', 'add a column to the gradebook', 'new gradebook column'], path: '/gradebook', classPath: '/gradebook/:classId', needs: STAFF,
    steps: ['In the sidebar, choose Classes and open the class.', 'Go to its Grades tab and choose Create assessment. (In the Classwork tab, Create, then Assessment, does the same.)', 'Fill in its Name, what it Counts toward and what it is Marked out of, then Post. It shows as a new column in the gradebook.'] },
  { id: 'export-gradebook', title: 'Export the gradebook', button: 'Open the gradebook', words: ['export grades', 'export marks', 'download grades', 'download marks', 'download the gradebook', 'excel', 'spreadsheet', 'xlsx'], path: '/gradebook', classPath: '/gradebook/:classId', needs: STAFF,
    steps: ['In the sidebar, choose Classes and open the class.', 'Go to its Grades tab (Scores).', 'Choose Export: the class\'s gradebook downloads as a spreadsheet.'] },
  { id: 'excuse-assessment', title: 'Excuse a student from an assessment, or mark it missing', button: 'Open the gradebook', words: ['excused', 'exempt', 'missing work', 'did not hand in', 'absent for the test'], path: '/gradebook', classPath: '/gradebook/:classId', needs: STAFF,
    steps: ['Open the class\'s gradebook.', 'Open the menu on the student\'s cell for that assessment.', 'Choose Excused (it never counts) or Missing (it counts as zero).'],
    muley: 'propose_scores' },
  { id: 'publish-grades', title: 'Publish grades to parents', button: 'Open the gradebook', words: ['release marks', 'send grades home', 'parents cannot see grades', 'unpublish'], path: '/gradebook', classPath: '/gradebook/:classId', needs: STAFF,
    steps: ['Open the class\'s gradebook.', 'Choose Publish and pick the assessments to release.', 'Parents and students see a grade only once it is published; guardians are emailed a couple of minutes later, and you can unpublish before then.'] },
  { id: 'report-card-comments', title: 'Write report card comments', button: 'Open report card comments', words: ['comments', 'work habits', 'behaviour ratings', 'ai comment', 'comment bank'], path: '/gradebook', classPath: '/gradebook/:classId/feedback', needs: STAFF,
    steps: ['Open the class\'s gradebook and choose its report card comments.', 'Fill in each student\'s ratings and comment; they save as you go.'],
    muley: ['propose_report_card_comments', 'get_report_card_comments'] },

  // ── The parent portal (sidebar labels as a parent sees them) ─
  { id: 'parent-overview', title: 'Overview', words: ['home', 'dashboard', 'summary', 'my children'], path: '/parent/dashboard', needs: PARENT,
    steps: ['In the menu, choose Overview.'], muley: 'list_my_children' },
  { id: 'parent-grades', title: 'Grades', words: ['marks', 'scores', 'how is my child doing', 'tests', 'assessments', 'average', 'report'], path: '/parent/grades', needs: PARENT,
    steps: ['In the menu, choose Grades.', 'Pick your child at the top, then open a class to see each mark.', 'A mark shows once the teacher publishes it.'], muley: 'get_child_grades' },
  { id: 'parent-credits', title: 'Credits and courses', words: ['diploma', 'credits', 'community hours', 'volunteer hours', 'graduation', 'high school courses', 'final marks'], path: '/parent/grades', needs: PARENT, highSchool: true, button: 'Open Grades',
    steps: ['In the menu, choose Grades and pick the child.', 'Choose See credits and courses. It is there for children in Grades 9 to 12.'] },
  { id: 'parent-classes', title: 'Classes', words: ['homework', 'classwork', 'assignments', 'due', 'missing work', 'stream', 'class posts', 'hand in'], path: '/parent/classes', needs: PARENT,
    steps: ['In the menu, choose Classes.', 'Pick your child to see their classes, what is due and what was posted.'], muley: 'get_whats_due' },
  { id: 'parent-attendance', title: 'Attendance', words: ['absent', 'late', 'absences', 'days missed', 'report an absence'], path: '/parent/attendance', needs: PARENT,
    steps: ['In the menu, choose Attendance.', 'Pick your child to see each day.'], muley: 'get_child_attendance' },
  { id: 'parent-messages', title: 'Messages', words: ['message a teacher', 'contact the teacher', 'email the teacher', 'write to the school', 'office', 'inbox', 'reply'], path: '/parent/messages', needs: PARENT,
    steps: ['In the menu, choose Messages.', 'Choose New message, pick the teacher or the office, and write your message.'] },
  { id: 'parent-photos', title: 'Photos', words: ['photos', 'pictures', 'videos', 'photo album', 'albums', 'class photos', 'school photos', 'download photos', 'save a photo'], path: '/parent/photos', needs: PARENT,
    steps: ['In the menu, choose Photos. It shows when the school has shared an album with you.', 'Open an album, then press a photo or video to see it large. The arrow pointing down saves it.'] },
  { id: 'parent-meetings', title: 'Meetings', words: ['parent teacher meeting', 'parent-teacher interviews', 'conference', 'book a meeting', 'book a time', 'interview'], path: '/parent/meetings', needs: PARENT,
    steps: ['In the menu, choose Meetings (it shows while meetings are open).', 'Pick a teacher and a time, then confirm.', 'You can move or cancel it there until booking closes.'], muley: 'get_meetings' },
  { id: 'parent-calendar', title: 'Calendar', words: ['holidays', 'pa day', 'school closed', 'events', 'no school', 'break', 'dates'], path: '/parent/calendar', needs: PARENT,
    steps: ['In the menu, choose Calendar.'], muley: 'get_school_calendar' },
  { id: 'parent-feedback', title: 'Feedback', words: ['comments', 'teacher comments', 'progress report', 'learning skills'], path: '/parent/feedback', needs: PARENT,
    steps: ['In the menu, choose Feedback.', 'Comments show once the school sends the report home.'] },
  { id: 'parent-report-cards', title: 'Report Cards', words: ['report card', 'term report', 'download report', 'pdf'], path: '/parent/report-cards', needs: PARENT,
    steps: ['In the menu, choose Report Cards.', 'Open your child to download each report once the school sends it.'] },
  { id: 'parent-shop', title: 'Shop', words: ['school shop', 'uniforms', 'spirit wear', 'buy', 'my orders', 'order status', 'pick up my order'], path: '/parent/shop', needs: PARENT,
    steps: ['In the menu, choose Shop (it shows while the school\'s shop is open, or once you have an order).', 'Choose Open the shop to order. My orders lists each order, where it stands and what is still to pay.'] },
  { id: 'parent-staff', title: 'Staff Directory', words: ['teachers', 'who is my child\'s teacher', 'staff', 'principal', 'contact list'], path: '/parent/staff', needs: PARENT,
    steps: ['In the menu, choose Staff Directory.'] },
  { id: 'parent-notifications', title: 'Notification settings', words: ['emails', 'notifications', 'stop emails', 'email settings', 'alerts'], path: '/parent/notifications', needs: PARENT,
    steps: ['On the web, press your name at the bottom of the menu and choose Notifications.', 'In the phone app, open More and choose Email preferences.'] },
  { id: 'parent-settings', title: 'Settings', words: ['my account', 'account settings', 'password', 'change password', 'reset password', 'forgot password', 'username', 'change username', 'phone number', 'profile photo', 'avatar', 'delete my account'], path: '/settings', needs: PARENT, own: true,
    steps: ['In the menu, choose Settings.', 'Your photo and avatar are at the top; Change Username, Phone number and Change Password each have their own card.'] },
  { id: 'parent-support', title: 'Help', button: 'Open Help and contact', words: ['help', 'contact support', 'contact schoolmule', 'report a problem'], path: '/support', needs: PARENT,
    steps: ['In the menu, choose Help.', 'Email SchoolMule, or send a message from the page. For marks, absences or report cards, write to the school from Messages.'] },
];

module.exports = { ENTRIES, STAFF, FULL_ADMIN, PARENT };
