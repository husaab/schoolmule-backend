// services/secondary/creditAuthority.js
//
// The periods in which a school could grant Ontario credits. Only the Ministry
// gives that right (after an inspection) and can take it away, so a school
// can't switch it on: it asks, and SchoolMule's owner confirms it in Observe.
//
// Without it the server refuses Ministry course codes, credits and the Ontario
// Student Transcript. A period that ends is kept: credits earned during it
// stay valid, so what counts is always the day the mark was for.

const db = require('../../config/database');
const logger = require('../../logger');
const { readCalendarDate } = require('../../utils/calendarDate');
const { SecondaryError, settingsOf } = require('./settings');

const UNDEFINED_TABLE = '42P01';

const SELECT = `
  SELECT authority_id, school::text AS school, granted_on::text AS granted_on, ended_on::text AS ended_on, note, confirmed_at
    FROM school_credit_authority`;
const toPeriod = (r) => ({
  authorityId: r.authority_id, grantedOn: r.granted_on, endedOn: r.ended_on, note: r.note, confirmedAt: r.confirmed_at,
});

/** The school's periods, newest first. */
async function periodsOf(school, client = db) {
  try {
    const { rows } = await client.query(`${SELECT} WHERE school = $1 ORDER BY granted_on DESC`, [school]);
    return rows.map(toPeriod);
  } catch (err) {
    if (err.code === UNDEFINED_TABLE) return [];
    throw err;
  }
}

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
/** Was a school with these periods allowed to grant credits on this day ('YYYY-MM-DD')? Both end days count. */
const covers = (periods, day) => periods.some((p) => p.grantedOn <= day && (!p.endedOn || day <= p.endedOn));

/** May the school grant credits today? False for a school with high school off. */
async function canGrant(school, { client = db, on = today() } = {}) {
  return (await settingsOf(school, client)).enabled && covers(await periodsOf(school, client), on);
}

const NOT_YET = "Your school isn't set up to grant Ontario credits on SchoolMule. An admin can ask for it in School Settings.";
async function assertCanGrant(school, options) {
  if (!(await canGrant(school, options))) throw new SecondaryError(403, 'NO_CREDIT_AUTHORITY', NOT_YET);
}

/** The school asks SchoolMule to confirm its right to grant credits. */
async function request(school, userId) {
  const settings = await settingsOf(school);
  if (!settings.enabled) throw new SecondaryError(409, 'HIGH_SCHOOL_OFF', 'Turn on high school grades first.');
  if (!settings.ministrySchoolNumber) throw new SecondaryError(400, 'NO_SCHOOL_NUMBER', "Save your school's 6-digit Ministry number (BSID) first. SchoolMule checks it against the Ministry's list.");
  if (covers(await periodsOf(school), today())) throw new SecondaryError(409, 'ALREADY_CONFIRMED', 'Your school can already grant credits.');
  await db.query(
    'UPDATE school_secondary_settings SET credit_requested_at = NOW(), credit_requested_by = $2 WHERE school = $1', [school, userId]);
  return settings;
}

async function requestedAt(school) {
  const { rows: [row] } = await db.query('SELECT credit_requested_at FROM school_secondary_settings WHERE school = $1', [school]);
  return row?.credit_requested_at ?? null;
}

const day = (raw) => {
  const read = readCalendarDate(raw);
  return read.ok ? read.value : null;
};

function readPeriod(body = {}) {
  const grantedOn = day(body.grantedOn);
  if (!grantedOn) throw new SecondaryError(400, 'BAD_DATE', 'Enter the day the Ministry granted it.');
  const endedOn = body.endedOn ? day(body.endedOn) : null;
  if (body.endedOn && !endedOn) throw new SecondaryError(400, 'BAD_DATE', "We couldn't read the end date.");
  if (endedOn && endedOn < grantedOn) throw new SecondaryError(400, 'BAD_DATE', 'It can only end on or after the day it was granted.');
  return { grantedOn, endedOn, note: body.note ? String(body.note).trim().slice(0, 500) || null : null };
}

/** The owner adds a period. */
async function addPeriod(school, body, ownerId) {
  if (!(await settingsOf(school)).enabled) throw new SecondaryError(409, 'HIGH_SCHOOL_OFF', 'This school has high school grades off. It turns them on in its own School Settings.');
  const next = readPeriod(body);
  const overlaps = (await periodsOf(school)).some((p) => p.grantedOn <= (next.endedOn ?? '9999-12-31') && next.grantedOn <= (p.endedOn ?? '9999-12-31'));
  if (overlaps) throw new SecondaryError(409, 'OVERLAPS', 'That overlaps a period already here. Change that one instead.');
  const { rows: [row] } = await db.query(
    `INSERT INTO school_credit_authority (school, granted_on, ended_on, note, confirmed_by, ended_by)
     VALUES ($1, $2, $3, $4, $5::uuid, CASE WHEN $3::date IS NOT NULL THEN $5::uuid END)
     RETURNING authority_id, granted_on::text AS granted_on, ended_on::text AS ended_on, note, confirmed_at`,
    [school, next.grantedOn, next.endedOn, next.note, ownerId]);
  await db.query('UPDATE school_secondary_settings SET credit_requested_at = NULL, credit_requested_by = NULL WHERE school = $1', [school]);
  return toPeriod(row);
}

