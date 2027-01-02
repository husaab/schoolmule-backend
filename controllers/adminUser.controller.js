/*
  controllers/adminUser.controller.js
  Admin Users page: list, inspect, invite, edit and remove the accounts in the
  admin's own school. The school always comes from the verified token, never
  from the request, so an admin cannot reach into another tenant.

  RBAC: the routes need the `users` permission. Someone holding it who is not
  a full admin is held back by services/access/escalation.js: they can't touch
  a full admin, make anyone an admin, give or change access roles, or preview
  anyone but a student.
*/

const db = require("../config/database");
const jwt = require("jsonwebtoken");
const logger = require("../logger");
const adminUserQueries = require("../queries/adminUser.queries");
const schoolYearQueries = require("../queries/schoolYear.queries");
const { getActiveTermForSchool, getSchoolYearContext, getRolesForUser } = require("../utils/sessionContext");
const invites = require("../services/invites/sendInvite");
const { takeInvite, INVITES_FULL } = require("../services/invites/inviteCap");
const { toUser } = require("../utils/userMapper");
const { withPhotoUrls, photoUrlFor } = require("../services/profile/photos");
const { assertStudentCanSignIn } = require("../services/classroom/studentLogin");
const escalation = require("../services/access/escalation");
const { sessionAccess } = require("../services/access/access");
const { sessionExtras } = require("../services/account/sessionExtras");
const { addressTaken } = require("../services/account/addressTaken");
const { invalidateUser } = require("../services/access/accessStore");
const { isTeachingStaffRow } = require("../services/access/teaching");
const staffRoleQueries = require("../queries/staffRole.queries");
const { readPhone } = require("../utils/phone");
const staffQueries = require("../queries/staff.queries");
const { toEntry: toStaffEntry } = require("../services/staffDirectory");
const { keepingAnAdmin, refusedLastAdmin } = require("../services/schools/lastAdmin");
const { inTransaction } = require("../utils/transaction");
const guardianQueries = require("../queries/guardians.queries");
const { whoHolds, linkParents } = require("../services/guardians/parentAccounts");
const { couldBeTheSame } = require("../services/guardians/sameName");
const { MAX_AT_ONCE, parentsOnFile, inviteParentsOnFile } = require("../services/guardians/onFile");

const ROLES = ["ADMIN", "TEACHER", "PARENT"];
// Roles an admin may preview. A full admin is never previewed (it shows the
// same UI the admin already has); an admin on a restricted access role is, so
// a full admin can check what that role sees (escalation.checkImpersonate). A
// STUDENT preview keeps role STUDENT, so the student fence and the read-only
// rule both apply to it.
const IMPERSONATABLE_ROLES = ["ADMIN", "TEACHER", "PARENT", "STUDENT"];
// Why a student can't be previewed: the student sign-in gate's verdicts, in
// the admin's words. The preview would otherwise end at its first /auth/me.
const STUDENT_PREVIEW_REFUSALS = {
  NO_STUDENT_LINK: "This student account isn't linked to this school year.",
  CLASSROOM_DISABLED: "Student sign-in is turned off for your school, so there is nothing to preview yet. Turn it on in Classroom settings first.",
  CONSENT_REQUIRED: "This student has no parental consent on file, so the account can't sign in yet.",
  GRADE_NOT_ENABLED: "This student's grade doesn't use student sign-in yet.",
};
// The portals a preview can open in. A dual-role teacher (also a parent) may
// be previewed in either; the view is one the target actually holds.
const PREVIEW_VIEWS = ["ADMIN", "TEACHER", "PARENT"];
// Preview sessions are short: long enough to click through every page, short
// enough that a forgotten tab does not stay signed in as someone else.
const IMPERSONATION_TTL = "2h";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Student logins are managed on Admin Panel → Student accounts. To the Users
// page routes they do not exist: every :id that is a STUDENT answers 404, so
// a student can never be re-roled into staff or archived from here.
const isStudentLogin = (user) => String(user?.role ?? "") === "STUDENT";

const refuse = (res, verdict) => res.status(verdict.status).json({ status: "failed", message: verdict.message });

