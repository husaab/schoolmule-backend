/*
  controllers/staff.controller.js
  The staff directory: what families see under Staff Directory in the parent
  portal, and staff on the dashboard.

  An entry is typed in by the office, or linked to a teacher or admin account
  (services/staffDirectory.js says what a linked entry shows). Reads are open
  to every role and always the caller's own school; writes need `users`
  (routes/staff.routes.js).
*/

const db = require("../config/database");
const staffQueries = require("../queries/staff.queries");
const logger = require("../logger");
const { can } = require("../services/access/access");
const { signedPhotoUrls } = require("../services/profile/photos");
const { inTransaction } = require("../utils/transaction");
const { toEntry, toAccount, snapshotOf, visibleToFamilies, isFamilyView } = require("../services/staffDirectory");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SYNC = 300;

class StaffError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const fail = (res, status, message, extra = {}) => res.status(status).json({ status: "failed", message, ...extra });

const has = (body, key) => Object.prototype.hasOwnProperty.call(body ?? {}, key);

/** A text field from a request: trimmed, '' and null mean empty. */
const text = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s : null;
};

/** Teaching assignments from a request: a list, or "Math, Science" text. Null for none. */
const assignments = (v) => {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  const clean = list.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean);
  return clean.length ? clean : null;
};

const jsonOrNull = (list) => (list && list.length ? JSON.stringify(list) : null);

const managesUsers = (req) => can(req, "users");

const HIDDEN = {
  code: "DIRECTORY_HIDDEN",
  message: "Your school keeps its staff directory for staff. To reach a teacher, send them a message.",
};

/** True when the caller is in a family view and the school keeps the directory for staff. */
const hiddenFrom = async (req) => isFamilyView(req.user.role) && !(await visibleToFamilies(db, req.user.school));

/** Entries with their photos signed; an inactive account's entry only for the people who manage users. */
const entriesFor = async (req, rows) => {
  const visible = managesUsers(req) ? rows : rows.filter((r) => !(r.user_id && r.account_inactive));
  const photos = await signedPhotoUrls(visible.map((r) => r.photo_path));
  return visible.map((r) => toEntry(r, photos));
};

const loadEntry = async (req, staffId) => {
  const { rows } = await db.query(staffQueries.selectStaffById, [staffId, req.user.school]);
  const [entry] = await entriesFor(req, rows);
  return entry ?? null;
};

/** One of the school's staff accounts that can be linked, or a StaffError. */
const accountFor = async (client, school, userId) => {
  if (typeof userId !== "string" || !UUID_RE.test(userId)) throw new StaffError(400, "userId must be a staff account's id");
  const { rows } = await client.query(staffQueries.selectStaffAccounts, [school, userId]);
  if (!rows[0]) throw new StaffError(404, "That staff account isn't at your school, or is archived");
  return rows[0];
};

const sendError = (res, error, fallback) => {
  if (error instanceof StaffError) return fail(res, error.status, error.message, error.extra);
  if (error?.code === "23505") return fail(res, 409, "That account already has an entry in the directory", { code: "ALREADY_LINKED" });
  logger.error(error);
  return fail(res, 500, fallback);
};

// GET /api/staff
// The school is always the caller's own: a ?school= or body school is ignored
// (staff, parents and their pickers only ever see their own directory).
const getStaffBySchool = async (req, res) => {
  try {
    if (await hiddenFrom(req)) return fail(res, 403, HIDDEN.message, { code: HIDDEN.code });
    const { rows } = await db.query(staffQueries.selectStaffBySchool, [req.user.school]);
    return res.status(200).json({ status: "success", data: await entriesFor(req, rows) });
  } catch (error) {
    logger.error(error);
    return fail(res, 500, "Error fetching staff");
  }
};

// GET /api/staff/settings
// Who can see the directory, for every role of the school: the parent menu
// leaves Staff Directory out when families can't.
const getDirectorySettings = async (req, res) => {
  try {
    const visible = await visibleToFamilies(db, req.user.school);
    return res.status(200).json({ status: "success", data: { visibleToFamilies: visible } });
  } catch (error) {
    logger.error(error);
    return fail(res, 500, "Error reading the staff directory settings");
  }
};

