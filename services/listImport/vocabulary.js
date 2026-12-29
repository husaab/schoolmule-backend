// services/listImport/vocabulary.js
//
// The only words of a school's file that may ever be sent to the AI model, and
// where. Everything else goes as a shape (profile.js).
//
//   categoryOf   A column's cells may be shown only when its heading says it is
//                about a category: a grade or class, a gender, a subject, a
//                role, a term, a day, or a yes or no. The heading is read by a
//                closed grammar: one word it doesn't know, and the column shows
//                nothing. So a column about a person, a date, health or an
//                address is never in question, whatever stands in it.
//   VALUES       What may be shown then: the words of that category alone. A
//                "Class" column shows grades and nothing else.
//   ALSO_NAMES   Words of those lists that people are called too. They prove
//                nothing about a column, and joined to anything they are out.
//   headings     Which words of a heading or tab may be shown (maskLabel).
//
// Adding a word: it is one a school puts on a list. If somebody could be called
// it, it goes on ALSO_NAMES as well. __tests__/fixtures/listImport/names.js
// holds a thousand names against every list here.

const words = (text) => new Set(text.split(/\s+/).filter(Boolean));
const phrases = (list) => new Set(list.split(',').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean));

/** Lower case, no accents, no odd spaces or dashes. */
const fold = (text) => String(text ?? '').normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase().replace(/\p{Pd}/gu, '-').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();

// ── Words that are names as well ───

const ALSO_NAMES = phrases(`art, arts, music, dance, drama, play, band, choir, french, english, german, latin, italian, history, health, business, reading, spelling, writing, ela, ell, pe, deen, akhlaq, adab, sirah, seerah, sira, hadith, fiqh, tafsir,
  hindi, farsi, somali, koran, bible, torah, sante, steam, stem, sports,
  imam, nurse, ta, ea, ece, rece, dece, sert, it, clerk, chaplain, principal, tutor, dean, coach, chair, monitor, driver, owner, support, director, custodian, porter, cook, intern, founder, staff, office, reception, security, resource, admin, vp, sub,
  mon, monday, tue, tuesday, wed, wednesday, thu, friday, sun, sunday, sat, samedi, dimanche, vendredi, lundi, fall, spring, summer, winter, autumn, first, second,
  man, boy, male, homme, true, no, na, jardin, one, ten, seven, infant`);
/** One of ours that could be somebody's name, alone. */
const alsoAName = (raw) => ALSO_NAMES.has(fold(raw));

// ── Grades ───

const IN_FIGURES = '(?:0?[1-9]|1[0-2])(?:\\.0)?(?:st|nd|rd|th|re|ere|eme|e)?';
const NUMBER_WORDS = ['one|first', 'two|second', 'three|third', 'four|fourth', 'five|fifth', 'six|sixth', 'seven|seventh', 'eight|eighth', 'nine|ninth', 'ten|tenth', 'eleven|eleventh', 'twelve|twelfth'];
const JUNIOR = '(?:jk|jr\\.? ?k(?:g|indergarten)?|junior (?:k|kg|kindergarten)|kg ?1|k ?1|maternelle)';
const SENIOR = '(?:sk|sr\\.? ?k(?:g|indergarten)?|senior (?:k|kg|kindergarten)|kg ?2|k ?2|jardin(?: d.enfants)?)';
const OTHER_YEARS = '(?:kg|k|kindergarten|pre[ -]?k(?:g|indergarten)?|pre[ -]?school|nursery|toddlers?|infants?)';
const CALLED = '(?:grades?|gr|g|year|yr|level|class|niveau|annee)';
const LETTER = '(?:(?:section |sec\\.? )?[a-z]|boys|girls)';
// "4A" and "Gr4" are written together; "JK-A" and "Grade four" never are, or "Ka" and "Gone" would be grades.
// No letter after a number in words or after "jardin": "First K" is a person.
const ONE_GRADE = new RegExp(`^(?:(?:${CALLED}[ .:#-]*)?(${IN_FIGURES})(?: (?:grade|year|annee))?(?:[ -]{0,3}${LETTER}| ?\\([a-z]\\))?`
  + `|(?:${CALLED}[ .:#-]+)?((?!jardin)(?:${JUNIOR}|${SENIOR}|${OTHER_YEARS}))(?:[ -]{1,3}${LETTER}| ?\\([a-z]\\))?`
  + `|(?:${CALLED}[ .:#-]+)?(${SENIOR}|${NUMBER_WORDS.join('|')})(?: (?:grade|year|annee))?)$`);

