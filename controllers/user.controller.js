const db = require("../config/database");
const bcrypt = require("bcrypt");
const userQueries = require("../queries/user.queries");
const logger = require("../logger");
const { can, isFullAdmin } = require("../services/access/access");
const { checkTouch } = require("../services/access/escalation");
const { invalidateUser } = require("../services/access/accessStore");
const { keepingAnAdmin, refusedLastAdmin } = require("../services/schools/lastAdmin");
const { addressTaken } = require("../services/account/addressTaken");
const { PASSWORD_MIN, isLongEnough } = require("../services/account/passwords");
const { isPlatformOwner } = require("../middleware/requirePlatformOwner");

// email_token is a secret (it verifies the account) and is never sent out.
const toUser = (user) => ({
  userId: user.user_id,
  username: user.username,
  fullName: `${user.first_name} ${user.last_name}`,
  firstName: user.first_name,
  lastName: user.last_name,
  email: user.email,
  school: user.school,
  role: user.role,
  createdAt: user.created_at,
  lastModifiedAt: user.last_modified_at,
  isVerified: user.is_verified,
});

// Managing other accounts needs the `users` permission (RBAC). The Users page
// (/api/admin/users) is the real admin surface; these legacy routes keep only
// the same rules, never more.
const isAdmin = (req) => can(req, "users");
const LEGACY_ROLES = ["ADMIN", "TEACHER", "PARENT"];

// A user may act on their own record; a `users` holder may act on anyone in
// their school except a full admin (unless they are one).
const canAccess = (req, target) =>
  target.user_id === req.user?.userId
  || (isAdmin(req) && target.school === req.user?.school && checkTouch(req.access, target).ok);

const forbidden = (res) =>
  res.status(403).json({ status: "failed", message: "You don't have access to this user" });

const getAllUser = async (req, res) => {
  if (!isAdmin(req)) return forbidden(res);

  try {
    const { rows } = await db.query(userQueries.selectUsersBySchool, [req.user.school]);

    logger.info("All users fetched successfully");
    return res.status(200).json({ status: "success", data: rows.map(toUser) });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error fetching users" });
  }
};

const getUsersBySchool = async (req, res) => {
  const { school } = req.params;
  if (!isAdmin(req) || school !== req.user.school) return forbidden(res);

  try {
    const { rows } = await db.query(userQueries.selectUsersBySchool, [school]);
    return res.status(200).json({ status: "success", data: rows.map(toUser) });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error fetching users by school" });
  }
};

const getUserByEmail = async (req, res) => {
  const { email } = req.params;
  if (!email) {
    return res.status(400).json({ status: "failed", message: "Email is required" });
  }

  try {
    const result = await db.query(userQueries.selectByEmail, [email]);
    const user = result.rows[0];

    // Out-of-scope users read as missing so the endpoint can't probe for emails.
    if (!user || !canAccess(req, user)) {
      return res.status(404).json({ status: "failed", message: "User not found" });
    }

    return res.status(200).json({ status: "success", data: toUser(user) });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Internal Server Error" });
  }
};

const getUser = async (req, res) => {
  const id = req.params.id;
  try {
    const result = await db.query(userQueries.selectById, [id]);
    const user = result.rows[0];

    if (!user || !canAccess(req, user)) {
      return res.status(404).json({ status: "failed", message: `User with id ${id} not found` });
    }

    return res.status(200).json({ status: "success", data: toUser(user) });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error fetching user" });
  }
};

const deleteUser = async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await db.query(userQueries.selectById, [id]);
    const target = rows[0];

    if (!target) {
      return res.status(404).json({ status: "failed", message: "User not found or already deleted" });
    }
    if (!isAdmin(req) || target.school !== req.user.school || !checkTouch(req.access, target).ok) return forbidden(res);

    // classes.teacher_id cascades in production: never delete a lead teacher.
    const { rows: lead } = await db.query(userQueries.countLeadClasses, [id]);
    if (lead[0].count > 0) {
      return res.status(409).json({
        status: "failed",
        message: "This user still leads classes. Reassign those first, or archive them instead.",
      });
    }

    await keepingAnAdmin({ school: target.school, userId: id }, (client) => client.query(userQueries.deleteUser, [id]));
    invalidateUser(id);

    logger.info({ status: "success", message: "User deleted" });
    return res.status(200).json({ status: "success", message: "User deleted successfully" });
  } catch (error) {
    if (refusedLastAdmin(res, error)) return undefined;
    // Records still point at them (check-ins are never deleted, for one).
    if (error.code === "23503") {
      return res.status(409).json({
        status: "failed",
        message: "This user still has records linked to them, such as check-ins. Archive them instead.",
      });
    }
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error deleting user" });
  }
};

const emailTaken = (res) =>
  res.status(409).json({ status: "failed", message: "An account with this email already exists" });

