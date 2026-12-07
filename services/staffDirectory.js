// services/staffDirectory.js
//
// The staff directory's entries, shaped from queries/staff.queries rows.
//
// A linked entry (staff.user_id) follows its account: the name (with the
// salutation, as parents see staff everywhere), email, this year's classes
// and homeroom come from the account every time it is read. The office keeps
// the role (blank = worked out here), phone, preferred contact and hours.
// The account's own phone is never shown: it is office-only, and teachers
// don't give families their number.
//
// An entry whose account is archived (or is no longer a teacher or admin)
// is left out for everyone but the people who manage users, who see it
// marked so they can unlink or delete it.

const { selectDirectorySettings } = require('../queries/staff.queries');
const { isTeachingStaffRow } = require('./access/teaching');

const gradeLabel = (g) => (g === 'JK' || g === 'SK' ? g : `Grade ${g}`);
const gradeRank = (g) => (g === 'JK' ? -2 : g === 'SK' ? -1 : Number.isFinite(Number(g)) ? Number(g) : 99);

const asList = (v) => {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
};

/** "Grade 4 Math", "SK Arabic": one per class subject and grade, youngest grade first. */
const assignmentsOf = (classes) => {
  const seen = new Set();
  return asList(classes)
    .map((c) => ({ grade: c?.grade ? String(c.grade) : '', subject: c?.subject ? String(c.subject).trim() : '' }))
    .filter((c) => c.grade && c.subject)
    // Stable: of two spellings of one subject, the first one read is kept.
    .sort((a, b) => gradeRank(a.grade) - gradeRank(b.grade) || a.subject.localeCompare(b.subject, undefined, { sensitivity: 'base' }))
    .map((c) => `${gradeLabel(c.grade)} ${c.subject}`)
    .filter((label) => (seen.has(label.toLowerCase()) ? false : seen.add(label.toLowerCase())));
};

/** Homeroom grades as the directory stores them: "4", "SK", "4, 5". Null for none. */
const homeroomOf = (grades) => {
  const list = [...new Set(asList(grades).map(String))].sort((a, b) => gradeRank(a) - gradeRank(b));
  return list.length ? list.join(', ') : null;
};

/**
 * The role a linked entry shows when the office hasn't typed one: the
 * account's title (e.g. "Principal"), else "Administrator" for an admin,
 * "Grade 4 Teacher" for a teacher with one homeroom, or "Teacher".
 */
const autoRole = ({ accountRole, staffTitle, homeroomGrades }) => {
  const title = typeof staffTitle === 'string' ? staffTitle.trim() : '';
  if (title) return title;
  if (accountRole === 'ADMIN') return 'Administrator';
  const grades = [...new Set(asList(homeroomGrades).map(String))];
  return grades.length === 1 ? `${gradeLabel(grades[0])} Teacher` : 'Teacher';
};

/** What a linked row's account says now. */
const accountValues = (row) => {
  const homeroomGrades = asList(row.account_homeroom);
  const name = row.account_name || [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
  return {
    fullName: name || null,
    email: row.account_email ?? null,
    teachingAssignments: assignmentsOf(row.account_classes),
    homeroomGrade: homeroomOf(homeroomGrades),
    autoRole: autoRole({ accountRole: row.account_role, staffTitle: row.account_staff_title, homeroomGrades }),
  };
};

/**
 * One entry for the API. `photos` maps a photo path to its signed URL.
 * Linked: the account's values, the stored role or the automatic one.
 */
const toEntry = (row, photos = new Map()) => {
  const linked = Boolean(row.user_id);
  const live = linked ? accountValues(row) : null;
  const storedRole = typeof row.staff_role === 'string' && row.staff_role.trim() ? row.staff_role.trim() : null;
  const storedAssignments = asList(row.teaching_assignments);
  return {
    staffId: row.staff_id,
    school: row.school,
    fullName: linked ? live.fullName || row.full_name : row.full_name,
    staffRole: linked ? storedRole || live.autoRole : row.staff_role,
    teachingAssignments: linked ? live.teachingAssignments : storedAssignments.length ? storedAssignments : row.teaching_assignments ?? null,
    homeroomGrade: linked ? live.homeroomGrade : row.homeroom_grade ?? null,
    email: linked ? live.email : row.email ?? null,
    phone: row.phone ?? null,
    preferredContact: row.preferred_contact ?? null,
    phoneContactHours: row.phone_contact_hours ?? null,
    emailContactHours: row.email_contact_hours ?? null,
    createdAt: row.created_at,
    /** The account this entry follows, or null for one typed in by the office. */
    userId: row.user_id ?? null,
    /** Linked and the role is worked out from the account (the office left it blank). */
    roleIsAuto: linked && !storedRole,
    /** Linked: the role it shows when the office leaves it blank. */
    autoRole: linked ? live.autoRole : null,
    /** Linked to an account that is archived or no longer staff. */
    accountInactive: linked && Boolean(row.account_inactive),
    /** The account's avatar and photo (null without an account). */
    avatar: row.avatar ?? null,
    photoUrl: photos.get(row.photo_path) ?? null,
  };
};

/** A staff account for the add picker and the sync list. */
const toAccount = (row) => {
  const live = accountValues(row);
  return {
    userId: row.user_id,
    fullName: live.fullName,
    email: live.email,
    accountRole: row.account_role,
    /** A teacher, or an admin who also teaches: Sync ticks these (and never office-only admins). */
    isTeachingStaff: isTeachingStaffRow({ role: row.account_role, also_teaches: row.account_also_teaches }),
    invitePending: Boolean(row.invite_pending),
    teachingAssignments: live.teachingAssignments,
    homeroomGrade: live.homeroomGrade,
    staffRole: live.autoRole,
    /** The entry already linked to this account. */
    linkedStaffId: row.linked_staff_id ?? null,
    /** An entry the office typed in with this account's email, not linked yet. */
    emailStaffId: row.linked_staff_id ? null : row.email_staff_id ?? null,
  };
};

/** The values a linked entry stores as its snapshot (what it shows if the link is lost). */
const snapshotOf = (row) => {
  const live = accountValues(row);
  return {
    fullName: live.fullName,
    email: live.email,
    teachingAssignments: live.teachingAssignments.length ? live.teachingAssignments : null,
    homeroomGrade: live.homeroomGrade,
    autoRole: live.autoRole,
  };
};

/**
 * Whether families see the school's directory (no settings row: they do).
 * `client` is the pool or a transaction client.
 */
const visibleToFamilies = async (client, school) => {
  const { rows } = await client.query(selectDirectorySettings, [school]);
  return rows[0] ? rows[0].visible_to_families !== false : true;
};

/** The views the directory is for families in: a parent, or staff in their parent view. */
const isFamilyView = (role) => role === 'PARENT' || role === 'STUDENT';

module.exports = { visibleToFamilies, isFamilyView, gradeLabel, assignmentsOf, homeroomOf, autoRole, accountValues, toEntry, toAccount, snapshotOf };
