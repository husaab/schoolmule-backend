// Files and signatures on form responses (form_files_signatures_migration.sql).

/** A response's files and signatures for a SELECT list; `id` is its submission_id column. */
const SUBMISSION_ATTACHMENTS = (id) => `
      (SELECT jsonb_agg(jsonb_build_object(
          'fileId', ff.file_id, 'fieldId', ff.field_id, 'fieldLabel', ff.field_label,
          'fileName', ff.file_name, 'mimeType', ff.content_type, 'sizeBytes', ff.size_bytes)
          ORDER BY ff.sort_order, ff.created_at, ff.file_id)
         FROM registration_form_files ff WHERE ff.submission_id = ${id}) AS files,
      (SELECT jsonb_agg(jsonb_build_object(
          'signatureId', sg.signature_id, 'fieldId', sg.field_id, 'fieldLabel', sg.field_label,
          'signerName', sg.signer_name, 'method', sg.method, 'signedAt', sg.signed_at,
          'signedAnswers', sg.signed_answers) ORDER BY sg.signed_at, sg.signature_id)
         FROM registration_form_signatures sg WHERE sg.submission_id = ${id}) AS signatures`;

module.exports = {
  SUBMISSION_ATTACHMENTS,

  insertFile: `
    INSERT INTO registration_form_files
      (file_id, school, form_id, field_id, field_label, file_name, content_type, size_bytes, storage_path, secret_hash, ip_address)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
  `,

  /** What one network has uploaded in the last day without sending the form. */
  sumUnsent: `
    SELECT COALESCE(SUM(size_bytes), 0)::bigint AS bytes
    FROM registration_form_files
    WHERE submission_id IS NULL AND ip_address = $1 AND created_at > NOW() - INTERVAL '24 hours'
  `,

  /** One unsent file, only for the browser that holds its secret. */
  selectUnsent: `
    SELECT * FROM registration_form_files
    WHERE file_id = $1 AND form_id = $2 AND secret_hash = $3 AND submission_id IS NULL
  `,

  markUploaded: `
    UPDATE registration_form_files SET status = 'uploaded', size_bytes = $2, uploaded_at = NOW()
    WHERE file_id = $1 AND submission_id IS NULL AND status = 'pending'
  `,

  deleteUnsent: `
    DELETE FROM registration_form_files
    WHERE file_id = $1 AND form_id = $2 AND secret_hash = $3 AND submission_id IS NULL
    RETURNING storage_path
  `,

  /** The files a submission names, by id and secret: [fileId], [fieldId], [secretHash]. */
  selectNamed: `
    SELECT f.file_id, f.field_id, f.file_name, f.status, f.submission_id
    FROM registration_form_files f
    JOIN unnest($1::uuid[], $2::uuid[], $3::text[]) AS want(file_id, field_id, secret_hash)
      ON want.file_id = f.file_id AND want.field_id = f.field_id AND want.secret_hash = f.secret_hash
    WHERE f.form_id = $4
    FOR UPDATE OF f
  `,

  claim: `
    UPDATE registration_form_files f
    SET submission_id = $1, sort_order = want.ord
    FROM unnest($2::uuid[]) WITH ORDINALITY AS want(file_id, ord)
    WHERE f.file_id = want.file_id AND f.submission_id IS NULL AND f.status = 'uploaded'
  `,

  insertSignature: `
    INSERT INTO registration_form_signatures
      (school, submission_id, field_id, field_label, signer_name, method, drawing, wording, wording_hash, signed_answers, ip_address)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
  `,

  selectSubmissionFile: `
    SELECT file_id, file_name, content_type, size_bytes, storage_path
    FROM registration_form_files
    WHERE submission_id = $1 AND file_id = $2 AND school = $3
  `,

  selectSubmissionFiles: `
    SELECT file_id, file_name, field_label, storage_path
    FROM registration_form_files
    WHERE submission_id = $1 AND school = $2
    ORDER BY sort_order, created_at, file_id
  `,

  /** The drawing and the wording, for one open response. */
  selectSignatureRecords: `
    SELECT signature_id, drawing, wording
    FROM registration_form_signatures
    WHERE submission_id = $1 AND school = $2
  `,

  selectPayToken: 'SELECT public_token FROM charges WHERE submission_id = $1',

  // ─── Cleanup ───
  deleteAbandoned: `
    DELETE FROM registration_form_files
    WHERE submission_id IS NULL AND created_at < NOW() - INTERVAL '48 hours'
  `,

  selectDueDeletions: `
    SELECT storage_path FROM registration_file_deletions
    WHERE not_before <= NOW()
    ORDER BY not_before LIMIT $1
  `,

  finishDeletions: `
    DELETE FROM registration_file_deletions WHERE storage_path = ANY($1::text[]) AND final_after <= NOW()
  `,

  /** Removed, but its upload link still works for a while: remove it once more after that. */
  repeatDeletions: `
    UPDATE registration_file_deletions SET not_before = final_after
    WHERE storage_path = ANY($1::text[]) AND final_after > NOW()
  `,

  retryDeletions: `
    UPDATE registration_file_deletions
    SET attempts = attempts + 1, not_before = NOW() + LEAST(INTERVAL '6 hours', INTERVAL '5 minutes' * (attempts + 1))
    WHERE storage_path = ANY($1::text[])
  `,
};
