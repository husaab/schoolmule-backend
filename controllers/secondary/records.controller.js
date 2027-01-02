// controllers/secondary/records.controller.js: /api/high-school/students/:studentId/record
const audit = require('../../services/audit/auditLog');
const records = require('../../services/secondary/record');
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

module.exports = {
  get: answer('load the high school record', (req) => records.getRecord(req.user.school, req.params.studentId)),
  update: changing('save the record', 'record_change', (s, id, req) => records.updateRecord(s, id, body(req)), () => 'Changed the details of a high school record'),
  leaving: changing('save that', 'record_leaving', (s, id, req) => records.decideLeaving(s, id, req.params.attemptId, body(req), by(req)), (a, req) => `${nameOf(a)}: ${req.body.as === 'withdrawn' ? 'recorded as a withdrawal' : 'left off the record'}`),
  countsAs: changing('save that', 'record_requirement', (s, id, req) => records.setCountsAs(s, id, req.params.attemptId, body(req), by(req)), (a) => `${nameOf(a)}: changed the requirement it counts toward`),
  addPrior: changing('add the credit', 'record_prior_add', (s, id, req) => records.addPrior(s, id, body(req), by(req)), (a) => `Added ${nameOf(a)} from before`, 201),
  updatePrior: changing('save the credit', 'record_prior_change', (s, id, req) => records.updatePrior(s, id, req.params.attemptId, body(req)), (a) => `Changed ${nameOf(a)} from before`),
  deletePrior: changing('delete the credit', 'record_prior_delete', (s, id, req) => records.deletePrior(s, id, req.params.attemptId), (a) => `Deleted ${nameOf(a)} from before`),
  addHours: changing('add the hours', 'record_hours', (s, id, req) => records.addHours(s, id, body(req), by(req)), () => 'Added community involvement hours', 201),
  updateHours: changing('save the hours', 'record_hours', (s, id, req) => records.updateHours(s, id, req.params.entryId, body(req)), () => 'Changed community involvement hours'),
  deleteHours: changing('delete the hours', 'record_hours', (s, id, req) => records.deleteHours(s, id, req.params.entryId), () => 'Deleted community involvement hours'),
  requirement: changing('save that', 'record_requirement', (s, id, req) => records.setRequirement(s, id, req.params.requirement, body(req), by(req)), (_, req) => `Changed a diploma requirement: ${req.params.requirement.replace('_', ' ')}`),
  corrections: answer('load the corrections', async (req) => ({ corrections: await records.corrections(req.user.school, req.params.attemptId) })),
};
