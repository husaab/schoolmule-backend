// services/listImport/vocabulary.js
//
// The only words of a school's file that may ever be sent to the AI model.
// This is an allow-list, and the whole of it: a cell goes as typed only when
// all of it is found here (inVocabulary), a heading or tab word only when it is
// one of HEADING_WORDS. Everything else goes as a shape (profile.js), whatever
// its heading says, because a list of what to hide is never complete: names are
// written in every alphabet and under every heading.
//
// Adding a word: it must be one a school puts on a list and nobody's name. Words
// that are both (Art, French, Dean) go in ALSO_NAMES, or stay out.

const set = (words) => new Set(words.split(' '));
const phrases = (list) => new Set(list.split(',').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean));

/** Lower case, no accents, no odd spaces. */
const fold = (text) => String(text ?? '').normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase().replace(/\p{Pd}/gu, '-').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();

// ── Grades ───

const IN_FIGURES = '(?:0?[1-9]|1[0-2])(?:\\.0)?(?:st|nd|rd|th|re|ere|eme|e)?';
const IN_WORDS = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth'
  + '|jk|sk|k|k ?[12]|kg ?[12]?|(?:junior|senior|jr\\.?|sr\\.?) ?(?:k|kg|kindergarten)|kindergarten(?: ?[12])?|pre[ -]?k(?:g|indergarten)?|pre[ -]?school|nursery|toddlers?|infants?|maternelle|jardin(?: d.enfants)?)';
const CALLED = '(?:grades?|gr|g|year|yr|level|class|niveau|annee)';
const LETTER = '(?:(?:section |sec\\.? )?[a-z]|boys|girls)';
// "4A" and "Gr4" are written together; "JK-A" and "Grade four" never are, or "Ka" and "Gone" would be grades.
const ONE_GRADE = `(?:(?:${CALLED}[ .:#-]*)?${IN_FIGURES}(?: (?:grade|year|annee))?(?:[ -]{0,3}${LETTER}| ?\\([a-z]\\))?`
  + `|(?:${CALLED}[ .:#-]+)?${IN_WORDS}(?: (?:grade|year|annee))?(?:[ -]{1,3}${LETTER}| ?\\([a-z]\\))?)`;
const GRADE = new RegExp(`^${ONE_GRADE}(?: ?[/&+] ?${ONE_GRADE})?$`);

/** "4", "Gr. 4", "Grade Four", "4A", "JK/SK", "3e année" and the like, and nothing beside it. */
const isGradeForm = (text) => { const f = fold(text); return f.length <= 40 && GRADE.test(f); };

// ── Other whole values ───

const ANSWERS = phrases('m, f, b, g, male, female, boy, girl, boys, girls, man, woman, garcon, fille, homme, femme, masculin, feminin, x, other, y, n, yes, no, true, false, oui, non, n/a, na, none, active, inactive, full time, full-time, part time, part-time, mr, mrs, ms, miss, mx, dr, mme, mlle, mr., mrs., ms., mx., dr.');
const DAYS = phrases('monday, tuesday, wednesday, thursday, friday, saturday, sunday, mon, tue, tues, wed, thu, thur, thurs, fri, sat, sun, lundi, mardi, mercredi, jeudi, vendredi, samedi, dimanche');
const TERM = /^(?:(?:term|semester|semestre|trimester|quarter|etape|t|s|q) ?[1-4]|(?:first|second|third|fourth|1st|2nd|3rd|4th) (?:term|semester|quarter)|full year|all year|fall|winter|spring|summer|autumn)$/;