const updateUser = async (req, res) => {
  const { id } = req.params;
  const { username, school, role } = req.body;
  // Checked and saved the same way: without the spaces around it.
  const email = typeof req.body.email === "string" ? req.body.email.trim() : "";

  if (!email || !username || !school || !role) {
    return res.status(400).json({ status: "failed", message: "Missing required fields" });
  }

  const [firstName = "", lastName = ""] = username.split(" ");

  try {
    const { rows } = await db.query(userQueries.selectById, [id]);
    const target = rows[0];

    // Student logins are managed on Student accounts (as on the Users page):
    // edited here, one could be turned into staff with its session still open.
    if (!target || target.role === "STUDENT") {
      return res.status(404).json({ status: "failed", message: "User not found or not updated" });
    }
    if (!canAccess(req, target)) return forbidden(res);
    // Here you edit your own record; someone else's (email, name, role) only
    // as a full admin. A users holder edits others on the Users page, whose
    // escalation rules never let an address change hand over an account.
    if (target.user_id !== req.user.userId && !isFullAdmin(req)) return forbidden(res);

    // Nobody moves an account to another school, and only full admins change
    // roles here (the Users page applies the finer escalation rules).
    if (school !== target.school || (role !== target.role && (!isFullAdmin(req) || !LEGACY_ROLES.includes(role)))) {
      return forbidden(res);
    }

    // The form sends the address back even when only the name changed, so an
    // address that isn't changing is left alone.
    if (email !== target.email) {
      // Ownership goes by the address: only the owner may take it off their account.
      if (isPlatformOwner(target.email) && target.user_id !== req.user.userId) return forbidden(res);
      if (await addressTaken(email, { account: target, editorId: req.user.userId })) return emailTaken(res);
    }

    const save = (client) => client.query(userQueries.updateUserById, [email, username, firstName, lastName, school, role, id]);
    await (role === "ADMIN" ? save(db) : keepingAnAdmin({ school, userId: id }, save));
    invalidateUser(id);

    logger.info({ status: "success", message: "User updated" });
    return res.status(200).json({ status: "success", message: "User updated successfully" });
  } catch (error) {
    if (refusedLastAdmin(res, error)) return undefined;
    // Another save took the address after it was checked.
    if (error.code === "23505") return emailTaken(res);
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Internal Server Error" });
  }
};

// Settings → password. Someone who knows their password changes it with the
// current one. Someone who doesn't (signed up or joined with Google or Apple:
// users.password_set_at is NULL) sets one without it, but only within an hour
// of signing in, so a session left open on a shared device can't be used to
// put a password on someone else's account. Students never reach this route
// (the student fence), and a "view as" preview can't write (verifyUser).
const FRESH_SIGN_IN_SECONDS = 60 * 60;

const updatePassword = async (req, res) => {
  const { id } = req.params;
  const { oldPassword, newPassword } = req.body ?? {};

  if (id !== req.user?.userId) {
    return res.status(403).json({ status: "failed", message: "You can only change your own password" });
  }
  if (!isLongEnough(newPassword)) {
    return res.status(400).json({ status: "failed", code: "PASSWORD_TOO_SHORT", message: `Your password must be at least ${PASSWORD_MIN} characters.` });
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "SELECT password, password_set_at FROM users WHERE user_id = $1 AND NOT is_archived FOR UPDATE",
      [id]
    );
    if (rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ status: "failed", message: "User not found" });
    }

    const hasPassword = rows[0].password_set_at !== null;
    if (hasPassword) {
      if (typeof oldPassword !== "string" || !oldPassword) {
        await client.query("ROLLBACK");
        return res.status(400).json({ status: "failed", code: "CURRENT_PASSWORD_REQUIRED", message: "Enter your current password." });
      }
      if (!(await bcrypt.compare(oldPassword, rows[0].password))) {
        await client.query("ROLLBACK");
        // 400, not 401: the clients sign the person out on any 401.
        return res.status(400).json({ status: "failed", code: "CURRENT_PASSWORD_WRONG", message: "Your current password isn't right." });
      }
    } else {
      // authAt survives a token reissue; older tokens only have iat.
      const signedInAt = Number(req.user.authAt ?? req.user.iat) || 0;
      if (Date.now() / 1000 - signedInAt > FRESH_SIGN_IN_SECONDS) {
        await client.query("ROLLBACK");
        return res.status(403).json({
          status: "failed",
          code: "REAUTH_REQUIRED",
          message: "For your security, sign out and sign in again, then set your password.",
        });
      }
    }

    const hashed = await bcrypt.hash(newPassword, 10);
    await client.query(userQueries.updatePassword, [hashed, id]);
    // Any emailed password or invite link dies with the old password.
    await client.query("DELETE FROM password_reset_tokens WHERE user_id = $1", [id]);
    await client.query("COMMIT");
    return res.status(200).json({
      status: "success",
      message: hasPassword ? "Password changed" : "Password set",
      data: { hasPassword: true },
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    logger.error({ err: error }, "Password update failed");
    return res.status(500).json({ status: "failed", message: "Internal Server Error" });
  } finally {
    client.release();
  }
};

module.exports = {
  getAllUser,
  getUser,
  deleteUser,
  updateUser,
  getUserByEmail,
  updatePassword,
  getUsersBySchool
};
