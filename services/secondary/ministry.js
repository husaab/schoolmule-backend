// services/secondary/ministry.js
//
// What the Ministry of Education says about courses: the codes, and how a
// final mark is made up. Rules are data here, because they move: the marking
// rules below started in September 2026 and replaced 70/30.
//
// Sources, read 2027-01-02:
//   codes    data.ontario.ca "Ministry defined courses" (services/secondary/data)
//   marking  ontario.ca/page/growing-success-..., "September 2026 - Mandatory
//            assessment and evaluation requirements for students in Grades 9 to 12"

const { courses } = require('./data/ministryCourses.json');

const SUBJECT_AREAS = Object.freeze({
  arts: 'The Arts',
  business: 'Business Studies',
  world_studies: 'Canadian and World Studies',
  languages: 'Classical Studies and International Languages',
  computer_studies: 'Computer Studies',
  cooperative: 'Cooperative Education',
  english: 'English',
  esl: 'English as a Second Language and Literacy Development',
  fnmi: 'First Nations, Métis and Inuit Studies',
  french: 'French as a Second Language',
  guidance: 'Guidance and Career Education',
  health_pe: 'Health and Physical Education',
  interdisciplinary: 'Interdisciplinary Studies',
  math: 'Mathematics',
  native_languages: 'Native Languages',
  asl: 'Sign Language as a Second Language',
  science: 'Science',
  social_sciences: 'Social Sciences and Humanities',
  tech: 'Technological Education',
  other: 'School course',
});

/** The last letter of a code. */
const COURSE_TYPES = Object.freeze({
  W: 'De-streamed', D: 'Academic', P: 'Applied', L: 'Locally developed', O: 'Open',
  U: 'University preparation', M: 'University/College preparation', C: 'College preparation', E: 'Workplace preparation',
  H: 'Academic (transfer)', K: 'University preparation (transfer)', S: 'Workplace preparation (transfer)', T: 'Dual credit',
});

const BY_LETTER = {
  A: 'arts', B: 'business', C: 'world_studies', D: 'cooperative', E: 'english', F: 'french', G: 'guidance', H: 'social_sciences',
  I: 'interdisciplinary', L: 'languages', M: 'math', N: 'fnmi', O: 'english', P: 'health_pe', S: 'science', T: 'tech',
};
const BY_TWO = { CC: 'french', ES: 'esl', EL: 'esl', IC: 'computer_studies', LN: 'native_languages', LS: 'asl', LA: 'asl' };

// Three letters, the grade (1 to 4) or a level (A to P), and the type.
const CODE_RE = /^[A-Z]{3}[1-4A-P][A-Z]$/;
const GRADE_OF = { 1: '9', 2: '10', 3: '11', 4: '12' };
const HALF_CREDIT = new Set(['CHV2O', 'GLC2O']);

const titles = new Map(courses);
const cleanCode = (value) => String(value ?? '').trim().toUpperCase();
const looksLikeMinistryCode = (code) => CODE_RE.test(cleanCode(code));
const areaOf = (code) => BY_TWO[code.slice(0, 2)] || BY_LETTER[code[0]] || 'other';

/**
 * How a course's mark is made up, in percent.
 * @param {{ code?: string, grade: string, courseType?: string|null, subjectArea: string }} course
 * @returns {{ classwork, exam, task, literacy, attendance }} adding up to 100
 */
function recipeFor({ code = '', grade, courseType = null, subjectArea }) {
  const senior = grade === '11' || grade === '12';
  const final = senior ? 25 : 20;
  const mark = (exam, literacy = 0) => ({ classwork: 65, exam, task: final - exam - literacy, literacy, attendance: senior ? 10 : 15 });

  if (code === 'GLC2O') return mark(0, 5);
  const noExam = (senior ? ['E', 'O'] : ['L']).includes(courseType) || ['guidance', 'cooperative', 'interdisciplinary', 'asl'].includes(subjectArea);
  if (noExam) return mark(0);
  if (['english', 'esl', 'math', 'science', 'other'].includes(subjectArea) || code === 'NBE3U' || code === 'NBE3C') return mark(final);
  if (subjectArea === 'world_studies') return mark(senior ? 15 : 20);
  if (subjectArea === 'business' || subjectArea === 'social_sciences') return mark(senior ? 15 : 10);
  return mark(10);
}

/** Everything a Ministry code says by itself; null when it isn't shaped like one. `known` is false for a code not in the Ministry's list (a locally developed course). */
function describe(rawCode) {
  const code = cleanCode(rawCode);
  if (!looksLikeMinistryCode(code)) return null;
  const grade = GRADE_OF[code[3]] || null; // a level course (ESLAO) is taken in whatever grade the student is in
  const courseType = code[4];
  const subjectArea = areaOf(code);
  const half = HALF_CREDIT.has(code);
  return {
    code, title: titles.get(code) ?? null, known: titles.has(code), grade, courseType, subjectArea,
    creditValue: half ? 0.5 : 1, hours: half ? 55 : 110, recipe: recipeFor({ code, grade: grade || '9', courseType, subjectArea }),
  };
}

/** The Ministry's courses whose code begins with `q` or whose title has every word of it. */
// What most schools offer, ahead of the rest of the list when several match.
const COMMON = /^(ENG|MTH|MPM|MFM|MCR|MCF|MBF|MHF|MCV|MDM|MAP|SNC|SBI|SCH|SPH|CGC|CHC|CHV|GLC|GLS|FSF|PPL|PAF|PSK|ICS|ICD|AVI|ADA|AMU|BEM|BAF|BBI|HSP|HSB|HFN|TAS|TIJ)/;

function searchCourses(q, { grade = null, limit = 30 } = {}) {
  const words = String(q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const first = words[0]?.toUpperCase() ?? '';
  const hits = [];
  for (const [code, title] of courses) {
    const gradeOf = GRADE_OF[code[3]] || null;
    if (grade && gradeOf && gradeOf !== grade) continue;
    const byCode = words.length === 1 && code.startsWith(first);
    const low = title.toLowerCase();
    if (!words.length || byCode || words.every((w) => low.includes(w))) hits.push({ code, byCode, starts: words.length > 0 && low.startsWith(words[0]) });
  }
  const common = (h) => Number(COMMON.test(h.code));
  hits.sort((a, b) => Number(b.byCode) - Number(a.byCode) || Number(b.starts) - Number(a.starts) || common(b) - common(a) || a.code.localeCompare(b.code));
  return hits.slice(0, limit).map((h) => describe(h.code));
}

module.exports = { SUBJECT_AREAS, COURSE_TYPES, cleanCode, looksLikeMinistryCode, describe, recipeFor, searchCourses };
