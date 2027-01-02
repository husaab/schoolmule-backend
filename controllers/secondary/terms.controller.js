// controllers/secondary/terms.controller.js
// Mounted at /api/high-school/terms (services/secondary/terms.js).
const terms = require('../../services/secondary/terms');
const audit = require('../../services/audit/auditLog');
const { invalidateCache } = require('../../services/analyticsEngine');
const { answer } = require('./answer');

const yearOf = (req) => req.schoolYear?.schoolYearId ?? null;

const leftBehind = answer('look at the terms', async (req) => ({ terms: await terms.leftBehind(req.user.school, yearOf(req)) }));

const moveOver = answer('move the classes', async (req) => {
  const moved = await terms.moveOver(req.user.school, yearOf(req), req.body ?? {});
  invalidateCache(req.user.school); // the averages of both terms have changed
  await audit.record({
    ...audit.actorOf(req), action: 'high_school.move_terms', entityType: 'term', entityId: req.body.toTermId,
    summary: `Moved ${moved.classes} high school ${moved.classes === 1 ? 'class' : 'classes'} and ${moved.periods} reporting ${moved.periods === 1 ? 'period' : 'periods'} from ${moved.from} to ${moved.to}`,
  });
  return moved;
});

module.exports = { leftBehind, moveOver };
