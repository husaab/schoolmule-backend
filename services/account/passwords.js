// services/account/passwords.js
//
// The one rule for the password an adult chooses: signing up at a school,
// starting a school, Forgot password and Settings. (Students have a stricter one,
// services/classroom/studentInvites.js.) Nothing is trimmed from a password, and
// there is no upper limit but that of the request it comes in.

const bcrypt = require('bcrypt');

const PASSWORD_MIN = 6;
const PASSWORD_TOO_SHORT = `Password must be at least ${PASSWORD_MIN} characters.`;
const ROUNDS = 10;

/** @param {unknown} password */
const isLongEnough = (password) => typeof password === 'string' && password.length >= PASSWORD_MIN;
/** What goes in users.password, with users.password_set_at. */
const hashPassword = (password) => bcrypt.hash(password, ROUNDS);

module.exports = { PASSWORD_MIN, PASSWORD_TOO_SHORT, isLongEnough, hashPassword };
