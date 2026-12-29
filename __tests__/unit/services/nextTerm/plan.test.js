const { buildPlan, matchClasses } = require('../../../../services/nextTerm/plan');
const { pickTerms } = require('../../../../services/nextTerm');

const cls = (class_id, over = {}) => ({
  class_id, grade: '1', subject: 'Arabic', teacher_id: 't-a', teacher_name: 'Ms A', copied_from_class_id: null,
  archived: false, in_from: true, lead_teaches: true, ...over,
});
const later = (class_id, over = {}) => cls(class_id, { in_from: false, ...over });
const roster = (class_id, ...ids) => ids.map((id) => ({ class_id, student_id: id, name: `Student ${id}` }));
const plan = (over) => buildPlan({ classes: [], rosters: [], coTeachers: [], assessmentCounts: [], marked: [], ...over });
const pairsOf = (from, to, rosters = []) => {
  const studentsOf = (id) => new Set(rosters.filter((r) => r.class_id === id).map((r) => r.student_id));
  return Object.fromEntries([...matchClasses(from, to, studentsOf)].map(([k, v]) => [k, v.class_id]));
};

describe('matchClasses', () => {
  it('pairs by grade and subject, whatever the capitals and spaces', () => {
    expect(pairsOf([cls('a', { subject: ' Quran  Teaching' })], [later('b', { subject: 'quran teaching' })])).toEqual({ a: 'b' });
    expect(pairsOf([cls('a')], [later('b', { grade: '2' })])).toEqual({});
  });

  it('tells two sections of a grade apart by the class each was copied from', () => {
    const from = [cls('5a'), cls('5b')];
    const to = [later('x', { copied_from_class_id: '5b' }), later('y', { copied_from_class_id: '5a' })];
    expect(pairsOf(from, to)).toEqual({ '5a': 'y', '5b': 'x' });
  });

  it('keeps the pair when the copy was renamed', () => {
    expect(pairsOf([cls('a')], [later('b', { subject: 'Arabic Language', copied_from_class_id: 'a' })])).toEqual({ a: 'b' });
  });

  it('a copy with another subject never takes the place of the real one', () => {
    // Math was used as a template for Science; both terms have a Science, only one has Math.
    const from = [cls('m', { subject: 'Math' }), cls('s', { subject: 'Science' })];
    expect(pairsOf(from, [later('x', { subject: 'Science', copied_from_class_id: 'm' })])).toEqual({ s: 'x' });
    const both = [later('x', { subject: 'Science', copied_from_class_id: 'm' }), later('y', { subject: 'Math' })];
    expect(pairsOf(from, both)).toEqual({ s: 'x', m: 'y' });
  });

  it('a live copy wins over an archived one', () => {
    const to = [later('old', { copied_from_class_id: 'a', archived: true }), later('new', { copied_from_class_id: 'a' })];
    expect(pairsOf([cls('a')], to)).toEqual({ a: 'new' });
  });

  it('without a link, two sections go by the students they share, then the teacher', () => {
    const from = [cls('5a'), cls('5b')];
    const to = [later('x'), later('y')];
    const rosters = [...roster('5a', 1, 2), ...roster('5b', 3, 4), ...roster('x', 3), ...roster('y', 1)];
    expect(pairsOf(from, to, rosters)).toEqual({ '5a': 'y', '5b': 'x' });
    expect(pairsOf([cls('m', { teacher_id: 't-z' }), cls('n', { teacher_id: 't-a' })], [later('x', { teacher_id: 't-a' })])).toEqual({ n: 'x' });
  });

  it('never gives one class to two', () => {
    expect(Object.keys(pairsOf([cls('a'), cls('b')], [later('x')]))).toHaveLength(1);
  });
});

