#!/usr/bin/env node
// scripts/backfillGeneralIntoClasses.js
//
// One-off catch-up for General Attendance reaching class attendance
// (class_attendance_general_sync_migration.sql). Days saved before then were
// never copied into the classes; this copies a school's saved general marks
// into its students' classes as a save on General Attendance would have: the
// general mark goes over the teacher's, and the teacher's mark is kept
// underneath (teacher_status), so clearing that general mark later brings it
// back. Reports read General Attendance only and don't change.
//
//   node --env-file=<backend .env> scripts/backfillGeneralIntoClasses.js
//     --school ALHAADIACADEMY      the school (required)
//     --to YYYY-MM-DD              last day (required): the last day before general marks reached classes
//     [--from YYYY-MM-DD]          first day (default: the start of the school's active school year)
//     [--apply]                    write; without it the copy runs and is rolled back
//
// Dry run by default: it says how many class marks would be added and how
// many teacher marks replaced, and writes nothing.
//
// Only for days from before the sync went live. Nothing records when a mark
// was saved, so on a later day a teacher's change made after the general
// save (which wins in their class) looks the same as a mark from before the
// sync, and the copy would go over it. Hence --to has no default.

const db = require('../config/database');
const attendanceQueries = require('../queries/attendance.queries');

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--school') out.school = next();
    else if (a === '--from') out.from = next();
    else if (a === '--to') out.to = next();
    else if (a === '--apply') out.apply = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Unknown option ${a}`);
  }
  return out;
}

const todayInToronto = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.school || !args.to) {
    console.log('Usage: backfillGeneralIntoClasses.js --school <SCHOOL> --to <last day before the sync, YYYY-MM-DD> [--from YYYY-MM-DD] [--apply]');
    process.exitCode = args.help ? 0 : 1;
    return;
  }

  let from = args.from;
  if (!from) {
    const { rows } = await db.query(
      `SELECT to_char(start_date, 'YYYY-MM-DD') AS start FROM school_years WHERE school::text = $1 AND is_active LIMIT 1`,
      [args.school],
    );
    if (!rows[0]) throw new Error(`${args.school} has no active school year: give --from`);
    from = rows[0].start;
  }
  const { to } = args;
  if (!ISO_DAY.test(from) || !ISO_DAY.test(to) || from > to) throw new Error('--from and --to must be days written YYYY-MM-DD, from first');
  if (to >= todayInToronto()) console.warn(`Warning: --to ${to} is today or later. Days after the sync went live may hold teachers' later changes, and the copy would go over them.`);

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(attendanceQueries.copyGeneralIntoClasses, [args.school, from, to]);
    const count = (outcome) => rows.filter((r) => r.outcome === outcome).length;
    await client.query(args.apply ? 'COMMIT' : 'ROLLBACK');

    const will = (done, todo) => (args.apply ? done : todo);
    console.log(`${args.school}, ${from} to ${to}${args.apply ? '' : ' (dry run: nothing written)'}`);
    console.log(`  ${count('added')} class marks ${will('added', 'would be added')} where the class had none`);
    console.log(`  ${count('replaced')} teacher marks ${will('replaced', 'would be replaced')} by a different general mark (the teacher's own kept underneath)`);
    console.log(`  ${count('matched')} teacher marks that already matched ${will('now show', 'would show')} as from General Attendance`);
    if (count('recopied')) console.log(`  ${count('recopied')} earlier copies ${will('brought', 'would be brought')} up to date with a changed general mark`);
    if (!args.apply && rows.length > 0) console.log('Run again with --apply to write them.');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

main()
  .catch((err) => {
    console.error(err.message || err);
    process.exitCode = 1;
  })
  .finally(() => db.end());
