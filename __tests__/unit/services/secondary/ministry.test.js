const { describe: read, recipeFor, searchCourses, looksLikeMinistryCode, SUBJECT_AREAS } = require('../../../../services/secondary/ministry');
const { normalizeRecipe } = require('../../../../services/secondary/recipe');
const { courses } = require('../../../../services/secondary/data/ministryCourses.json');

const final = (code) => { const r = read(code).recipe; return [r.classwork, r.exam, r.task, r.literacy, r.attendance]; };

describe('a Ministry course code', () => {
  it('says its grade, type, subject and credit', () => {
    expect(read('mth1w ')).toMatchObject({ code: 'MTH1W', title: 'Mathematics, Grade 9', known: true, grade: '9', courseType: 'W', subjectArea: 'math', creditValue: 1, hours: 110 });
    expect(read('CHV2O')).toMatchObject({ grade: '10', creditValue: 0.5, hours: 55, subjectArea: 'world_studies' });
    expect(read('ICS4U')).toMatchObject({ grade: '12', subjectArea: 'computer_studies' });
    expect(read('FSF1D')).toMatchObject({ subjectArea: 'french' });
  });
  it('leaves the grade of a level course to the school', () => {
    expect(read('ESLAO')).toMatchObject({ grade: null, subjectArea: 'esl' });
  });
  it("is known by its shape, also when it isn't in the list", () => {
    expect(read('MAT1L')).toMatchObject({ known: false, title: null, grade: '9', courseType: 'L' });
    expect(looksLikeMinistryCode('QURAN9')).toBe(false);
    expect(looksLikeMinistryCode('ISL-9')).toBe(false);
  });
});

// "September 2026 - Mandatory assessment and evaluation requirements for students in Grades 9 to 12"
describe('how a final mark is made up', () => {
  it.each([
    ['MTH1W', [65, 20, 0, 0, 15]], ['ENL1W', [65, 20, 0, 0, 15]], ['SNC2D', [65, 20, 0, 0, 15]], ['CGC1W', [65, 20, 0, 0, 15]], ['CHV2O', [65, 20, 0, 0, 15]],
    ['AVI1O', [65, 10, 10, 0, 15]], ['FSF1D', [65, 10, 10, 0, 15]], ['PPL1O', [65, 10, 10, 0, 15]], ['GLC2O', [65, 0, 15, 5, 15]],
    ['ENG4U', [65, 25, 0, 0, 10]], ['MHF4U', [65, 25, 0, 0, 10]], ['SBI3U', [65, 25, 0, 0, 10]], ['NBE3U', [65, 25, 0, 0, 10]],
    ['CLU3M', [65, 15, 10, 0, 10]], ['BAF3M', [65, 15, 10, 0, 10]], ['HSB4U', [65, 15, 10, 0, 10]],
    ['ICS4U', [65, 10, 15, 0, 10]], ['FSF3U', [65, 10, 15, 0, 10]], ['AVI3M', [65, 10, 15, 0, 10]],
    ['ENG4E', [65, 0, 25, 0, 10]], ['PPL4O', [65, 0, 25, 0, 10]], ['IDC4U', [65, 0, 25, 0, 10]], ['MAT1L', [65, 0, 20, 0, 15]],
  ])('%s', (code, parts) => expect(final(code)).toEqual(parts));

  it('always adds up to 100, for every course in the list', () => {
    for (const [code] of courses) expect(() => normalizeRecipe(read(code).recipe)).not.toThrow();
  });
  it("has a subject for every course in the list", () => {
    for (const [code] of courses) expect(SUBJECT_AREAS).toHaveProperty(read(code).subjectArea);
  });
  it("starts a school's own course on the plain split", () => {
    expect(recipeFor({ grade: '9', subjectArea: 'other' })).toEqual({ classwork: 65, exam: 20, task: 0, literacy: 0, attendance: 15 });
  });
});

describe('looking for a course', () => {
  it('finds it by the start of its code, then by words of its name', () => {
    expect(searchCourses('mth').every((c) => c.code.startsWith('MTH'))).toBe(true);
    expect(searchCourses('advanced functions')[0].code).toBe('MHF4U');
    expect(searchCourses('english', { grade: '10' })[0].code).toBe('ENG2D');
    expect(searchCourses('biology', { grade: '12' }).every((c) => c.grade === '12')).toBe(true);
  });
});

describe('a recipe someone typed', () => {
  it('must add up to 100 and have classwork', () => {
    expect(normalizeRecipe({ classwork: '70', exam: 30 })).toEqual({ classwork: 70, exam: 30, task: 0, literacy: 0, attendance: 0 });
    expect(() => normalizeRecipe({ classwork: 70, exam: 20 })).toThrow('The parts of the mark add up to 90%. They must add up to 100%.');
    expect(() => normalizeRecipe({ exam: 100 })).toThrow('Classwork must count for something.');
    expect(() => normalizeRecipe({ classwork: 120, exam: -20 })).toThrow('from 0 to 100');
    expect(() => normalizeRecipe(null)).toThrow('Say how the mark is made up.');
  });
});
