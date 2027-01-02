// Ordered: a more specific prefix must come before a shorter one that would
// also match (/api/admin/users before /api/users).
const FEATURES = [
  ['/api/admin/users', 'Admin: users'],
  ['/api/admin/approvals', 'Admin: approvals'],
  ['/api/admin/student-requests', 'Admin: student requests'],
  ['/api/admin/overview', 'Admin: overview'],
  ['/api/assessment-publications', 'Assessment publishing'],
  ['/api/assessments', 'Gradebook'],
  ['/api/studentAssessments', 'Gradebook'],
  ['/api/excluded-assessments', 'Gradebook'],
  ['/api/report-cards', 'Report cards'],
  ['/api/reports', 'Report cards'],
  ['/api/progress-reports', 'Report cards'],
  ['/api/report-emails', 'Report cards'],
  ['/api/report-generation', 'Report cards'],
  ['/api/report-templates', 'Report designer'],
  ['/api/certificate-templates', 'Certificates'],
  ['/api/teacher-attendance', 'Staff attendance'],
  ['/api/staff-check-in', 'Staff check-in'],
  ['/api/attendance', 'Attendance'],
  ['/api/parent-portal/meetings', 'Parent–teacher meetings'],
  ['/api/parent-portal', 'Parent portal'],
  ['/api/meetings', 'Parent–teacher meetings'],
  ['/api/parent-students', 'Parent relations'],
  ['/api/parents', 'Parent relations'],
  ['/api/schedule-planner', 'Schedule planner'],
  ['/api/bells', 'School bells'],
  ['/api/media-library', 'Media Library'],
  ['/api/messaging', 'Messaging'],
  ['/api/announcements', 'Messaging'],
  ['/api/finance', 'Finance'],
  ['/api/registration', 'Forms'],
  ['/api/student-views', 'Student views'],
  ['/api/student-custom-fields', 'Students'],
  ['/api/analytics', 'Analytics'],
  ['/api/agendas', 'Agendas'],
  ['/api/patch-notes', "What's new"],
  ['/api/tours', 'Guided tours'],
  ['/api/jk', 'JK/SK grading'],
  ['/api/sk', 'JK/SK grading'],
  ['/api/admin/student-accounts', 'Student accounts'],
  ['/api/admin/classroom-settings', 'Student accounts'],
  ['/api/classroom', 'Classroom'],
  ['/api/student', 'Student portal'],
  ['/api/profile', 'Profile'],
  ['/api/students', 'Students'],
  ['/api/classes', 'Classes'],
  ['/api/teachers', 'Teachers'],
  ['/api/staff', 'Staff'],
  ['/api/users', 'Users'],
  ['/api/dashboard', 'Dashboard'],
  ['/api/terms', 'School setup'],
  ['/api/school-years', 'School setup'],
  ['/api/schools', 'School setup'],
  ['/api/school-assets', 'School setup'],
  ['/api/school-setup', 'School setup'],
  ['/api/high-school', 'High school'],
  ['/api/billing', 'Plan and billing'],
  ['/api/list-import', 'List import'],
  ['/api/calendar-events', 'School setup'],
  ['/api/observe/alerts', 'Observe: alerts'],
  ['/api/observe/schools', 'Observe: schools'],
  ['/api/public/schools', 'Signup'],
  ['/api/public/school-signup', 'School sign-up'],
  ['/api/observe', 'Observe'],
  ['/api/health', 'Health'],
];

const matches = (route, prefix) => route === prefix || route.startsWith(prefix + '/');

function featureFor(route) {
  const r = String(route || '');
  const hit = FEATURES.find(([prefix]) => matches(r, prefix));
  return hit ? hit[1] : 'Other';
}

// The same mapping as a SQL CASE so grouping happens in Postgres. Prefixes
// contain only [a-zA-Z/-], so inlining them is safe.
function featureCaseSql(col = 'route') {
  const whens = FEATURES.map(
    ([prefix, label]) => `WHEN ${col} = '${prefix}' OR ${col} LIKE '${prefix}/%' THEN '${label.replace(/'/g, "''")}'`
  );
  return `CASE ${whens.join(' ')} ELSE 'Other' END`;
}

module.exports = { FEATURES, featureFor, featureCaseSql };
