// services/spreadsheets/child.js
//
// The other side of isolated.js: reads one uploaded file and exits. It has no
// environment, so no key or database address is in reach of a crafted file.

const JOBS = {
  // Bring in your lists: every sheet as rows of text.
  list: (file) => require('../listImport/readFiles').readFile(file),
  // Student accounts, Import emails: one sheet as rows of text.
  emails: ({ buffer, fileName, sheetName }) => require('../classroom/emailImport').readSpreadsheet(buffer, fileName, sheetName),
};

process.once('message', async ({ job, file }) => {
  let answer;
  try {
    answer = { ok: true, result: await JOBS[job]({ ...file, buffer: Buffer.from(file.buffer) }) };
  } catch (err) {
    // Only a refusal meant for the person has a status; anything else is "we couldn't read it".
    answer = { ok: false, refusal: err?.status ? { status: err.status, ...(err.code ? { code: err.code } : {}), message: err.message } : null };
  }
  process.send(answer, () => process.exit(0));
});
