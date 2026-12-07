// queries/teachingStaff.js
//
// "Teaching staff": the people who teach at a school. Every TEACHER, plus an
// ADMIN whose account has "Also teaches" on (users.also_teaches). This is the
// one definition for teacher pickers, teacher headcounts and anything else
// that asks "is this person a teacher?". Don't test role = 'TEACHER' for that:
// it leaves out a principal who teaches.
//
// It is a different question from "is this a staff account?" (TEACHER or
// ADMIN, whatever they do), which STAFF_ACCOUNT answers, and from "do they
// teach this class?", which the class links answer.
//
// `u` is the users alias. role is an enum in prod and TEXT in the test seed,
// hence the casts. services/access/teaching.js is the JS twin.

const TEACHING_STAFF = (u) =>
  `(${u}.role::text = 'TEACHER' OR (${u}.role::text = 'ADMIN' AND ${u}.also_teaches IS TRUE))`;

const STAFF_ACCOUNT = (u) => `${u}.role::text IN ('TEACHER', 'ADMIN')`;

module.exports = { TEACHING_STAFF, STAFF_ACCOUNT };
