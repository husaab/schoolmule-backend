// controllers/secondary/records.controller.js: /api/high-school/students/:studentId/record
const audit = require('../../services/audit/auditLog');
const records = require('../../services/secondary/record');
const sameStudent = require('../../services/secondary/sameStudent');
const transcripts = require('../../services/secondary/transcripts');
const { answer } = require('./answer');

/** A change that answers the whole record. `say(about, req)` is its line in the activity log: never a name or a mark. */
const changing = (what, action, run, say, status = 200) => answer(what, async (req) => {
  const { about, record } = await run(req.user.school, req.params.studentId, req);
  await audit.record({ ...audit.actorOf(req), action: `high_school.${action}`, entityType: 'student', entityId: req.params.studentId, summary: say(about, req) });
  return record;
}, { status });
const nameOf = (a) => a.code ?? a.title;
const by = (req) => req.user.userId;
const body = (req) => req.body ?? {};
const logged = (req, action, summary, studentId = req.params.studentId) => audit.record({ ...audit.actorOf(req), action: `high_school.${action}`, entityType: 'student', entityId: studentId, summary });
/** A PDF as the answer. Each one is a line in the activity log: a transcript leaves the school with it. */
const pdf = (what, make, action, say) => answer(what, async (req, res) => {
  const { pdf: file, fileName, studentId } = await make(req.user.school, req);
  await logged(req, action, say, studentId);
  res.set({ 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'Content-Disposition': `inline; filename="transcript.pdf"; filename*=UTF-8''${encodeURIComponent(fileName)}` }).send(Buffer.from(file));
});
/** The office's word on a record that looks like this student's. */
const deciding = (run, action, say) => answer('save that', async (req) => {
  const { other } = await run(req.user.school, req.params.studentId, req.params.recordId);
  await logged(req, action, say(other));
  return transcripts.getTranscript(req.user.school, req.params.studentId);
});

module.exports = {
  get: answer('load the high school record', (req) => records.getRecord(req.user.school, req.params.studentId)),
  update: changing('save the record', 'record_change', (s, id, req) => records.updateRecord(s, id, body(req)), () => 'Changed the details of a high school record'),
  leaving: changing('save that', 'record_leaving', (s, id, req) => records.decideLeaving(s, id, req.params.attemptId, body(req), by(req)), (a, req) => `${nameOf(a)}: ${req.body.as === 'withdrawn' ? 'recorded as a withdrawal' : 'left off the record'}`),
  countsAs: changing('save that', 'record_requirement', (s, id, req) => records.setCountsAs(s, id, req.params.attemptId, body(req), by(req)), (a) => `${nameOf(a)}: changed the requirement it counts toward`),
  transcriptNotes: changing('save that', 'record_notes', (s, id, req) => records.setTranscriptNotes(s, id, req.params.attemptId, body(req), by(req)), (a) => `${nameOf(a)}: changed the notes on the transcript`),
  addPrior: changing('add the credit', 'record_prior_add', (s, id, req) => records.addPrior(s, id, body(req), by(req)), (a) => `Added ${nameOf(a)} from before`, 201),
  updatePrior: changing('save the credit', 'record_prior_change', (s, id, req) => records.updatePrior(s, id, req.params.attemptId, body(req)), (a) => `Changed ${nameOf(a)} from before`),
  deletePrior: changing('delete the credit', 'record_prior_delete', (s, id, req) => records.deletePrior(s, id, req.params.attemptId), (a) => `Deleted ${nameOf(a)} from before`),
  addHours: changing('add the hours', 'record_hours', (s, id, req) => records.addHours(s, id, body(req), by(req)), () => 'Added community involvement hours', 201),
  updateHours: changing('save the hours', 'record_hours', (s, id, req) => records.updateHours(s, id, req.params.entryId, body(req)), () => 'Changed community involvement hours'),
  deleteHours: changing('delete the hours', 'record_hours', (s, id, req) => records.deleteHours(s, id, req.params.entryId), () => 'Deleted community involvement hours'),
  requirement: changing('save that', 'record_requirement', (s, id, req) => records.setRequirement(s, id, req.params.requirement, body(req), by(req)), (_, req) => `Changed a diploma requirement: ${req.params.requirement.replace('_', ' ')}`),
  transcript: answer('load the transcript', (req) => transcripts.getTranscript(req.user.school, req.params.studentId)),
  issueTranscript: answer('issue the transcript', async (req) => {
    const issued = await transcripts.issue(req.user.school, req.params.studentId, body(req), by(req));
    await logged(req, 'transcript_issue', `Issued a transcript to ${issued.issuedTo}`);
    return issued;
  }, { status: 201 }),
  unofficialTranscript: pdf('print the transcript', (school, req) => transcripts.unofficialCopy(school, req.params.studentId), 'transcript_copy', 'Printed an unofficial transcript'),
  issuedTranscript: pdf('print the transcript', (school, req) => transcripts.issuedCopy(school, req.params.issueId), 'transcript_print', 'Printed an issued transcript'),
  joinRecord: deciding(sameStudent.join, 'record_join', (o) => `Joined another high school record with ${o.courses} course${o.courses === 1 ? '' : 's'}`),
  otherStudent: deciding(sameStudent.notSame, 'record_not_same', () => 'Said a similar high school record is another student’s'),
  corrections: answer('load the corrections', async (req) => ({ corrections: await records.corrections(req.user.school, req.params.attemptId) })),
};