// PUT /api/staff/settings (users) { visibleToFamilies: boolean }
const updateDirectorySettings = async (req, res) => {
  const value = req.body?.visibleToFamilies;
  if (typeof value !== "boolean") return fail(res, 400, "visibleToFamilies must be true or false");
  try {
    const { rows } = await db.query(staffQueries.upsertDirectorySettings, [req.user.school, value, req.user.userId ?? null]);
    logger.info({ school: req.user.school, visibleToFamilies: value }, "Staff directory visibility changed");
    return res.status(200).json({ status: "success", data: { visibleToFamilies: rows[0].visible_to_families } });
  } catch (error) {
    logger.error(error);
    return fail(res, 500, "Error saving the staff directory settings");
  }
};

// GET /api/staff/accounts (users)
// The school's teacher and admin accounts, each with what its entry would
// show and whether it already has one: for "From a staff account" and Sync.
const getStaffAccounts = async (req, res) => {
  try {
    const { rows } = await db.query(staffQueries.selectStaffAccounts, [req.user.school, null]);
    return res.status(200).json({ status: "success", data: rows.map(toAccount) });
  } catch (error) {
    logger.error(error);
    return fail(res, 500, "Error fetching staff accounts");
  }
};

// GET /api/staff/:staffId
const getStaffById = async (req, res) => {
  const { staffId } = req.params;
  if (!UUID_RE.test(staffId ?? "")) return fail(res, 404, "Staff member not found");
  try {
    if (await hiddenFrom(req)) return fail(res, 403, HIDDEN.message, { code: HIDDEN.code });
    const entry = await loadEntry(req, staffId);
    if (!entry) return fail(res, 404, "Staff member not found");
    return res.status(200).json({ status: "success", data: entry });
  } catch (error) {
    logger.error(error);
    return fail(res, 500, "Error fetching staff member");
  }
};

/**
 * Insert a linked entry for an account. The role is stored only when it
 * differs from the automatic one, so a blank or unchanged role keeps
 * following the account.
 */
const insertLinked = async (client, school, account, body = {}) => {
  const snap = snapshotOf(account);
  const role = text(body.staffRole);
  const { rows } = await client.query(staffQueries.insertStaff, [
    school, snap.fullName, role && role !== snap.autoRole ? role : null, jsonOrNull(snap.teachingAssignments),
    snap.homeroomGrade, snap.email, text(body.phone), text(body.preferredContact),
    text(body.phoneContactHours), text(body.emailContactHours), account.user_id,
  ]);
  return rows[0].staff_id;
};

// POST /api/staff
// { userId, staffRole?, phone?, ... } adds an entry that follows that
// account; without userId the office types the whole entry (fullName and
// staffRole required).
const createStaff = async (req, res) => {
  const body = req.body ?? {};
  const { school } = req.user;
  try {
    let staffId;
    if (body.userId) {
      staffId = await inTransaction(async (client) => {
        const account = await accountFor(client, school, body.userId);
        if (account.linked_staff_id) {
          throw new StaffError(409, "That account already has an entry in the directory", { code: "ALREADY_LINKED", staffId: account.linked_staff_id });
        }
        return insertLinked(client, school, account, body);
      });
    } else {
      const fullName = text(body.fullName);
      const staffRole = text(body.staffRole);
      if (!fullName || !staffRole) return fail(res, 400, "Missing required fields: fullName, staffRole");
      const { rows } = await db.query(staffQueries.insertStaff, [
        school, fullName, staffRole, jsonOrNull(assignments(body.teachingAssignments)),
        text(body.homeroomGrade), text(body.email), text(body.phone), text(body.preferredContact),
        text(body.phoneContactHours), text(body.emailContactHours), null,
      ]);
      staffId = rows[0].staff_id;
    }
    logger.info({ school, staffId, linked: Boolean(body.userId) }, "Staff directory entry created");
    return res.status(201).json({ status: "success", data: await loadEntry(req, staffId) });
  } catch (error) {
    return sendError(res, error, "Error creating staff member");
  }
};