// The access role an invite or edit asks for. undefined = not sent (keep);
// null = built-in. -> { error } | { provided, id }
const STAFF_ROLES = ["ADMIN", "TEACHER"];
const readAccessRole = async (body, role, school) => {
  const provided = Object.prototype.hasOwnProperty.call(body ?? {}, "accessRoleId");
  if (!provided) return { provided: false, id: undefined };
  const id = body.accessRoleId || null;
  if (id === null) return { provided: true, id: null };
  if (typeof id !== "string" || !STAFF_ROLES.includes(role)) {
    return { error: "Only admins and teachers can have an access role" };
  }
  const { rows } = await db.query(staffRoleQueries.byId, [id, school]).catch(() => ({ rows: [] }));
  if (rows.length === 0) return { error: "Unknown access role" };
  return { provided: true, id, name: rows[0].name };
};

const toBlockers = (row) => ({
  classes: row?.classes ?? [],
  homeroomStudents: row?.homeroom_students ?? 0,
});

// Archive blockers are always judged against the school's *active* year, not
// the year the admin happens to have selected in the year switcher
// (req.schoolYear follows the X-School-Year header).
const loadArchiveBlockers = async (userId, role, school) => {
  if (role === "PARENT") return toBlockers(null);
  const { rows: years } = await db.query(schoolYearQueries.selectActiveYearBySchool, [school]);
  if (years.length === 0) return toBlockers(null);
  const { rows } = await db.query(adminUserQueries.selectArchiveBlockers, [userId, years[0].school_year_id]);
  return toBlockers(rows[0]);
};

// "Also teaches" from a request body (users.also_teaches; admins only).
// { provided: false } when absent. -> { error } | { provided, value }
const readAlsoTeaches = (body) => {
  if (!body || !Object.prototype.hasOwnProperty.call(body, "alsoTeaches")) return { provided: false };
  if (typeof body.alsoTeaches !== "boolean") return { error: "Invalid \"Also teaches\" value" };
  return { provided: true, value: body.alsoTeaches };
};

// What an edit stores in users.also_teaches. Only an admin carries it (a
// teacher's role already makes them teaching staff). Making a teacher an
// admin keeps them teaching unless the form says otherwise.
const nextAlsoTeaches = (role, target, sent) => {
  if (role !== "ADMIN") return false;
  if (sent.provided) return sent.value;
  if (target.role !== "ADMIN") return true;
  return target.also_teaches === true;
};

// Classes they lead or co-teach and homeroom students in the active year
// (not the year the admin has selected), the same rule as archive blockers.
const loadTeachingBlockers = async (userId, school) => {
  const { rows: years } = await db.query(schoolYearQueries.selectActiveYearBySchool, [school]);
  if (years.length === 0) return toBlockers(null);
  const { rows } = await db.query(adminUserQueries.selectTeachingBlockers, [userId, years[0].school_year_id]);
  return toBlockers(rows[0]);
};

// The invite email itself lives in services/invites/sendInvite.js (shared with
// Observe → Schools). It names the admin who sent it ("Mrs. Amal Haddad").
const sendInvite = async (user, req) => {
  const invitedBy = (await invites.inviterName(req.user.userId)) || req.user.username;
  await invites.sendInvite({ user, invitedBy });
};

// GET /api/admin/users
const listUsers = async (req, res) => {
  try {
    const { rows } = await db.query(adminUserQueries.selectUsersBySchool, [req.user.school]);
    const users = await withPhotoUrls(rows, req.user.school);
    return res.status(200).json({ status: "success", data: users.map(toUser) });
  } catch (error) {
    logger.error({ err: error }, "Failed to list school users");
    return res.status(500).json({ status: "failed", message: "Error fetching users" });
  }
};