/** Where one grade stands (JK -1, SK 0, Grade 4 is 4), null for a grade with no place ("K"), undefined for anything else. */
function placeOf(text) {
  const [hit, figures, kindergarten, word] = ONE_GRADE.exec(text) || [];
  const inWords = kindergarten || word;
  if (hit === undefined) return undefined;
  if (figures) return parseInt(figures, 10);
  if (new RegExp(`^${JUNIOR}$`).test(inWords)) return -1;
  if (new RegExp(`^${SENIOR}$`).test(inWords)) return 0;
  const at = NUMBER_WORDS.findIndex((pair) => pair.split('|').includes(inWords));
  return at < 0 ? null : at + 1;
}

/** "4", "Gr. 4", "Grade Four", "4A", "3e année", and a split class of two grades that follow each other ("3/4", "JK/SK"): not "3/5", which may be a birthday. */
function isGradeForm(raw) {
  const text = fold(raw);
  if (!text || text.length > 40) return false;
  if (placeOf(text) !== undefined) return true;
  const both = text.split(/ ?[/&+] ?/);
  if (both.length !== 2) return false;
  const [a, b] = both.map(placeOf);
  return Number.isInteger(a) && Number.isInteger(b) && b - a === 1;
}

// ── The other categories ───

const GENDERS = phrases('m, f, b, g, male, female, boy, girl, boys, girls, man, woman, garcon, fille, homme, femme, masculin, feminin, x');
const ANSWERS = phrases('y, n, yes, no, true, false, oui, non');
const SALUTATIONS = phrases('mr, mrs, ms, miss, mx, dr, mme, mlle, mr., mrs., ms., mx., dr., m.');
const DAYS = phrases('monday, tuesday, wednesday, thursday, friday, saturday, sunday, mon, tue, tues, wed, thu, thur, thurs, fri, sat, sun, lundi, mardi, mercredi, jeudi, vendredi, samedi, dimanche');
const TERM = /^(?:(?:term|semester|semestre|trimester|quarter|etape|t|s|q) ?[1-4]|(?:first|second|third|fourth|1st|2nd|3rd|4th) (?:term|semester|quarter)|full year|all year|fall|winter|spring|summer|autumn)$/;

const SUBJECTS = phrases(`math, maths, mathematics, numeracy, algebra, geometry, calculus, functions, statistics, science, sciences, general science, biology, chemistry, physics, environmental science,
  science and technology, technology, tech, ict, stem, steam, robotics, computers, computer, computer science, computer studies, coding, programming, typing, english, language, languages, language arts, english language arts, ela, esl, ell,
  literacy, reading, writing, spelling, grammar, phonics, comprehension, oral language, media literacy, literature, library, drama, dance, music, vocal music, instrumental music, band, choir, art, arts, visual art, visual arts, the arts,
  art and design, drawing, photography, gym, phys ed, phys. ed., physed, pe, p.e., physical education, health, health and physical education, hpe, swimming, sports, fitness, social studies, history, geography, history and geography, civics, careers, economics, business,
  business studies, accounting, entrepreneurship, family studies, food and nutrition, world issues, politics, philosophy, psychology, sociology, french, core french, french immersion, francais, spanish, arabic, arabic language, quran, qur'an, quraan, koran,
  quran memorization, quran recitation, hifz, hifdh, tajweed, tajwid, tafsir, tafseer, seerah, sirah, fiqh, aqeedah, aqidah, hadith, akhlaq, adab, islamic studies, islamic education, islamic history, islamiat, deen, religion, religious studies, religious education,
  bible, bible studies, hebrew, judaic studies, torah, catechism, latin, german, italian, mandarin, chinese, japanese, punjabi, urdu, hindi, somali, turkish, farsi, homeroom, advisory, assembly, recess, lunch, study hall, study skills, learning skills, learning strategies,
  life skills, leadership, guidance, circle time, play, outdoor education, field trip, kindergarten, mathematiques, histoire, geographie, musique, education physique, etudes sociales, anglais, arabe, sante, danse, art dramatique, arts visuels, informatique`);