const ACCOUNT_FIELDS = ["fullName", "email", "teachingAssignments", "homeroomGrade"];

// PATCH /api/staff/:staffId
// Changes only the fields the body names ('' or null clears one).
// { userId } links the entry to an account (its name, email, classes and
// homeroom then follow it); { userId: null } unlinks it, keeping what it
// showed. A linked entry's account fields can't be edited, and a staffRole
// that is blank or equal to the automatic one goes back to automatic.
const updateStaff = async (req, res) => {
  const { staffId } = req.params;
  const body = req.body ?? {};
  const { school } = req.user;
  if (!UUID_RE.test(staffId ?? "")) return fail(res, 404, "Staff member not found or unauthorized");

  try {
    await inTransaction(async (client) => {
      const { rows } = await client.query(staffQueries.selectStaffForUpdate, [staffId, school]);
      const row = rows[0];
      if (!row) throw new StaffError(404, "Staff member not found or unauthorized");

      const next = {
        fullName: row.full_name,
        staffRole: row.staff_role,
        teachingAssignments: row.teaching_assignments ?? null,
        homeroomGrade: row.homeroom_grade,
        email: row.email,
        phone: row.phone,
        preferredContact: row.preferred_contact,
        phoneContactHours: row.phone_contact_hours,
        emailContactHours: row.email_contact_hours,
        userId: row.user_id,
      };

      // The account the entry follows after this edit, and its values now.
      let account = null;
      if (has(body, "userId") && body.userId !== row.user_id) {
        if (body.userId) {
          account = await accountFor(client, school, body.userId);
          if (account.linked_staff_id && account.linked_staff_id !== row.staff_id) {
            throw new StaffError(409, "That account already has an entry in the directory", { code: "ALREADY_LINKED", staffId: account.linked_staff_id });
          }
          next.userId = account.user_id;
        } else {
          // Unlink: keep showing what the account says today (archived or not).
          const current = row.user_id ? (await client.query(staffQueries.selectStaffById, [staffId, school])).rows[0] : null;
          if (current && current.account_email) {
            const snap = snapshotOf(current);
            Object.assign(next, {
              fullName: snap.fullName || next.fullName,
              email: snap.email,
              teachingAssignments: snap.teachingAssignments ? JSON.stringify(snap.teachingAssignments) : null,
              homeroomGrade: snap.homeroomGrade,
              staffRole: next.staffRole || snap.autoRole,
            });
          }
          next.userId = null;
        }
      } else if (row.user_id) {
        // Still linked: the account's values now, even when it is archived.
        const current = (await client.query(staffQueries.selectStaffById, [staffId, school])).rows[0];
        account = current && current.account_email ? current : null;
      }

      const linked = Boolean(next.userId);
      for (const key of ["fullName", "staffRole", "homeroomGrade", "email", "phone", "preferredContact", "phoneContactHours", "emailContactHours"]) {
        if (!has(body, key) || (linked && ACCOUNT_FIELDS.includes(key))) continue;
        next[key] = text(body[key]);
      }
      if (has(body, "teachingAssignments") && !linked) next.teachingAssignments = jsonOrNull(assignments(body.teachingAssignments));

      if (linked && account) {
        const snap = snapshotOf(account);
        Object.assign(next, {
          fullName: snap.fullName || next.fullName,
          email: snap.email,
          teachingAssignments: jsonOrNull(snap.teachingAssignments),
          homeroomGrade: snap.homeroomGrade,
        });
        // Blank, or the same as the automatic role: follow the account.
        if (!next.staffRole || next.staffRole === snap.autoRole) next.staffRole = null;
      } else if (linked) {
        // Linked to an account that is gone or archived: keep the stored values.
        if (has(body, "staffRole") && !next.staffRole) next.staffRole = null;
      } else if (!next.fullName || !next.staffRole) {
        throw new StaffError(400, "An entry without an account needs a name and a role");
      }

      if (typeof next.teachingAssignments === "object" && next.teachingAssignments !== null) {
        next.teachingAssignments = JSON.stringify(next.teachingAssignments);
      }

      await client.query(staffQueries.updateStaffById, [
        staffId, school, next.fullName, next.staffRole, next.teachingAssignments, next.homeroomGrade,
        next.email, next.phone, next.preferredContact, next.phoneContactHours, next.emailContactHours, next.userId,
      ]);
    });

    logger.info({ school, staffId }, "Staff directory entry updated");
    return res.status(200).json({ status: "success", data: await loadEntry(req, staffId) });
  } catch (error) {
    return sendError(res, error, "Error updating staff member");
  }
};

