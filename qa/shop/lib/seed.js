// qa/shop/lib/seed.js
//
// The people and schools the kit's database starts with. Synthetic people
// only: every address is on a reserved test domain (.example, example.com),
// so the backend never tries to deliver an email to them.
//
// Everyone signs in with the same password, hashed at setup time with the
// library the backend's own sign-in uses (bcrypt).

const bcrypt = require('bcrypt');

const PASSWORD = 'ShopQA-2026!';

const SCHOOL = { code: 'ALHAADIACADEMY', name: 'Maple Grove Academy', slug: 'maple-grove', email: 'office@maple.example' };
const OTHER_SCHOOL = { code: 'PLAYGROUND', name: 'Cedar Hill School', slug: 'cedar-hill', email: 'office@cedar.example' };

const id = (n) => `5a000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const ROLES = {
  shop: { roleId: id(901), name: 'Shop office', description: 'Runs the school shop only.', permissions: ['shop'] },
  finance: { roleId: id(902), name: 'Finance office', description: 'Payments and refunds only.', permissions: ['finance'] },
  handout: { roleId: id(903), name: 'Hand-out helper', description: 'Ticks shop orders handed over, nothing else.', permissions: ['shop.handout'] },
};

/** Who's who. `key` is how the kit's scripts name them. */
const PEOPLE = [
  { key: 'admin', userId: id(1), email: 'sara.admin@maple.example', first: 'Sara', last: 'Ahmed', school: SCHOOL.code, role: 'ADMIN', what: 'Full admin (every permission, Shop and Finance included)' },
  { key: 'office', userId: id(2), email: 'nadia.shop@maple.example', first: 'Nadia', last: 'Rahman', school: SCHOOL.code, role: 'TEACHER', staffRole: 'shop', what: 'Office person with only the Shop permission' },
  { key: 'finance', userId: id(3), email: 'farid.finance@maple.example', first: 'Farid', last: 'Malik', school: SCHOOL.code, role: 'TEACHER', staffRole: 'finance', what: 'Finance person (Finance only, no Shop)' },
  { key: 'teacher', userId: id(4), email: 'tom.teacher@maple.example', first: 'Tom', last: 'Okafor', school: SCHOOL.code, role: 'TEACHER', what: 'Teacher with neither Shop nor Finance' },
  { key: 'parent', userId: id(5), email: 'layla.parent@maple.example', first: 'Layla', last: 'Haddad', school: SCHOOL.code, role: 'PARENT', what: 'Parent of Noor (Grade 5) and Zayd (Grade 2)' },
  { key: 'parent2', userId: id(6), email: 'karim.parent@maple.example', first: 'Karim', last: 'Saleh', school: SCHOOL.code, role: 'PARENT', what: 'Parent of Mina (Grade 3), one child' },
  { key: 'otherAdmin', userId: id(7), email: 'grace.admin@cedar.example', first: 'Grace', last: 'Lee', school: OTHER_SCHOOL.code, role: 'ADMIN', what: 'Full admin of the other school (Cedar Hill), for the "another school" checks' },
  { key: 'door', userId: id(8), email: 'hana.door@maple.example', first: 'Hana', last: 'Yusuf', school: SCHOOL.code, role: 'TEACHER', staffRole: 'handout', what: 'Hands orders out at the classroom door: only "Hand out shop orders"' },
];

const STUDENTS = [
  { studentId: id(101), name: 'Noor Haddad', grade: '5', parent: 'parent' },
  { studentId: id(102), name: 'Zayd Haddad', grade: '2', parent: 'parent' },
  { studentId: id(103), name: 'Mina Saleh', grade: '3', parent: 'parent2' },
  { studentId: id(104), name: 'Adam Brooks', grade: '5', parent: null },
];

const TAX = { taxRateId: id(201), name: 'HST', rateMilli: 13000, taxNumber: '123456789 RT0001' };

/** A discount code to try by hand (slice 8): 10% off everything that can be discounted, no limits. */
const DISCOUNT = { codeId: id(301), code: 'WELCOME10', percent: 10, note: 'Made by the QA kit: 10% off everything, no limits.' };

const person = (key) => PEOPLE.find((p) => p.key === key);

/** The school year that is on now: September to June. */
function currentYear(now = new Date()) {
  const y = now.getFullYear();
  const start = now.getMonth() >= 7 ? y : y - 1;
  return { label: `${start}-${start + 1}`, start: `${start}-09-01`, end: `${start + 1}-06-30` };
}

/** Puts the kit's people in the database. Safe to run again: it updates what is there. */
async function seed(client, { stripeAccountId = null } = {}) {
  const hash = await bcrypt.hash(PASSWORD, 10);
  const year = currentYear();

  for (const s of [SCHOOL, OTHER_SCHOOL]) {
    await client.query(
      `INSERT INTO schools (school_code, name, slug, email, timezone)
       VALUES ($1, $2, $3, $4, 'America/Toronto')
       ON CONFLICT (school_code) DO UPDATE SET name = EXCLUDED.name, slug = EXCLUDED.slug, email = EXCLUDED.email, timezone = EXCLUDED.timezone`,
      [s.code, s.name, s.slug, s.email],
    );
    // The schools trigger made an active year; give it this year's name and dates.
    await client.query(
      'UPDATE school_years SET label = $2, start_date = $3, end_date = $4 WHERE school = $1 AND is_active',
      [s.code, year.label, year.start, year.end],
    );
  }

  for (const role of Object.values(ROLES)) {
    await client.query(
      `INSERT INTO staff_roles (role_id, school, name, description, permissions) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (role_id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, permissions = EXCLUDED.permissions`,
      [role.roleId, SCHOOL.code, role.name, role.description, role.permissions],
    );
  }

  for (const p of PEOPLE) {
    await client.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school, staff_role_id)
       VALUES ($1, $2::text, $2::text, $3, $4, $5, $6, $7, true, true, $8)
       ON CONFLICT (user_id) DO UPDATE SET email = EXCLUDED.email, username = EXCLUDED.username, password = EXCLUDED.password,
         first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name, school = EXCLUDED.school, role = EXCLUDED.role,
         is_verified = true, is_verified_school = true, is_archived = false, staff_role_id = EXCLUDED.staff_role_id`,
      [p.userId, p.email, hash, p.first, p.last, p.school, p.role, p.staffRole ? ROLES[p.staffRole].roleId : null],
    );
  }

  const { rows: [active] } = await client.query('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL.code]);
  for (const s of STUDENTS) {
    await client.query(
      `INSERT INTO students_all (student_id, name, school, grade, school_year_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (student_id) DO UPDATE SET name = EXCLUDED.name, grade = EXCLUDED.grade, school_year_id = EXCLUDED.school_year_id, deleted_at = NULL, is_archived = false`,
      [s.studentId, s.name, SCHOOL.code, s.grade, active.school_year_id],
    );
    if (!s.parent) continue;
    const p = person(s.parent);
    await client.query(
      `INSERT INTO parent_students (student_id, parent_id, parent_name, parent_email, relation, school)
       SELECT $1, $2, $3, $4, 'Parent', $5
        WHERE NOT EXISTS (SELECT 1 FROM parent_students WHERE student_id = $1 AND parent_id = $2)`,
      [s.studentId, p.userId, `${p.first} ${p.last}`, p.email, SCHOOL.code],
    );
  }

  await client.query(
    `INSERT INTO tax_rates (tax_rate_id, school, name, rate_milli) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tax_rate_id) DO UPDATE SET name = EXCLUDED.name, rate_milli = EXCLUDED.rate_milli, archived_at = NULL`,
    [TAX.taxRateId, SCHOOL.code, TAX.name, TAX.rateMilli],
  );
  await client.query(
    `INSERT INTO payment_settings (school, tax_number) VALUES ($1, $2)
     ON CONFLICT (school) DO UPDATE SET tax_number = EXCLUDED.tax_number`,
    [SCHOOL.code, TAX.taxNumber],
  );

  // The code to try by hand, put back as it was made (on, 10% off everything, no limits).
  await client.query(
    `INSERT INTO shop_discount_codes (code_id, school, code, kind, percent, note, created_by)
     VALUES ($1, $2, $3, 'percent', $4, $5, $6)
     ON CONFLICT (school, code) DO UPDATE SET kind = 'percent', percent = EXCLUDED.percent, amount_cents = NULL, product_ids = '{}',
       starts_on = NULL, ends_on = NULL, min_subtotal_cents = NULL, max_uses = NULL, once_per_family = false, active = true,
       note = EXCLUDED.note, updated_at = now()`,
    [DISCOUNT.codeId, SCHOOL.code, DISCOUNT.code, DISCOUNT.percent, DISCOUNT.note, person('admin').userId],
  );

  // The test school's Stripe sandbox account, when qa.env names one.
  if (stripeAccountId) {
    await client.query('DELETE FROM payment_accounts WHERE school = $1 AND livemode = false AND stripe_account_id <> $2', [SCHOOL.code, stripeAccountId]);
    await client.query(
      `INSERT INTO payment_accounts (school, livemode, stripe_account_id, status, card_payments_status, payouts_status, display_name, activated_at, connected_by)
       VALUES ($1, false, $2, 'active', 'active', 'active', $3, now(), $4)
       ON CONFLICT (stripe_account_id) DO UPDATE SET status = 'active', card_payments_status = 'active', payouts_status = 'active', school = EXCLUDED.school, livemode = false`,
      [SCHOOL.code, stripeAccountId, SCHOOL.name, person('admin').userId],
    );
  } else {
    await client.query('DELETE FROM payment_accounts WHERE school = $1 AND livemode = false', [SCHOOL.code]);
  }
}

module.exports = {
  seed, PASSWORD, SCHOOL, OTHER_SCHOOL, PEOPLE, STUDENTS, ROLES, TAX, DISCOUNT, person, currentYear,
};
