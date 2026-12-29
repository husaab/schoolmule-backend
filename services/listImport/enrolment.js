// services/listImport/enrolment.js
//
// Who is in which class, noted when an import is applied and looked at again
// when it is undone: has a person changed it since? Two things look like that
// and aren't: another list import enrolling the same people in the classes it
// made, and a student who has been deleted.

// $1 student_id[] or class_id[]
const selectOf = (own, other) => `SELECT ${own} AS id, array_agg(${other}::text ORDER BY ${other}) AS others FROM class_students WHERE ${own} = ANY($1::uuid[]) GROUP BY ${own}`;
const QUERIES = { student: selectOf('student_id', 'class_id'), class: selectOf('class_id', 'student_id') };

/** @param {'student'|'class'} entity -> Map(id -> the ids on the other side) */
async function enrolmentsOf(client, entity, ids) {
  const found = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return found;
  for (const row of (await client.query(QUERIES[entity], [ids])).rows) found.set(row.id, row.others);
  return found;
}

// What the school's other imports made, with who they put where. $1 school, $2 this batch, $3 'student' | 'class', $4 ids
const selectOthers = `
  SELECT r.entity_id::text AS id, r.before FROM import_records r JOIN import_batches b ON b.batch_id = r.batch_id
   WHERE b.school::text = $1 AND b.batch_id <> $2 AND r.entity = $3 AND r.action = 'created' AND r.entity_id = ANY($4::uuid[])`;
const madeByOthers = async (client, { school, batchId }, entity, ids) => (ids.length
  ? new Map((await client.query(selectOthers, [school, batchId, entity, ids])).rows.map((r) => [r.id, r.before || {}])) : new Map());

/** For each record: { joined, left }, what is on the other side now and wasn't, and the reverse. */
function changes(before, now) {
  return new Map([...now].map(([id, current]) => {
    const was = new Set(before.get(id));
    const is = new Set(current);
    return [id, { joined: current.filter((x) => !was.has(x)), left: [...was].filter((x) => !is.has(x)) }];
  }));
}

const bothSides = (changed) => [...new Set([...changed.values()].flatMap((c) => [...c.joined, ...c.left]))];

/**
 * The students of this import whom a person has moved.
 * @param {Map<string, string[]>} before  student -> the classes they were put in
 * @returns {Promise<Set<string>>}
 */
async function studentsMoved(client, batch, before) {
  const now = await enrolmentsOf(client, 'student', [...before.keys()]);
  const changed = changes(before, now);
  const touched = bothSides(changed);
  const theirs = await madeByOthers(client, batch, 'class', touched);
  const { rows: still } = touched.length ? await client.query('SELECT class_id::text AS id FROM classes WHERE class_id = ANY($1::uuid[])', [touched]) : { rows: [] };
  const exists = new Set(still.map((r) => r.id));
  const byAPerson = (student) => ({ joined, left }) => joined.some((c) => !theirs.get(c)?.students?.includes(student)) || left.some((c) => !(theirs.has(c) && !exists.has(c)));
  return new Set([...changed].filter(([id, c]) => byAPerson(id)(c)).map(([id]) => id));
}

/**
 * The classes of this import whose students a person has changed.
 * @param {Map<string, string[]>} before  class -> the students put in it
 * @returns {Promise<{ moved: Set<string>, now: Map<string, string[]> }>}
 */
async function classesMoved(client, batch, before) {
  const now = await enrolmentsOf(client, 'class', [...before.keys()]);
  const changed = changes(before, now);
  const touched = bothSides(changed);
  const theirs = await madeByOthers(client, batch, 'student', touched);
  const { rows: living } = touched.length ? await client.query('SELECT student_id::text AS id FROM students WHERE student_id = ANY($1::uuid[])', [touched]) : { rows: [] };
  const alive = new Set(living.map((r) => r.id));
  const byAPerson = (cls) => ({ joined, left }) => joined.some((s) => alive.has(s) && !theirs.get(s)?.classes?.includes(cls)) || left.some((s) => alive.has(s));
  return { moved: new Set([...changed].filter(([id, c]) => byAPerson(id)(c)).map(([id]) => id)), now };
}

module.exports = { enrolmentsOf, studentsMoved, classesMoved };
