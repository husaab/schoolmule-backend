// services/spreadsheets/child.js
//
// The other side of isolated.js: reads one uploaded file and exits. It has no
// environment, so no key or database address is in reach of a crafted file. It
// does all the heavy work, so that the server only receives what came of it.

const JOBS = {
  // Bring in your lists: every sheet as rows of text, with what is known about its columns.
  list: (file) => require('../listImport/readFiles').readAndDescribe(file),
  // Student accounts, Import emails: one sheet as rows of text.
  emails: async ({ buffer, fileName, sheetName }) => [await require('../classroom/emailImport').readSpreadsheet(buffer, fileName, sheetName)],
};

const send = (message) => new Promise((resolve) => { process.send(message, () => resolve()); });

process.once('message', async ({ job, file }) => {
  let end;
  try {
    // One message a sheet: each is taken in by the server on its own, with other requests in between.
    for (const part of await JOBS[job]({ ...file, buffer: Buffer.from(file.buffer) })) await send({ part });
    end = { done: true };
  } catch (err) {
    // Only a refusal meant for the person has a status; anything else is "we couldn't read it".
    end = { done: true, failed: true, refusal: err?.status ? { status: err.status, ...(err.code ? { code: err.code } : {}), message: err.message } : null };
  }
  await send(end);
  process.exit(0);
});
