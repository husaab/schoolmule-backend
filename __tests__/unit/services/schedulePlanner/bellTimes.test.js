// A schedule's own bell times made the year's live ones: the hours change,
// each day keeps its name ("Day 1"), which bell times don't carry.

const q = require('../../../../queries/schedulePlanner.queries');
const { applyBellTimes } = require('../../../../services/schedulePlanner/bellTimes');

describe('applyBellTimes', () => {
  it("keeps each day's name while it puts in the schedule's hours", async () => {
    const calls = [];
    const client = {
      query: jest.fn(async (sql, params) => {
        calls.push({ sql, params });
        if (sql === q.deleteDayTemplatesBySchool) return { rows: [{ day_of_week: 1, label: 'Day 1' }, { day_of_week: 2, label: null }] };
        return { rows: [] };
      }),
    };
    await applyBellTimes(client, {
      school: 'MAPLEGROVE', schoolId: 'school-1', yearId: 'year-1',
      bellTimes: {
        fixedBlocks: [],
        dayTemplates: [
          { dayOfWeek: 1, fillableRanges: [{ startMin: 480, endMin: 840 }] },
          { dayOfWeek: 2, fillableRanges: [{ startMin: 480, endMin: 840 }] },
          { dayOfWeek: 3, fillableRanges: [{ startMin: 480, endMin: 840 }] },
        ],
      },
    });
    const inserted = calls.filter((c) => c.sql === q.insertDayTemplate).map((c) => [c.params[2], c.params[5]]);
    expect(inserted).toEqual([[1, 'Day 1'], [2, null], [3, null]]);
  });
});
