// Builders for the rule, combined-lesson and split-lesson tests.
// School: Monday to Friday 08:00-15:00, snap 5, 40-minute lessons, three
// teachers, three class groups, two rooms. Courses are added per test.

const at = (hour, minute = 0) => hour * 60 + minute;

function school(overrides = {}) {
  return {
    config: { snapMinutes: 5, defaultCourseDurationMinutes: 40 },
    days: [1, 2, 3, 4, 5].map((day) => ({ day, fillableRanges: [{ startMin: at(8), endMin: at(15) }] })),
    fixedBlocks: [],
    teachers: [
      { teacherId: 't-1', name: 'Test Teacher One', allowedDays: [1, 2, 3, 4, 5], excludedWindows: [] },
      { teacherId: 't-2', name: 'Test Teacher Two', allowedDays: [1, 2, 3, 4, 5], excludedWindows: [] },
      { teacherId: 't-3', name: 'Test Teacher Three', allowedDays: [1, 2, 3, 4, 5], excludedWindows: [] },
    ],
    rooms: [
      { roomId: 'r-1', name: 'Gym' },
      { roomId: 'r-2', name: 'Lab' },
    ],
    classGroups: [
      { classGroupId: 'g-a', name: 'Grade A' },
      { classGroupId: 'g-b', name: 'Grade B' },
      { classGroupId: 'g-c', name: 'Grade C' },
    ],
    courses: [],
    pins: [],
    ...overrides,
  };
}

function lesson(courseId, overrides = {}) {
  return {
    courseId,
    classGroupId: 'g-a',
    name: courseId,
    sessionsPerWeek: 1,
    durationMinutes: 40,
    teacherId: 't-1',
    teacherCandidateIds: null,
    roomId: null,
    maxPerDay: 5,
    ...overrides,
  };
}

// A placed session of `course`, shaped like the solver's output.
function placed(course, sessionIndex, day, startMin, overrides = {}) {
  return {
    courseId: course.courseId,
    sessionIndex,
    classGroupId: course.classGroupId,
    courseName: course.name,
    day,
    startMin,
    endMin: startMin + (course.durationMinutes ?? 40),
    teacherId: course.teacherId,
    roomId: course.roomId ?? null,
    pinned: false,
    ...overrides,
  };
}

function rule(kind, overrides = {}) {
  return {
    ruleId: 'rule-1',
    kind,
    strength: 'must',
    weight: 10,
    target: {},
    params: {},
    ...overrides,
  };
}

function codes(violations) {
  return violations.map((v) => v.code);
}

module.exports = { at, school, lesson, placed, rule, codes };