// GET /api/admin/users/:id
const getUserDetails = async (req, res) => {
  const { id } = req.params;
  const { school } = req.user;
  const schoolYearId = req.schoolYear?.schoolYearId ?? null;

  try {
    const { rows } = await db.query(adminUserQueries.selectUserInSchool, [id, school]);
    if (rows.length === 0 || isStudentLogin(rows[0])) {
      return res.status(404).json({ status: "failed", message: "User not found" });
    }
    const [user] = await withPhotoUrls(rows, school);

    const [classes, homeroom, staff, children, blockers] = await Promise.all([
      schoolYearId && user.role !== "PARENT"
        ? db.query(adminUserQueries.selectClassesForUser, [id, schoolYearId])
        : { rows: [] },
      schoolYearId && user.role !== "PARENT"
        ? db.query(adminUserQueries.selectHomeroomForUser, [id, schoolYearId])
        : { rows: [] },
      // The directory entry linked to this account, else one with its email.
      db.query(staffQueries.selectStaffForAccount, [id, user.email, school]),
      // Every role: a teacher or admin linked to a student is also a parent.
      db.query(adminUserQueries.selectChildrenForParent, [id, school]),
      loadArchiveBlockers(id, user.role, school),
    ]);

    const staffEntry = staff.rows[0] ? toStaffEntry(staff.rows[0]) : null;

    return res.status(200).json({
      status: "success",
      data: {
        ...toUser(user),
        classes: classes.rows.map((c) => ({
          classId: c.class_id,
          grade: c.grade,
          subject: c.subject,
          termName: c.term_name,
          isLead: c.is_lead,
        })),
        homeroom: homeroom.rows.map((h) => ({ grade: h.grade, studentCount: h.student_count })),
        staffProfile: staffEntry
          ? {
              staffId: staffEntry.staffId,
              fullName: staffEntry.fullName,
              staffRole: staffEntry.staffRole,
              teachingAssignments: staffEntry.teachingAssignments,
              homeroomGrade: staffEntry.homeroomGrade,
              phone: staffEntry.phone,
              preferredContact: staffEntry.preferredContact,
              phoneContactHours: staffEntry.phoneContactHours,
              emailContactHours: staffEntry.emailContactHours,
              /** Linked to this account (else matched by email only). */
              linked: Boolean(staffEntry.userId),
            }
          : null,
        children: children.rows.map((c) => ({
          studentId: c.student_id,
          name: c.name,
          grade: c.grade,
          relation: c.relation,
        })),
        archiveBlockers: blockers,
      },
    });
  } catch (error) {
    logger.error({ err: error }, "Failed to fetch user details");
    return res.status(500).json({ status: "failed", message: "Error fetching user" });
  }
};

const HONORIFICS = ["Mr.", "Ms.", "Mrs.", "Dr."];

// The salutation (users.honorific) from a request body. { provided: false } when the field is
// absent, so a form that doesn't send it keeps the stored title; null clears
// it. A parent never carries one.
const readHonorific = (body, role) => {
  if (role === "PARENT") return { provided: true, value: null };
  if (!body || !Object.prototype.hasOwnProperty.call(body, "honorific")) return { provided: false };
  const value = body.honorific;
  if (value === null || value === "") return { provided: true, value: null };
  if (!HONORIFICS.includes(value)) return { error: "Choose Mr., Ms., Mrs., Dr. or no title" };
  return { provided: true, value };
};

const MAX_CHILDREN = 20;
const MAX_RELATION = 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The children a new parent comes with: { children } (none when not sent) or { error } */
const readChildren = (body, role) => {
  const sent = body?.children;
  if (sent === undefined || sent === null) return { children: [] };
  if (!Array.isArray(sent) || sent.length > MAX_CHILDREN) return { error: `Choose up to ${MAX_CHILDREN} children` };
  if (sent.length && role !== "PARENT") return { error: "Only a parent can be added with their children" };
  const children = sent.map((c) => ({ studentId: c?.studentId, relation: typeof c?.relation === "string" ? c.relation.trim().slice(0, MAX_RELATION) : "" }));
  if (children.some((c) => !UUID_RE.test(c.studentId) || !c.relation)) return { error: "Choose each child, and how this person is related to them" };
  return { children };
};

const allStudentsHere = async (children, school) => {
  const ids = [...new Set(children.map((c) => c.studentId))];
  const { rows } = await db.query(guardianQueries.selectStudentsInSchool, [ids, school]);
  return rows.length === ids.length;
};

// GET /admin/users/parents-on-file: who could be invited from the student files
const getParentsOnFile = async (req, res) => {
  try {
    return res.status(200).json({ status: "success", data: await parentsOnFile(req.user.school) });
  } catch (error) {
    logger.error({ err: error }, "Failed to read the parents on file");
    return res.status(500).json({ status: "failed", message: "Error loading the parents on your student files" });
  }
};

// POST /admin/users/invite-parents { emails }: a few of them at a time
const inviteParents = async (req, res) => {
  const emails = req.body?.emails;
  if (!Array.isArray(emails) || !emails.length || emails.length > MAX_AT_ONCE || emails.some((e) => typeof e !== "string")) {
    return res.status(400).json({ status: "failed", message: `Choose up to ${MAX_AT_ONCE} parents at a time` });
  }
  try {
    const results = await inviteParentsOnFile({ school: req.user.school, emails, userId: req.user.userId });
    return res.status(200).json({ status: "success", data: { results } });
  } catch (error) {
    logger.error({ err: error }, "Failed to invite the parents on file");
    return res.status(500).json({ status: "failed", message: "Error inviting these parents" });
  }
};

