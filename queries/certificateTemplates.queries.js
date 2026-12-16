// queries/certificateTemplates.queries.js
//
// A school's saved certificate designs (certificate_templates) and the
// template a Student View prints with (student_views.certificate_template_id).

const COLUMNS = 'template_id, school, name, design, is_default, created_at, updated_at';

module.exports = {
  // The default first, then by name; with how many views print with each.
  listTemplates: `
    SELECT t.template_id, t.school, t.name, t.design, t.is_default, t.created_at, t.updated_at,
           (SELECT COUNT(*)::int FROM student_views v WHERE v.certificate_template_id = t.template_id) AS view_count
    FROM certificate_templates t
    WHERE t.school = $1
    ORDER BY t.is_default DESC, lower(t.name)
  `,

  selectTemplate: `
    SELECT ${COLUMNS}
    FROM certificate_templates
    WHERE template_id = $1 AND school = $2
  `,

  selectDefaultTemplate: `
    SELECT ${COLUMNS}
    FROM certificate_templates
    WHERE school = $1 AND is_default
  `,

  countTemplates: `SELECT COUNT(*)::int AS n FROM certificate_templates WHERE school = $1`,

  // $1 school, $2 name, $3 design, $4 is_default, $5 user
  insertTemplate: `
    INSERT INTO certificate_templates (school, name, design, is_default, created_by, updated_by)
    VALUES ($1, $2, $3::jsonb, $4, $5, $5)
    RETURNING ${COLUMNS}
  `,

  // NULL name or design = unchanged. $1 id, $2 school, $3 name, $4 design, $5 user
  updateTemplate: `
    UPDATE certificate_templates
       SET name = COALESCE($3, name),
           design = COALESCE($4::jsonb, design),
           updated_by = $5,
           updated_at = NOW()
     WHERE template_id = $1 AND school = $2
    RETURNING ${COLUMNS}
  `,

  // Run before setDefault, in the same transaction (one default per school).
  clearDefault: `
    UPDATE certificate_templates SET is_default = FALSE
     WHERE school = $1 AND is_default
  `,

  setDefault: `
    UPDATE certificate_templates SET is_default = TRUE, updated_at = NOW()
     WHERE template_id = $1 AND school = $2
    RETURNING ${COLUMNS}
  `,

  unsetDefault: `
    UPDATE certificate_templates SET is_default = FALSE, updated_at = NOW()
     WHERE template_id = $1 AND school = $2
    RETURNING ${COLUMNS}
  `,

  deleteTemplate: `
    DELETE FROM certificate_templates
     WHERE template_id = $1 AND school = $2
    RETURNING template_id
  `,

  // The template a view prints with ($2 NULL = back to the school's default).
  setViewTemplate: `
    UPDATE student_views SET certificate_template_id = $2
     WHERE view_id = $1
    RETURNING view_id, certificate_template_id
  `,
};