const JOBS = phrases(`teacher, teachers, homeroom teacher, classroom teacher, subject teacher, head teacher, lead teacher, assistant teacher, co-teacher, teaching assistant, teacher assistant, teacher's assistant, teacher aide, supply teacher, substitute teacher, substitute,
  occasional teacher, special education teacher, resource teacher, special education resource teacher, sert, learning support teacher, planning teacher, prep teacher, specialist teacher, kindergarten teacher, early childhood educator, ece, rece, dece,
  educational assistant, education assistant, ea, ta, educator, instructor, tutor, lecturer, coordinator, curriculum coordinator, program coordinator, principal, vice principal, vice-principal, assistant principal, associate principal, co-principal, acting principal, vp,
  director, assistant director, deputy director, executive director, managing director, director of education, academic director, head of school, headmaster, headmistress, superintendent, supervisor, administrator, admin, administration, school administrator,
  system administrator, office, office administrator, office admin, office manager, office assistant, office secretary, school secretary, secretary, front desk, front office, school office, main office, receptionist, reception, registrar, admissions, admissions officer, office clerk, clerk,
  bookkeeper, accountant, finance, finance manager, treasurer, human resources, hr manager, it, it support, it manager, librarian, library technician, guidance counsellor, guidance counselor, counsellor, counselor, school counsellor, social worker, psychologist, nurse, school nurse,
  speech language pathologist, occupational therapist, behaviour therapist, custodian, caretaker, janitor, maintenance, security, security guard, bus driver, driver, lunch supervisor, yard supervisor, monitor, volunteer, intern, coach, gym teacher, coop student,
  staff, support staff, office staff, teaching staff, faculty, resource, support, imam, chaplain, dean, dean of students, department head, owner, founder, board member, chair, trustee,
  enseignant, enseignante, professeur, professeure, directeur, directrice, directeur adjoint, directrice adjointe, secretaire, educateur, educatrice, educatrice de la petite enfance, aide-enseignant, aide-enseignante, concierge, bibliothecaire`);
const TEACHES = /^(.{1,40}) (?:teacher|instructor|specialist|coordinator|department head|teaching assistant)$/;
const QUALIFIERS = phrases('primary, junior, intermediate, senior, elementary, middle school, high school, preschool, early years, elementary school, full time, part time, long term occasional, lto, rotary, core, special education, planning');

const PARTS = /\s*(?:[,/&+]|\band\b|\bet\b)\s*/;
/** "Math & Science", "Vice Principal / Teacher": every part is on the list, and none of them is a name as well ("Nurse, Dean"). */
const everyPart = (text, known) => { const parts = text.split(PARTS); return parts.length > 1 && parts.length <= 4 && parts.every((p) => known(p) && !ALSO_NAMES.has(p)); };

/** A subject, alone or with its grade: "Math 4A", "Grade 4 Geography". With a grade beside it, never one that is a name as well ("Ela K"). */
function isSubject(raw) {
  const text = fold(raw);
  const known = (part) => SUBJECTS.has(part) || SUBJECTS.has(part.replace(/ ?& ?/g, ' and '));
  if (known(text) || everyPart(text, known)) return true;
  const pieces = text.split(/ (?:- )?/);
  for (let i = 1; i < pieces.length; i += 1) {
    const [left, right] = [pieces.slice(0, i).join(' '), pieces.slice(i).join(' ')];
    if (known(left) && !ALSO_NAMES.has(left) && isGradeForm(right)) return true;
    if (isGradeForm(left) && known(right) && !ALSO_NAMES.has(right)) return true;
  }
  return false;
}
function isJob(raw) {
  const text = fold(raw);
  const known = (part) => {
    if (JOBS.has(part)) return true;
    const of = TEACHES.exec(part)?.[1];
    return Boolean(of) && !ALSO_NAMES.has(of) && (QUALIFIERS.has(of) || isGradeForm(of) || isSubject(of));
  };
  return known(text) || everyPart(text, known) || SALUTATIONS.has(text);
}
const on = (list) => (raw) => list.has(fold(raw));

/** What a cell may be, under a heading of each category, to be shown as typed. */
const VALUES = Object.freeze({
  grade: isGradeForm, gender: on(GENDERS), subject: isSubject, role: isJob, term: (raw) => TERM.test(fold(raw)), day: on(DAYS), answer: on(ANSWERS),
});

// ── What a heading says its column is about ───