// POST /api/admin/users  { firstName, lastName, email, role, honorific?, accessRoleId?, alsoTeaches?,
//   children?: [{ studentId, relation }] }   a parent's, linked in the same step
const inviteUser = async (req, res) => {
  const firstName = req.body?.firstName?.trim();
  const lastName = req.body?.lastName?.trim();
  const email = req.body?.email?.trim().toLowerCase();
  const role = req.body?.role;

  if (!firstName || !lastName || !email || !role) {
    return res.status(400).json({ status: "failed", message: "First name, last name, email and role are required" });
  }
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ status: "failed", message: "Enter a valid email address" });
  }
  if (!ROLES.includes(role)) {
    return res.status(400).json({ status: "failed", message: "Invalid role" });
  }
  const verdict = escalation.checkInvite(req.access, { role, staffRoleId: req.body?.accessRoleId || null });
  if (!verdict.ok) return refuse(res, verdict);
  const honorific = readHonorific(req.body, role);
  if (honorific.error) return res.status(400).json({ status: "failed", message: honorific.error });
  const phone = readPhone(req.body);
  if (phone.error) return res.status(400).json({ status: "failed", message: phone.error });
  const alsoTeaches = readAlsoTeaches(req.body);
  if (alsoTeaches.error) return res.status(400).json({ status: "failed", message: alsoTeaches.error });
  const { children, error: childrenError } = readChildren(req.body, role);
  if (childrenError) return res.status(400).json({ status: "failed", message: childrenError });

  let created;
  try {
    const accessRole = await readAccessRole(req.body, role, req.user.school);
    if (accessRole.error) return res.status(400).json({ status: "failed", message: accessRole.error });
    if (children.length && !(await allStudentsHere(children, req.user.school))) {
      return res.status(404).json({ status: "failed", message: "One of these students isn't at your school any more. Close this and try again." });
    }
    const childLinks = (userId) => children.map(({ studentId, relation }) => ({
      studentId, userId, email, name: `${firstName} ${lastName}`, phone: phone.value ?? null, relation,
    }));
    const holder = children.length ? (await whoHolds([email], req.user.school, db)).get(email) : null;
    if (holder?.student) return res.status(409).json({ status: "failed", message: "This is a student's own email. A parent needs theirs." });
    if (await addressTaken(email)) {
      // Someone who has an account here only needs their children. A wrong letter must not give them to another family.
      if (holder?.userId && !couldBeTheSame(`${firstName} ${lastName}`, holder.name)) {
        return res.status(409).json({ status: "failed", message: `This email is on ${holder.name}'s account. If that is who you mean, link them with "Link an account" in Parent Relations.` });
      }
      if (!holder?.userId) return res.status(409).json({ status: "failed", message: "An account with this email already exists" });
      await inTransaction((client) => linkParents(client, req.user.school, childLinks(holder.userId)));
      const { rows: [account] } = await db.query(adminUserQueries.selectUserInSchool, [holder.userId, req.user.school]);
      return res.status(200).json({
        status: "success",
        message: "This person has an account already. They are linked to these children now.",
        data: { ...toUser(account), inviteSent: false, linkedExisting: true },
      });
    }
    if (!(await takeInvite(req.user.school))) return res.status(429).json(INVITES_FULL);
    const make = async (client) => {
      const { rows: [user] } = await client.query(adminUserQueries.insertInvitedUser, [
        email, `${firstName} ${lastName}`, firstName, lastName, req.user.school, role, accessRole.id ?? null,
        honorific.value ?? null,
      ]);
      const extras = {};
      if (role === "ADMIN" && alsoTeaches.value === true) {
        const { rows: [set] } = await client.query(adminUserQueries.setAlsoTeachesInSchool, [user.user_id, req.user.school]);
        extras.also_teaches = set?.also_teaches === true;
      }
      if (phone.provided && phone.value) {
        const { rows: [withPhone] } = await client.query(adminUserQueries.updatePhoneInSchool, [user.user_id, req.user.school, phone.value]);
        extras.phone = withPhone?.phone ?? null;
      }
      if (children.length) await linkParents(client, req.user.school, childLinks(user.user_id));
      return { ...user, ...extras };
    };
    created = children.length ? await inTransaction(make) : await make(db);
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({ status: "failed", message: "An account with this email already exists" });
    }
    logger.error({ err: error }, "Failed to create invited user");
    return res.status(500).json({ status: "failed", message: "Error creating user" });
  }

  // The account exists either way; a failed email is recoverable via "Resend invite".
  let inviteSent = true;
  try {
    await sendInvite(created, req);
  } catch (error) {
    inviteSent = false;
    logger.error({ err: error, userId: created.user_id }, "Failed to send invite email");
  }

  return res.status(201).json({
    status: "success",
    message: inviteSent
      ? "User created and invite sent"
      : "User created, but the invite email could not be sent. Try resending it.",
    data: { ...toUser(created), inviteSent },
  });
};

