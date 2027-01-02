// services/listImport/fields.js
//
// What each kind of list can fill in. The student fields are the ones the form
// import already writes (services/import/studentImportTarget.js), plus a name
// in two halves, the homeroom teacher's name, and the section: "A" beside
// "Grade 4". A student has no section in SchoolMule. It only says which of the
// grade's classes a new one joins (plan.js), as the A of "4A" does.
//
//   field     its name in a mapping
//   type      text | textarea | email | phone | date | enum
//   values    for an enum, what it may become
//   required  the list can't be brought in without it (see missingFields for a name in two halves)
//   joins     several columns may go to it, joined in their order by this ("Address", "City", "Postal code")
//
// On a list of parents every row names a child and one or two parents: the first
// is parent..., the second is second...

const { mappableFields } = require('../import/studentImportTarget');
const { ALLOWED } = require('./values');

const JOINS = new Set(['address', 'medicalNotes', 'emergencyContact']);
const STUDENT_LABELS = {
  name: 'Full name', oen: 'OEN', dateOfBirth: 'Date of birth', address: 'Home address', healthCardNumber: 'Health card number', medicalNotes: 'Medical or allergy notes',
  emergencyContact: 'Emergency contact', studentEmail: "Student's own email",
  motherName: 'Mother or first parent: name', motherEmail: 'Mother or first parent: email', motherPhone: 'Mother or first parent: phone',
  fatherName: 'Father or second parent: name', fatherEmail: 'Father or second parent: email', fatherPhone: 'Father or second parent: phone',
};

const field = (name, label, type = 'text', more = {}) => Object.freeze({ field: name, label, type, required: false, ...more });

const FIELDS = Object.freeze({
  students: Object.freeze([
    field('firstName', 'First name'),
    field('lastName', 'Last name'),
    ...mappableFields.map((f) => field(f.targetField, STUDENT_LABELS[f.targetField] || f.label, f.dataType, {
      required: f.required,
      ...(f.enumValues ? { values: f.enumValues } : {}),
      ...(JOINS.has(f.targetField) ? { joins: ', ' } : {}),
    })),
    field('section', 'Class section'),
    field('homeroomTeacher', 'Homeroom teacher'),
  ]),
  staff: Object.freeze([
    field('firstName', 'First name'),
    field('lastName', 'Last name'),
    field('fullName', 'Full name'),
    field('email', 'Email', 'email', { required: true }),
    field('role', 'Role', 'enum', { values: ALLOWED.role }),
    field('title', 'Job title'),
  ]),
  parents: Object.freeze([
    field('childName', "Child's full name", 'text', { required: true, joins: '; ' }),
    field('childFirstName', "Child's first name"),
    field('childLastName', "Child's last name"),
    field('grade', "Child's grade", 'enum', { values: ALLOWED.grade }),
    ...[['parent', "Parent's"], ['second', "Second parent's"]].flatMap(([who, whose]) => [
      field(`${who}Name`, `${whose} full name`),
      field(`${who}FirstName`, `${whose} first name`),
      field(`${who}LastName`, `${whose} last name`),
      field(`${who}Email`, `${whose} email`, 'email', { required: who === 'parent' }),
      field(`${who}Phone`, `${whose} phone`, 'phone'),
      field(`${who}Relation`, who === 'parent' ? 'Relation to the child' : "Second parent's relation to the child"),
    ]),
  ]),
  classes: Object.freeze([
    field('subject', 'Subject', 'text', { required: true }),
    field('grade', 'Grade', 'enum', { required: true, values: ALLOWED.grade }),
    field('teacher', 'Teacher', 'text', { required: true }),
    field('section', 'Section'),
  ]),
  unknown: Object.freeze([]),
  skip: Object.freeze([]),
});

const byName = Object.fromEntries(Object.entries(FIELDS).map(([kind, list]) => [kind, new Map(list.map((f) => [f.field, f]))]));

/** One field of a kind, or undefined. */
const fieldOf = (kind, name) => byName[kind]?.get(name);

/** What a mapping ({ columnIndex: field }) still lacks before its list can be brought in. */
function missingFields(kind, mapping) {
  const have = new Set(Object.values(mapping || {}).filter(Boolean));
  const missing = FIELDS[kind].filter((f) => f.required && !have.has(f.field)).map((f) => f.field);
  if (kind === 'students' && have.has('firstName') && have.has('lastName')) return missing.filter((f) => f !== 'name');
  if (kind === 'parents' && have.has('childFirstName') && have.has('childLastName')) return missing.filter((f) => f !== 'childName');
  if (kind === 'staff' && !have.has('fullName') && !(have.has('firstName') && have.has('lastName'))) return ['fullName', ...missing];
  return missing;
}

module.exports = { FIELDS, fieldOf, missingFields };
