// "Start from a blank form": the template's days and hours, and nothing else.
// The web's blankSetup (schoolmule src/lib/timetable/blank.ts) line for line,
// so an empty read and the blank form are the same setup. Pure.

const { TEMPLATES } = require('./templates');
const { slugId } = require('./names');

function blankSetup(template) {
  const t = TEMPLATES[template] || TEMPLATES.school;
  const taken = new Set();
  const days = t.defaults.days.map(({ label, iso }) => {
    const id = slugId(label, taken, 'day');
    taken.add(id);
    return { id, label, iso, ranges: [{ startMin: t.defaults.startMin, endMin: t.defaults.endMin }], breaks: [] };
  });
  return {
    version: 1,
    template: t.id,
    defaultMinutes: t.defaults.minutes,
    days,
    groups: [],
    people: [],
    places: [],
    activities: [],
    rules: [],
  };
}

module.exports = { blankSetup };