// POST /api/admin/users/:id/resend-invite
const resendInvite = async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await db.query(adminUserQueries.selectUserInSchool, [id, req.user.school]);
    if (rows.length === 0 || isStudentLogin(rows[0])) {
      return res.status(404).json({ status: "failed", message: "User not found" });
    }
    const verdict = escalation.checkTouch(req.access, rows[0]);
    if (!verdict.ok) return refuse(res, verdict);
    if (!rows[0].invite_pending) {
      return res.status(400).json({ status: "failed", message: rows[0].has_password ? "This user has already set a password" : "This person has already signed in." });
    }

    if (!(await takeInvite(req.user.school))) return res.status(429).json(INVITES_FULL);

    // Only the newest link should work.
    await db.query(adminUserQueries.deleteTokensForUser, [id]);
    await sendInvite(rows[0], req);

    return res.status(200).json({ status: "success", message: "Invite resent" });
  } catch (error) {
    logger.error({ err: error }, "Failed to resend invite");
    return res.status(500).json({ status: "failed", message: "Error resending invite" });
  }
};

// PATCH /api/admin/users/:id  { firstName, lastName, role, isVerifiedSchool, staffTitle?, accessRoleId?, alsoTeaches? }
const MAX_STAFF_TITLE = 60;
const updateUser = async (req, res) => {
  const { id } = req.params;
  const { school, userId: selfId } = req.user;
  const firstName = req.body?.firstName?.trim();
  const lastName = req.body?.lastName?.trim();
  const { role, isVerifiedSchool } = req.body ?? {};
  const rawTitle = req.body?.staffTitle;
  const staffTitle = typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim() : null;

  if (!firstName || !lastName || !role || typeof isVerifiedSchool !== "boolean") {
    return res.status(400).json({ status: "failed", message: "First name, last name, role and access are required" });
  }
  if (!ROLES.includes(role)) {
    return res.status(400).json({ status: "failed", message: "Invalid role" });
  }
  if (rawTitle != null && typeof rawTitle !== "string") {
    return res.status(400).json({ status: "failed", message: "Invalid title" });
  }
  if (staffTitle && staffTitle.length > MAX_STAFF_TITLE) {
    return res.status(400).json({ status: "failed", message: `Title must be ${MAX_STAFF_TITLE} characters or fewer` });
  }
  const honorific = readHonorific(req.body, role);
  if (honorific.error) return res.status(400).json({ status: "failed", message: honorific.error });
  const phone = readPhone(req.body);
  if (phone.error) return res.status(400).json({ status: "failed", message: phone.error });
  const sentAlsoTeaches = readAlsoTeaches(req.body);
  if (sentAlsoTeaches.error) return res.status(400).json({ status: "failed", message: sentAlsoTeaches.error });
  try {
    const { rows: found } = await db.query(adminUserQueries.selectUserInSchool, [id, school]);
    const target = found[0];
    if (!target || isStudentLogin(target)) {
      return res.status(404).json({ status: "failed", message: "User not found" });
    }
    // Your own role and school access stay as they are, whatever your role
    // (a teacher who manages users can still edit their own name).
    if (id === selfId && (role !== target.role || !isVerifiedSchool)) {
      return res.status(400).json({ status: "failed", message: "You can't remove your own admin role or access" });
    }
    if (target.is_archived) {
      return res.status(409).json({ status: "failed", message: "This account is archived. Restore it before editing." });
    }

    const accessRole = await readAccessRole(req.body, role, school);
    if (accessRole.error) return res.status(400).json({ status: "failed", message: accessRole.error });
    const verdict = escalation.checkEdit(req.access, selfId, target, {
      role, staffRoleProvided: accessRole.provided, staffRoleId: accessRole.id,
    });
    if (!verdict.ok) return refuse(res, verdict);
    // A parent can't hold an access role; moving someone to PARENT drops it.
    const setRole = role === "PARENT" ? { provided: true, id: null } : accessRole;

    // An admin who teaches this year keeps "Also teaches" until their classes
    // and homeroom have another teacher: off, they'd vanish from every teacher
    // picker while still teaching.
    const alsoTeaches = nextAlsoTeaches(role, target, sentAlsoTeaches);
    const wasTeaching = isTeachingStaffRow(target);
    if (role === "ADMIN" && wasTeaching && !alsoTeaches) {
      const blockers = await loadTeachingBlockers(id, school);
      if (blockers.classes.length > 0 || blockers.homeroomStudents > 0) {
        return res.status(409).json({
          status: "failed",
          message: "They still teach classes or homeroom students this year. Reassign those first.",
          data: { blockers },
        });
      }
    }

    const save = (client) => client.query(adminUserQueries.updateUserInSchool, [
      firstName, lastName, role, isVerifiedSchool, id, school, role === "ADMIN" ? staffTitle : null,
      setRole.provided, setRole.id ?? null,
      honorific.provided, honorific.value ?? null,
      phone.provided, phone.value ?? null,
      alsoTeaches,
    ]);
    // Another role, or a restricted one, takes them out of the full admins.
    const staysFullAdmin = role === "ADMIN" && !(setRole.provided && setRole.id);
    const { rows } = staysFullAdmin ? await save(db) : await keepingAnAdmin({ school, userId: id }, save);
    if (rows.length === 0) {
      return res.status(404).json({ status: "failed", message: "User not found" });
    }
    invalidateUser(id);
    if (rows[0].also_teaches !== (target.also_teaches === true)) {
      logger.info({ actor: selfId, target: id, school, alsoTeaches: rows[0].also_teaches }, "User \"Also teaches\" changed");
    }
    if ((rows[0].staff_role_id ?? null) !== (target.staff_role_id ?? null) || rows[0].role !== target.role) {
      logger.info(
        { actor: selfId, target: id, school, fromRole: target.role, toRole: rows[0].role, fromAccessRole: target.staff_role_id ?? null, toAccessRole: rows[0].staff_role_id ?? null },
        "User role or access role changed"
      );
    }
    return res.status(200).json({ status: "success", message: "User updated", data: toUser(rows[0]) });
  } catch (error) {
    if (refusedLastAdmin(res, error)) return undefined;
    logger.error({ err: error }, "Failed to update user");
    return res.status(500).json({ status: "failed", message: "Error updating user" });
  }
};