/** Credits already on students' records were granted on days the school had the right to: new dates must still cover them. */
async function assertNoCreditsLeftOut(school, before, next) {
  const { rows: [left] } = await db.query(
    `SELECT COUNT(*)::int AS credits, MIN(completed_on)::text AS first, MAX(completed_on)::text AS last
       FROM course_attempts
      WHERE school = $1 AND source = 'class' AND is_ministry AND credit_earned > 0
        AND completed_on >= $2::date AND completed_on <= COALESCE($3::date, 'infinity')
        AND NOT (completed_on >= $4::date AND completed_on <= COALESCE($5::date, 'infinity'))`,
    [school, before.grantedOn, before.endedOn, next.grantedOn, next.endedOn]);
  if (!left.credits) return;
  const when = left.first === left.last ? `on ${left.first}` : `from ${left.first} to ${left.last}`;
  throw new SecondaryError(409, 'CREDITS_GRANTED', `${left.credits} ${left.credits === 1 ? 'mark that earned a credit was' : 'marks that earned credits were'} locked with a report ${when}, and these dates would leave ${left.credits === 1 ? 'it' : 'them'} out. Choose dates that cover ${left.credits === 1 ? 'it' : 'them'}.`);
}

/** The owner corrects a period, or ends it by giving its last day. */
async function changePeriod(school, authorityId, body, ownerId) {
  const periods = await periodsOf(school);
  const before = periods.find((p) => p.authorityId === authorityId);
  if (!before) throw new SecondaryError(404, 'NOT_FOUND', "That period isn't there any more.");
  const next = readPeriod({ ...before, ...body });
  const overlaps = periods.some((p) => p !== before && p.grantedOn <= (next.endedOn ?? '9999-12-31') && next.grantedOn <= (p.endedOn ?? '9999-12-31'));
  if (overlaps) throw new SecondaryError(409, 'OVERLAPS', 'That overlaps another period.');
  await assertNoCreditsLeftOut(school, before, next);
  const { rows: [row] } = await db.query(
    `UPDATE school_credit_authority
        SET granted_on = $3, ended_on = $4, note = $5, ended_by = CASE WHEN $4::date IS NULL THEN NULL ELSE $6::uuid END
      WHERE school = $1 AND authority_id = $2
      RETURNING authority_id, granted_on::text AS granted_on, ended_on::text AS ended_on, note, confirmed_at`,
    [school, authorityId, next.grantedOn, next.endedOn, next.note, ownerId]);
  return { before, after: toPeriod(row) };
}

/** Every school that has touched high school, for Observe: Map(code -> ...). Null without the tables. */
async function forObserve() {
  try {
    const { rows: settings } = await db.query(
      `SELECT h.school::text AS school, h.enabled, h.top_grade, h.ministry_school_number, s.board_name, h.credit_requested_at
         FROM school_secondary_settings h LEFT JOIN schools s ON s.school_code = h.school`);
    const { rows: periods } = await db.query(`${SELECT} ORDER BY granted_on DESC`);
    return new Map(settings.map((s) => [s.school, {
      enabled: s.enabled,
      topGrade: s.enabled ? s.top_grade : null,
      ministrySchoolNumber: s.ministry_school_number,
      boardName: s.board_name,
      creditRequestedAt: s.credit_requested_at,
      periods: periods.filter((p) => p.school === s.school).map(toPeriod),
    }]));
  } catch (err) {
    if (err.code === UNDEFINED_TABLE) return null;
    throw err;
  }
}

/** What the session says about high school: null while it is off. Never fails a sign-in. */
async function sessionView(school) {
  try {
    const settings = await settingsOf(school);
    if (!settings.enabled) return null;
    return { topGrade: settings.topGrade, credits: covers(await periodsOf(school), today()) };
  } catch (err) {
    logger.warn({ err, school }, 'High school settings could not be read for the session');
    return null;
  }
}

module.exports = { periodsOf, covers, canGrant, assertCanGrant, request, requestedAt, addPeriod, changePeriod, forObserve, sessionView, today };