const ABOUT = {
  grade: words('grade grades gr level niveau annee year yr class classe section homeroom hr'),
  gender: words('gender sex sexe genre'),
  subject: words('subject subjects course courses matiere matieres cours'),
  role: words('role roles position positions title job poste'),
  term: words('term terms semester semesters semestre trimester quarter'),
  day: words('day days weekday weekdays jour jours'),
};
// May stand beside any of those and change nothing. No word for a person, a date, health or an address.
const BESIDE = words('student students child kid s of the and or current school code');
const GENDER_PAIR = /^(?:m f|f m|b g|g b|boy girl|girl boy|boys girls|girls boys|male female|female male)$/;
const YES_NO = /\b(?:y n|yes no|oui non)\b/;
const ASKED = words('y n yes no oui non paid pay fee fees tuition registered registration enrolled returning active new current student complete completed received signed bus lunch uniform photo consent form forms');

/**
 * @param {string} text  a heading as plain words (headings.js headingWords), its school year taken out
 * @param {boolean} asks it ends in a question mark
 * @returns {'grade'|'gender'|'subject'|'role'|'term'|'day'|'answer'|null}  null: nothing in the column may be shown
 */
function categoryOf(text, asks = false) {
  const all = text.split(' ').filter(Boolean);
  if (!all.length) return null;
  if (GENDER_PAIR.test(text)) return 'gender';
  if (/^(?:course|subject) (?:name|title)$/.test(text)) return 'subject';
  if ((asks || YES_NO.test(text)) && all.every((w) => ASKED.has(w))) return 'answer';
  const about = new Set();
  for (const word of all) {
    const found = Object.keys(ABOUT).find((category) => ABOUT[category].has(word));
    if (found) about.add(found);
    else if (!BESIDE.has(word)) return null;
  }
  return about.size === 1 ? [...about][0] : null;
}

// ── Words of headings and tabs ───

// What a column or a tab can be called. No word for a condition, and none that says what is so or not so of a child.
const NOUNS = words(`name names surname nickname grade grades gr level levels year years yr class classes homeroom hr room rooms rm section sections group groups program programme type types category
  teacher teachers instructor instructors staff employee employees personnel faculty student students pupil pupils child children learner learners kid kids parent parents guardian guardians mother mothers father fathers mom dad mum caregiver caregivers relationship
  contact contacts email emails mail phone phones telephone tel cell mobile number numbers ext extension address addresses street city province postal code codes zip country birth birthdate birthday birthdates dob date dates age gender sex
  subject subjects course courses role roles position positions job title titles department departments duties notes note comments comment remarks medical medication medications meds allergy allergies health card oen ohip id ids username login language languages
  term terms semester day days period periods time times schedule timetable total totals average averages marks score scores result results attendance fee fees payment payments balance amount tuition author authors isbn copies quantity item items shelf books library location event events
  list lists sheet roster rosters directory report reports registration enrolment enrollment admission info information details data feuil feuille
  math maths mathematics science geography gym quran arabic islamic studies social literacy numeracy physical education technology computers
  nom prenom prenoms courriel adresse niveau niveaux annee annees classe matiere matieres cours enseignant enseignante titulaire sexe genre naissance mere pere tuteur eleve eleves ecole poste remarques allergie allergies telephone`);
// Beside one of those. Never a verb, a negation or a preposition but "of".
const QUALIFIERS_OF_HEADINGS = words('first last middle given family full legal preferred common home work main primary secondary second other additional new current start end school board office emergency personal own of the and s');
const HEADING_WORDS = new Set([...NOUNS, ...QUALIFIERS_OF_HEADINGS]);
// A tab or a doubtful heading with only these may be somebody.
const HEADING_ALSO_NAMES = words('parent marks street pere card books day health first last second given family');
// About a child's health: alone they are a column, beside a word we don't know they are a remark.
const HEALTH = words('medical medication medications meds allergy allergies allergie health');
// In a heading, these make it a statement about someone, and none of it is sent.
const SAYS_SOMETHING = words(`no not never none without with with/without only lives live living has have had is are was were be been does do did done can cannot may might must should will would need needs needed see call calls ask pick picks picked allowed
  authorized authorised unauthorized custody condition conditions diagnosed to from until till if when because due after before pas sans avec chez vit habite est ont ne jamais seulement si quand garde interdit`);
// Whose a "1" or "2" may be ("Parent 1"): every other digit in a heading is a 9.
const PERSON_WORDS = words('parent parents guardian guardians mother father mom dad mum caregiver contact emergency teacher tuteur mere pere');

module.exports = {
  fold, isGradeForm, VALUES, categoryOf, alsoAName, ALSO_NAMES, SALUTATIONS,
  HEADING_WORDS, HEADING_ALSO_NAMES, HEALTH, NOUNS, PERSON_WORDS, SAYS_SOMETHING,
};