// POST /api/admin/users/:id/archive
// Keeps every record, hides them from staff lists and pickers, revokes access.
// Refused while they still lead a class or homeroom in the active school year,
// so nothing in the current year points at a hidden account.
const archiveUser = async (req, res) => {
  const { id } = req.params;
  const { school, userId: selfId } = req.user;

  if (id === selfId) {
    return res.status(400).json({ status: "failed", message: "You can't archive your own account" });
  }

  try {
    const { rows: existing } = await db.query(adminUserQueries.selectUserInSchool, [id, school]);
    if (existing.length === 0 || isStudentLogin(existing[0])) {
      return res.status(404).json({ status: "failed", message: "User not found" });
    }
    const verdict = escalation.checkTouch(req.access, existing[0]);
    if (!verdict.ok) return refuse(res, verdict);
    if (existing[0].is_archived) {
      return res.status(409).json({ status: "failed", message: "This account is already archived" });
    }

    const blockers = await loadArchiveBlockers(id, existing[0].role, school);
    if (blockers.classes.length > 0 || blockers.homeroomStudents > 0) {
      return res.status(409).json({
        status: "failed",
        message: "They still lead classes or homeroom students this year. Reassign those first.",
        data: { blockers },
      });
    }

    const { rows } = await keepingAnAdmin({ school, userId: id }, (client) =>
      client.query(adminUserQueries.archiveUserInSchool, [id, school, selfId]));
    await db.query(adminUserQueries.deleteTokensForUser, [id]);
    if (rows.length === 0) {
      return res.status(409).json({ status: "failed", message: "This account is already archived" });
    }
    invalidateUser(id);
    return res.status(200).json({ status: "success", message: "User archived", data: toUser(rows[0]) });
  } catch (error) {
    if (refusedLastAdmin(res, error)) return undefined;
    logger.error({ err: error }, "Failed to archive user");
    return res.status(500).json({ status: "failed", message: "Error archiving user" });
  }
};