const SUBJECTS = phrases(`math, maths, mathematics, numeracy, algebra, geometry, calculus, functions, statistics, science, sciences, general science, biology, chemistry, physics, environmental science,
  science and technology, technology, tech, ict, stem, steam, robotics, computers, computer, computer science, computer studies, coding, programming, typing, english, language, languages, language arts, ela, esl, ell,
  literacy, reading, writing, spelling, grammar, phonics, comprehension, oral language, media literacy, literature, library, drama, dance, music, vocal music, instrumental music, band, choir, art, arts, visual art, visual arts, the arts,
  art and design, drawing, photography, gym, phys ed, phys. ed., physed, pe, p.e., physical education, health, health and physical education, hpe, h&pe, swimming, sports, fitness, social studies, history, geography, civics, careers, economics, business,
  business studies, accounting, entrepreneurship, family studies, food and nutrition, world issues, politics, philosophy, psychology, sociology, french, core french, french immersion, francais, spanish, arabic, arabic language, quran, qur'an, quraan, koran,
  quran memorization, quran recitation, hifz, hifdh, tajweed, tajwid, tafsir, tafseer, seerah, sirah, fiqh, aqeedah, aqidah, hadith, akhlaq, adab, islamic studies, islamic education, islamic history, islamiat, deen, religion, religious studies, religious education,
  bible, bible studies, hebrew, judaic studies, torah, catechism, latin, german, italian, mandarin, chinese, japanese, punjabi, urdu, hindi, somali, turkish, farsi, homeroom, advisory, assembly, recess, lunch, study hall, study skills, learning skills, learning strategies,
  life skills, leadership, guidance, circle time, play, outdoor education, field trip, kindergarten, mathematiques, histoire, geographie, musique, education physique, etudes sociales, anglais, arabe, sante, danse, art dramatique, arts visuels, informatique`);

const JOBS = phrases(`teacher, teachers, homeroom teacher, classroom teacher, subject teacher, head teacher, lead teacher, assistant teacher, co-teacher, teaching assistant, teacher assistant, teacher's assistant, teacher aide, supply teacher, substitute teacher, substitute,
  occasional teacher, special education teacher, resource teacher, special education resource teacher, sert, learning support teacher, planning teacher, prep teacher, specialist teacher, kindergarten teacher, early childhood educator, ece, rece, dece,
  educational assistant, education assistant, ea, ta, educator, instructor, tutor, lecturer, coordinator, curriculum coordinator, program coordinator, principal, vice principal, vice-principal, assistant principal, associate principal, co-principal, acting principal, vp,
  director, assistant director, deputy director, executive director, managing director, director of education, academic director, head of school, headmaster, headmistress, superintendent, supervisor, administrator, admin, administration, school administrator,
  system administrator, office, office administrator, office admin, office manager, office assistant, office secretary, school secretary, secretary, front desk, front office, school office, main office, receptionist, reception, registrar, admissions, admissions officer, clerk, office clerk,
  bookkeeper, accountant, finance, finance manager, treasurer, human resources, hr manager, it, it support, it manager, librarian, library technician, guidance counsellor, guidance counselor, counsellor, counselor, school counsellor, social worker, psychologist, nurse, school nurse,
  speech language pathologist, occupational therapist, behaviour therapist, custodian, caretaker, janitor, maintenance, security, security guard, bus driver, driver, lunch supervisor, yard supervisor, monitor, volunteer, intern, coach, gym teacher, coop student,
  staff, support staff, office staff, teaching staff, faculty, resource, support, imam, chaplain, dean, dean of students, department head, owner, founder, board member, chair, trustee,
  enseignant, enseignante, professeur, professeure, directeur, directrice, directeur adjoint, directrice adjointe, secretaire, educateur, educatrice, educatrice de la petite enfance, aide-enseignant, aide-enseignante, concierge, bibliothecaire`);
const TEACHES = /^(.{1,40}) (?:teacher|instructor|specialist|lead|coordinator|department head|teaching assistant)$/;
const QUALIFIERS = phrases('primary, junior, intermediate, senior, elementary, middle school, high school, preschool, early years, elementary school, full time, part time, head, lead, long term occasional, lto, rotary, core, special education, resource, support, planning');

