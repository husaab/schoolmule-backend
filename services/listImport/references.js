// services/listImport/references.js
//
// What has been built on a student, class or account since it was made: every
// row of any table that points at it. The tables are asked of the database
// itself, by its foreign keys and by the names such columns have, so one added
// next year counts without anyone remembering this file.
//
// Lock the rows you ask about first (FOR UPDATE): a new row that points at one
// then waits, and can't appear between the question and the delete.

const TARGETS = {
  student: { table: 'students_all', key: 'student_id', named: ['student_id', 'student_ids'] },
  class: { table: 'classes', key: 'class_id', named: ['class_id', 'class_ids'] },
  user: { table: 'users', key: 'user_id', named: ['teacher_id'] },
};
// The import's own notes, and logs of what happened, which stand by themselves.
const NOT_BUILT_ON = ['import_records', 'import_batches', 'audit_log', 'family_link_audit'];

// $1 table, $2 its key column, $3 other columns' names, $4 tables, or columns as table.column, to leave out
const selectColumns = `
  SELECT c.oid::regclass::text AS table_name, c.relname AS plain_name, quote_ident(a.attname) AS column_name, t.typname = '_uuid' AS is_list
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    JOIN pg_type t ON t.oid = a.atttypid AND t.typname IN ('uuid', '_uuid')
   WHERE c.relkind IN ('r', 'p') AND c.relname <> ALL($4::text[]) AND c.relname || '.' || a.attname <> ALL($4::text[])
     AND NOT (c.oid = $1::regclass AND a.attname = $2)
     AND (a.attname = ANY($3::text[]) OR EXISTS (
       SELECT 1 FROM pg_constraint k
        WHERE k.contype = 'f' AND k.conrelid = c.oid AND k.confrelid = $1::regclass
          AND a.attnum = k.conkey[array_position(k.confkey, (SELECT p.attnum FROM pg_attribute p WHERE p.attrelid = $1::regclass AND p.attname = $2))]))
   ORDER BY 1, 3`;

/**
 * @param {'student'|'class'|'user'} entity
 * @param {string[]} ids
 * @param {string[]} [except] tables, or columns as table.column, the caller judges itself
 * @returns {Promise<Map<string, Set<string>>>} id -> the tables with a row that points at it
 */
async function tablesPointingAt(client, entity, ids, except = []) {
  const found = new Map();
  if (!ids.length) return found;
  const { table, key, named } = TARGETS[entity];
  const { rows: columns } = await client.query(selectColumns, [table, key, named, [...NOT_BUILT_ON, ...except]]);
  // Names come from the catalogue, quoted by it.
  const each = columns.map(({ table_name: from, plain_name: name, column_name: column, is_list: list }) => (list
    ? `SELECT '${name.replace(/'/g, "''")}' AS source, x.id FROM ${from}, unnest(${column}) AS x(id) WHERE ${column} && $1::uuid[] AND x.id = ANY($1::uuid[])`
    : `SELECT '${name.replace(/'/g, "''")}' AS source, ${column} AS id FROM ${from} WHERE ${column} = ANY($1::uuid[])`));
  const { rows } = await client.query(`SELECT DISTINCT source, id FROM (${each.join(' UNION ALL ')}) AS pointing`, [ids]);
  for (const { source, id } of rows) found.set(id, (found.get(id) || new Set()).add(source));
  return found;
}

module.exports = { tablesPointingAt };