// POST /api/admin/users/:id/unarchive
const unarchiveUser = async (req, res) => {
  const { id } = req.params;
  const { school } = req.user;

  try {
    const { rows: existing } = await db.query(adminUserQueries.selectUserInSchool, [id, school]);
    if (existing.length === 0 || isStudentLogin(existing[0])) {
      return res.status(404).json({ status: "failed", message: "User not found" });
    }
    const verdict = escalation.checkTouch(req.access, existing[0]);
    if (!verdict.ok) return refuse(res, verdict);

    const { rows } = await db.query(adminUserQueries.unarchiveUserInSchool, [id, school]);
    if (rows.length === 0) {
      return res.status(409).json({ status: "failed", message: "This account isn't archived" });
    }
    invalidateUser(id);
    return res.status(200).json({ status: "success", message: "User restored", data: toUser(rows[0]) });
  } catch (error) {
    logger.error({ err: error }, "Failed to restore user");
    return res.status(500).json({ status: "failed", message: "Error restoring user" });
  }
};

// DELETE /api/admin/users/:id
const deleteUser = async (req, res) => {
  const { id } = req.params;

  if (id === req.user.userId) {
    return res.status(400).json({ status: "failed", message: "You can't delete your own account from here" });
  }

  try {
    const { rows: existing } = await db.query(adminUserQueries.selectUserInSchool, [id, req.user.school]);
    if (existing.length === 0 || isStudentLogin(existing[0])) {
      return res.status(404).json({ status: "failed", message: "User not found" });
    }
    const verdict = escalation.checkTouch(req.access, existing[0]);
    if (!verdict.ok) return refuse(res, verdict);

    // Never let a delete cascade through a teacher's classes.
    const { rows: lead } = await db.query(adminUserQueries.countLeadClasses, [id]);
    if (lead[0].count > 0) {
      return res.status(409).json({
        status: "failed",
        message: "This user still leads classes. Reassign those first, or archive them instead.",
      });
    }

    const result = await keepingAnAdmin({ school: req.user.school, userId: id }, (client) =>
      client.query(adminUserQueries.deleteUserInSchool, [id, req.user.school]));
    if (result.rowCount === 0) {
      return res.status(404).json({ status: "failed", message: "User not found" });
    }
    invalidateUser(id);
    return res.status(200).json({ status: "success", message: "User deleted" });
  } catch (error) {
    if (refusedLastAdmin(res, error)) return undefined;
    // Lead teacher on a class, homeroom teacher, etc. — records still point at them.
    if (error.code === "23503") {
      return res.status(409).json({
        status: "failed",
        message: "This user is still linked to classes, students or check-ins. Reassign those first, or revoke their access instead.",
      });
    }
    logger.error({ err: error }, "Failed to delete user");
    return res.status(500).json({ status: "failed", message: "Error deleting user" });
  }
};