// Someone may be called this, so alone it proves nothing about its column. (One letter names nobody.)
const ALSO_NAMES = phrases('art, french, english, dean, summer, spring, autumn, winter, music, dance, grace, chair, coach, history, latin, sun, no, na, it, ea, play, band, german, business, health, support, driver, monitor, owner');

const PARTS = /\s*(?:[,/&+]|\band\b|\bet\b)\s*/;
/** All of the parts of a value ("Math & Science", "Principal / Teacher") are on a list. */
const everyPart = (text, known) => { const parts = text.split(PARTS); return parts.length <= 4 && parts.every((p) => p !== '' && known(p)); };

/** A subject, alone or with its grade: "Math 4A", "Grade 4 Science". */
function isSubject(text) {
  if (SUBJECTS.has(text)) return true;
  const words = text.split(/ (?:- )?/);
  for (let i = 1; i < words.length; i += 1) {
    const [left, right] = [words.slice(0, i).join(' '), words.slice(i).join(' ')];
    if ((SUBJECTS.has(left) && isGradeForm(right)) || (isGradeForm(left) && SUBJECTS.has(right))) return true;
  }
  return false;
}
function isJob(text) {
  if (JOBS.has(text)) return true;
  const of = TEACHES.exec(text)?.[1];
  return Boolean(of) && (QUALIFIERS.has(of) || isGradeForm(of) || everyPart(of, isSubject));
}

/** May this cell's text be sent as typed? Only when the whole of it is ours. */
function inVocabulary(raw) {
  const text = fold(raw);
  if (!text || text.length > 60) return false;
  return isGradeForm(text) || ANSWERS.has(text) || DAYS.has(text) || TERM.test(text)
    || isSubject(text) || isJob(text) || everyPart(text, isSubject) || everyPart(text, isJob);
}

/** One of ours that could still be somebody's name. */
const alsoAName = (raw) => ALSO_NAMES.has(fold(raw));

// ── Words of headings and tabs ───
// One word at a time. No name, no particle of one (an, de, la, le, bin), and no
// word for a condition.

const HEADING_WORDS = set(`name names first last middle given family surname full legal preferred common student students pupil pupils child children learner learners kid kids
  grade grades gr level levels year years class classes classroom homeroom hr home room rooms section sections group groups stream division house team school schools board program programs status type types category
  teacher teachers instructor instructors educator staff employee employees faculty personnel principal office admin directory roster rosters list lists sheet feuil feuille data info information details summary report reports form export contact contacts
  parent parents guardian guardians mother mothers father fathers mom dad mum caregiver caregivers relationship relation relative emergency email emails mail phone phones telephone tel cell mobile landline work number numbers ext extension
  address addresses street city town province postal code codes zip country unit birth birthdate birthday born dob date dates age gender sex subject subjects course courses role roles position positions job title titles department departments duties
  notes note comments comment remarks medical medication medications meds allergy allergies health card condition conditions oen ohip id ids language languages nationality citizenship status start started end entry enrolment enrollment enrolled registration registered admission admitted
  term terms semester days period periods time times schedule timetable total totals average averages marks score scores result results attendance absent present late fee fees paid payment payments balance amount tuition
  author authors isbn copies quantity qty item items shelf book books library location locations event events other others primary secondary alternate second additional new old current previous next sibling siblings brother sister lives custody pickup authorized photo consent username login user active yes no if any all
  s of the and for with by who what teaches taught per kindergarten junior elementary math maths mathematics science history geography gym drama quran arabic islamic studies social literacy numeracy reading writing physical education computer computers technology arts
  nom prenom prenoms eleve eleves enfant courriel telephone adresse niveau niveaux annee annees classe classes matiere matieres cours enseignant enseignante enseignants titulaire sexe genre naissance mere pere parent tuteur ecole ville postal poste personnel remarques liste allergie urgence numero`);

module.exports = { fold, isGradeForm, inVocabulary, alsoAName, HEADING_WORDS };