// POST /api/staff/sync { add: [userId], link: [{ staffId, userId }] }
// Adds an entry for each account and links each typed-in entry to its
// account, in one go. Accounts that already have an entry are skipped.
const syncStaff = async (req, res) => {
  const body = req.body ?? {};
  const { school } = req.user;
  const add = Array.isArray(body.add) ? body.add : [];
  const link = Array.isArray(body.link) ? body.link : [];
  if (!add.length && !link.length) return fail(res, 400, "Nothing to add or link");
  if (add.length + link.length > MAX_SYNC) return fail(res, 400, `At most ${MAX_SYNC} at once`);
  if (add.some((id) => typeof id !== "string" || !UUID_RE.test(id))
    || link.some((l) => !l || !UUID_RE.test(String(l.staffId ?? "")) || !UUID_RE.test(String(l.userId ?? "")))) {
    return fail(res, 400, "add is a list of account ids; link is a list of { staffId, userId }");
  }

  try {
    const result = await inTransaction(async (client) => {
      const { rows } = await client.query(staffQueries.selectStaffAccounts, [school, null]);
      const accounts = new Map(rows.map((r) => [r.user_id, r]));
      const taken = new Set(rows.filter((r) => r.linked_staff_id).map((r) => r.user_id));
      let added = 0;
      let linked = 0;
      let skipped = 0;

      for (const { staffId, userId } of link) {
        const account = accounts.get(userId);
        const { rows: [entry] } = await client.query(staffQueries.selectStaffForUpdate, [staffId, school]);
        if (!account || taken.has(userId) || !entry || entry.user_id) {
          skipped += 1;
          continue;
        }
        const snap = snapshotOf(account);
        const role = entry.staff_role && entry.staff_role.trim() !== snap.autoRole ? entry.staff_role : null;
        await client.query(staffQueries.updateStaffById, [
          staffId, school, snap.fullName || entry.full_name, role, jsonOrNull(snap.teachingAssignments), snap.homeroomGrade,
          snap.email, entry.phone, entry.preferred_contact, entry.phone_contact_hours, entry.email_contact_hours, userId,
        ]);
        taken.add(userId);
        linked += 1;
      }

      for (const userId of [...new Set(add)]) {
        const account = accounts.get(userId);
        if (!account || taken.has(userId)) {
          skipped += 1;
          continue;
        }
        await insertLinked(client, school, account);
        taken.add(userId);
        added += 1;
      }
      return { added, linked, skipped };
    });

    logger.info({ school, ...result }, "Staff directory synced with accounts");
    return res.status(200).json({ status: "success", data: result });
  } catch (error) {
    return sendError(res, error, "Error syncing the staff directory");
  }
};

// DELETE /api/staff/:staffId
const deleteStaff = async (req, res) => {
  const { staffId } = req.params;
  const { school } = req.user;
  if (!UUID_RE.test(staffId ?? "")) return fail(res, 404, "Staff member not found or unauthorized");

  try {
    const { rows } = await db.query(staffQueries.deleteStaffById, [staffId, school]);
    if (rows.length === 0) return fail(res, 404, "Staff member not found or unauthorized");
    logger.info({ school, staffId }, "Staff directory entry deleted");
    return res.status(200).json({ status: "success", message: "Staff member deleted" });
  } catch (error) {
    logger.error(error);
    return fail(res, 500, "Error deleting staff member");
  }
};

module.exports = {
  getDirectorySettings,
  updateDirectorySettings,
  getStaffBySchool,
  getStaffAccounts,
  getStaffById,
  createStaff,
  updateStaff,
  syncStaff,
  deleteStaff,
};