// POST /api/admin/users/:id/impersonate  { view? }
// "View as": issues a short-lived, read-only token for a teacher, parent,
// student or restricted admin in the admin's school (who may preview whom:
// escalation.checkImpersonate; `users` holders preview students only) so the admin can see exactly what that user sees. The
// token is the target's normal session payload plus `impersonator`, which
// verifyUser uses to refuse every non-GET request and /auth/me echoes back so
// the preview banner survives a reload. The response mirrors /auth/login so
// the frontend can hydrate its stores the same way.
//
// `view` picks the portal for a dual-role target (a teacher who is also a
// parent): PARENT opens their parent portal, otherwise the database role. The
// frontend calls this again with the other view (still as the admin) when the
// view switcher is used inside a running preview.
const impersonateUser = async (req, res) => {
  const { id } = req.params;
  const admin = req.user;
  const requestedView = req.body?.view;

  if (requestedView !== undefined && !PREVIEW_VIEWS.includes(requestedView)) {
    return res.status(400).json({ status: "failed", message: "Choose the teacher or the parent view to preview" });
  }

  // A preview token can't reach here: verifyUser refuses every non-GET
  // request that carries one.
  if (id === admin.userId) {
    return res.status(400).json({ status: "failed", message: "You're already signed in as yourself" });
  }

  try {
    const { rows } = await db.query(adminUserQueries.selectUserInSchool, [id, admin.school]);
    if (rows.length === 0) {
      return res.status(404).json({ status: "failed", message: "User not found" });
    }
    const user = rows[0];

    if (!IMPERSONATABLE_ROLES.includes(user.role)) {
      return res.status(400).json({ status: "failed", message: "Only teachers, parents and students can be previewed" });
    }
    const verdict = escalation.checkImpersonate(req.access, user);
    if (!verdict.ok) return refuse(res, verdict);
    if (user.is_archived) {
      return res.status(409).json({ status: "failed", message: "Archived users can't be previewed. Restore them first." });
    }
    if (!user.is_verified || !user.is_verified_school) {
      return res.status(409).json({
        status: "failed",
        message: "This account can't sign in yet, so there is nothing to preview. Give it school access first.",
      });
    }
    // A student needs a link to the active year (and the rest of the sign-in
    // gate) for the student portal to have anything to show.
    if (user.role === "STUDENT") {
      try {
        await assertStudentCanSignIn(user);
      } catch (v) {
        if (!v || !STUDENT_PREVIEW_REFUSALS[v.code]) throw v;
        return res.status(409).json({ status: "failed", code: v.code, message: STUDENT_PREVIEW_REFUSALS[v.code] });
      }
    }

    const [{ rows: adminRows }, activeTerm, yearContext] = await Promise.all([
      db.query(adminUserQueries.selectUserInSchool, [admin.userId, admin.school]),
      getActiveTermForSchool(user.school),
      getSchoolYearContext(user.school),
    ]);
    const roles = await getRolesForUser(user);
    const view = requestedView ?? user.role;
    if (!roles.includes(view)) {
      return res.status(400).json({
        status: "failed",
        message: view === "PARENT"
          ? "This account has no parent view: it isn't linked to a student this year"
          : "This account can't be previewed in that view",
      });
    }
    // The previewee's own access, so the preview shows exactly their pages.
    const access = await sessionAccess({ userId: user.user_id, school: user.school, baseRole: user.role }, view);

    const target = toUser(user);
    // After the queries above: a student's photo reads the school's settings.
    const photoUrl = await photoUrlFor(user);
    const adminRow = adminRows[0];
    const impersonator = {
      userId: admin.userId,
      username: adminRow?.username ?? admin.username,
      fullName: adminRow ? toUser(adminRow).fullName : admin.username,
    };

    const token = jwt.sign(
      {
        userId: user.user_id,
        username: user.username,
        email: user.email,
        school: user.school,
        role: view,
        baseRole: user.role,
        roles,
        isVerified: user.is_verified,
        isVerifiedSchool: user.is_verified_school,
        activeTerm: activeTerm ? activeTerm.name : false,
        impersonator,
      },
      process.env.JWT_SECRET,
      { expiresIn: IMPERSONATION_TTL }
    );

    logger.info(
      { adminUserId: admin.userId, targetUserId: user.user_id, targetRole: user.role, view, school: admin.school },
      "Admin started a view-as preview"
    );

    return res.status(200).json({
      status: "success",
      message: `Previewing as ${target.fullName}`,
      data: {
        userId: target.userId,
        username: target.username,
        fullName: target.fullName,
        email: target.email,
        school: target.school,
        role: view,
        baseRole: user.role,
        roles,
        isVerified: target.isVerified,
        isVerifiedSchool: target.isVerifiedSchool,
        avatar: user.avatar ?? null,
        photoUrl,
        activeTerm: activeTerm ? activeTerm.name : false,
        activeSchoolYear: yearContext.activeSchoolYear,
        schoolYears: yearContext.schoolYears,
        ...access,
        ...(await sessionExtras(user)),
        impersonator,
        token,
      },
    });
  } catch (error) {
    logger.error({ err: error }, "Failed to start view-as preview");
    return res.status(500).json({ status: "failed", message: "Error starting preview" });
  }
};

module.exports = {
  listUsers,
  getUserDetails,
  inviteUser,
  getParentsOnFile,
  inviteParents,
  resendInvite,
  updateUser,
  archiveUser,
  unarchiveUser,
  deleteUser,
  impersonateUser,
};