describe('buildPlan', () => {
  it('lists missing classes, students, co-teachers, teacher differences and extra students', () => {
    const p = plan({
      classes: [
        cls('f1'), cls('f2', { subject: 'French', teacher_id: 't-new', teacher_name: 'Ms New' }), cls('f3', { subject: 'Math' }),
        later('n1'), later('n2', { subject: 'French', teacher_id: 't-old', teacher_name: 'Ms Old' }),
      ],
      rosters: [...roster('f1', 1, 2), ...roster('n1', 1, 9), ...roster('f2', 1), ...roster('n2', 1), ...roster('f3', 1, 2)],
      coTeachers: [{ class_id: 'f1', teacher_id: 't-h', name: 'Mr Helper' }],
      assessmentCounts: [{ class_id: 'f1', n: 4 }, { class_id: 'f3', n: 2 }],
      marked: [{ class_id: 'n1', student_id: 9 }],
    });
    expect(p.newClasses).toEqual([{ classId: 'f3', grade: '1', subject: 'Math', section: null, teacherName: 'Ms A', studentCount: 2, hasAssessments: true }]);
    expect(p.studentsToAdd).toEqual([{ classId: 'n1', fromClassId: 'f1', grade: '1', subject: 'Arabic', section: null, studentId: 2, studentName: 'Student 2' }]);
    expect(p.extraStudents).toEqual([expect.objectContaining({ classId: 'n1', studentId: 9, hasMarks: true })]);
    expect(p.coTeachersToAdd).toEqual([expect.objectContaining({ classId: 'n1', teacherId: 't-h', teacherName: 'Mr Helper' })]);
    expect(p.teacherChanges).toEqual([expect.objectContaining({
      classId: 'n2', from: { teacherId: 't-new', name: 'Ms New' }, current: { teacherId: 't-old', name: 'Ms Old' }, currentIsCoTeacher: false,
    })]);
    expect(p.emptyGradebooks.map((c) => c.classId)).toEqual(['n1']);
    expect(p).toMatchObject({ fromCount: 3, toCount: 2, grades: ['1'], onlyInNext: [] });
  });

  it('says nothing about two terms that match', () => {
    const p = plan({ classes: [cls('f'), later('n')], rosters: [...roster('f', 1), ...roster('n', 1)] });
    for (const key of ['newClasses', 'studentsToAdd', 'coTeachersToAdd', 'teacherChanges', 'extraStudents', 'onlyInNext', 'emptyGradebooks']) {
      expect(p[key]).toEqual([]);
    }
  });

  it('leaves archived classes alone in both terms', () => {
    const p = plan({
      classes: [cls('f1', { archived: true }), cls('f2', { subject: 'Art' }), later('n1'), later('n2', { subject: 'Art', archived: true })],
      rosters: [...roster('f1', 1), ...roster('f2', 1, 2)],
    });
    expect(p.newClasses).toEqual([]);
    expect(p.studentsToAdd).toEqual([]);
    expect(p.onlyInNext).toEqual([expect.objectContaining({ classId: 'n1', archivedBefore: true })]);
    expect(p).toMatchObject({ fromCount: 1, toCount: 1 });
  });

  it('lists a class only the next term has, and never offers a teacher who has left', () => {
    const p = plan({ classes: [cls('f', { teacher_id: 't-gone', lead_teaches: false }), later('n'), later('x', { subject: 'Drama' })] });
    expect(p.teacherChanges).toEqual([]);
    expect(p.onlyInNext).toEqual([expect.objectContaining({ classId: 'x', archivedBefore: false })]);
  });

  it('leaves a student who changed sections where they are', () => {
    const p = plan({
      classes: [cls('a'), cls('b', { teacher_id: 't-b', teacher_name: 'Mr B' }),
        later('a2', { copied_from_class_id: 'a' }), later('b2', { copied_from_class_id: 'b', teacher_id: 't-b', teacher_name: 'Mr B' })],
      rosters: [...roster('a', 1, 2, 3), ...roster('b', 4), ...roster('a2', 1), ...roster('b2', 4, 2)],
    });
    expect(p.movedStudents).toEqual([expect.objectContaining({ classId: 'b2', studentId: 2, section: 'Mr B' })]);
    expect(p.studentsToAdd).toEqual([expect.objectContaining({ classId: 'a2', studentId: 3, section: 'Ms A' })]);
    expect(p.extraStudents).toEqual([]);
  });

  it('tells sections with one teacher apart by their size', () => {
    const p = plan({ classes: [cls('a'), cls('b')], rosters: [...roster('a', 1, 2), ...roster('b', 3)] });
    expect(p.newClasses.map((c) => c.section)).toEqual(['Ms A, 2 students', 'Ms A, 1 student']);
  });

  it('does not list the current lead as a missing co-teacher', () => {
    const p = plan({
      classes: [cls('f', { teacher_id: 't-new' }), later('n', { teacher_id: 't-old' })],
      coTeachers: [{ class_id: 'f', teacher_id: 't-old', name: 'Ms Old' }],
    });
    expect(p.coTeachersToAdd).toEqual([]);
    expect(p.teacherChanges[0].currentIsCoTeacher).toBe(true);
  });
});

describe('pickTerms', () => {
  const terms = [{ term_id: '1' }, { term_id: '2' }, { term_id: '3' }];
  const active = (id) => terms.map((t) => ({ ...t, is_active: t.term_id === id }));
  it('compares the active term with the one after it', () => {
    expect(pickTerms(active('1'))).toMatchObject({ from: { term_id: '1' }, to: { term_id: '2' }, reason: null });
    expect(pickTerms(active('3'))).toMatchObject({ to: null, reason: 'no_next_term' });
    expect(pickTerms(terms)).toMatchObject({ reason: 'no_active_term' });
  });
  it('compares a chosen term with the one before it, active or not', () => {
    expect(pickTerms(active('2'), '2')).toMatchObject({ from: { term_id: '1' }, to: { term_id: '2' }, reason: null });
    expect(pickTerms(terms, '1').reason).toBe('first_term');
    expect(pickTerms(terms, 'x').reason).toBe('not_found');
  });
});
