// __tests__/helpers/statementFixtures.js
//
// DB-shaped rows for tuition statement tests, as the queries return them, fed
// through the real assembleGrid → ledger.js. One school year (Sep 2026 → Jun
// 2027), today 2026-12-30. Families:
//
//   fa  Saleh     subsidy family: parent invoices net of the Al-Ma'arif
//                 deduction, plus grant invoices that must never count;
//                 Sept registration; Nov partly paid; Dec unpaid.
//   fb  Younes    paid every month, one payment split across Oct and Nov,
//                 and $650 unapplied (a credit).
//   fc  Haddad    staff discount; Oct invoice voided and re-issued; Oct
//                 partly paid; an invoice dated after today (Jan) that a
//                 statement must not count.
//   fd  Khalil    billed only in Sept (unpaid), nothing in Oct–Dec.
//   fe  Nasser    no email address; owes Dec.
//   ff  Ibrahim   no QuickBooks customer linked.
//   fg  Mansour   school-subsidy invoices only (subsidy_school) and one
//                 fully paid parent invoice.

const YEAR = { school_year_id: 'y2026', school: 'PLAYGROUND', start_date: '2026-09-01', end_date: '2027-06-30', label: '2026-2027' };
const TODAY = '2026-12-30';

const inv = (o) => ({ due_date: null, kind: 'parent', is_voided: false, deleted_at: null, ...o });
const tuition = (id, student, amt) => ({ invoice_qbo_id: id, description: `${student} - Tuition`, amount: String(amt), item_ref: '4' });
const registration = (id, student, amt = 200) => ({ invoice_qbo_id: id, description: `Registration Fee 2026-2027 - ${student}`, amount: String(amt), item_ref: '16' });
const subsidy = (id, student, amt) => ({ invoice_qbo_id: id, description: `Al-Ma'arif Subsidy - ${student}`, amount: String(-amt), item_ref: '19' });
const discount = (id, amt) => ({ invoice_qbo_id: id, description: 'Staff discount', amount: String(-amt), item_ref: '19' });
const app = (payment, invoice, amount, date) => ({ payment_qbo_id: payment, invoice_qbo_id: invoice, amount: String(amount), payment_date: date, payment_deleted: false });

function gridRows() {
  return {
    year: YEAR,
    today: TODAY,
    settings: {},
    families: [
      { family_id: 'fa', name: 'Saleh family', is_subsidy: true, is_teacher: false },
      { family_id: 'fb', name: 'Younes family', is_subsidy: false, is_teacher: false },
      { family_id: 'fc', name: 'Haddad family', is_subsidy: false, is_teacher: true },
      { family_id: 'fd', name: 'Khalil family', is_subsidy: false, is_teacher: false },
      { family_id: 'fe', name: 'Nasser family', is_subsidy: false, is_teacher: false },
      { family_id: 'ff', name: 'Ibrahim family', is_subsidy: false, is_teacher: false },
      { family_id: 'fg', name: 'Mansour family', is_subsidy: false, is_teacher: false },
    ],
    students: [
      { family_id: 'fa', student_id: 's1', name: 'Omar Saleh', grade: '4', is_archived: false },
      { family_id: 'fa', student_id: 's2', name: 'Dana Saleh', grade: '7', is_archived: false },
      { family_id: 'fb', student_id: 's3', name: 'Sara Younes', grade: 'SK', is_archived: false },
      { family_id: 'fc', student_id: 's4', name: 'Adam Haddad', grade: '2', is_archived: false },
      { family_id: 'fd', student_id: 's5', name: 'Lina Khalil', grade: '5', is_archived: true },
      { family_id: 'fe', student_id: 's6', name: 'Yusuf Nasser', grade: '1', is_archived: false },
      { family_id: 'ff', student_id: 's7', name: 'Huda Ibrahim', grade: '3', is_archived: false },
      { family_id: 'fg', student_id: 's8', name: 'Zain Mansour', grade: '6', is_archived: false },
    ],
    contacts: [
      { contact_id: 'c1', family_id: 'fa', name: 'Rania Saleh', email: 'Rania.Saleh@example.com ', is_primary: false },
      { contact_id: 'c2', family_id: 'fa', name: 'Karim Saleh', email: 'karim@example.com', is_primary: true },
      { contact_id: 'c3', family_id: 'fa', name: 'Rania again', email: 'rania.saleh@example.com', is_primary: false },
      { contact_id: 'c4', family_id: 'fb', name: 'Maha Younes', email: 'maha@example.com', is_primary: true },
      { contact_id: 'c5', family_id: 'fc', name: 'Fadi Haddad', email: 'fadi@example.com', is_primary: true },
      { contact_id: 'c6', family_id: 'fd', name: 'Nour Khalil', email: 'nour@example.com', is_primary: true },
      { contact_id: 'c7', family_id: 'fe', name: 'Sami Nasser', email: null, phone: '416-555-0101', is_primary: true },
      { contact_id: 'c8', family_id: 'ff', name: 'Amal Ibrahim', email: 'amal@example.com', is_primary: true },
      { contact_id: 'c9', family_id: 'fg', name: 'Rami Mansour', email: 'rami@example.com', is_primary: true },
    ],
    links: [
      { link_id: 'l1', family_id: 'fa', qbo_customer_id: '100', effective_from: '2026-08-01', effective_to: null },
      { link_id: 'l2', family_id: 'fb', qbo_customer_id: '200', effective_from: '2026-08-01', effective_to: null },
      { link_id: 'l3', family_id: 'fc', qbo_customer_id: '300', effective_from: '2026-08-01', effective_to: null },
      { link_id: 'l4', family_id: 'fd', qbo_customer_id: '400', effective_from: '2026-08-01', effective_to: null },
      { link_id: 'l5', family_id: 'fe', qbo_customer_id: '500', effective_from: '2026-08-01', effective_to: null },
      { link_id: 'l7', family_id: 'fg', qbo_customer_id: '700', effective_from: '2026-08-01', effective_to: null },
    ],
    customers: ['100', '200', '300', '400', '500', '700'].map((id) => ({ qbo_id: id, display_name: `Customer ${id}` })),
    invoices: [
      // Saleh: parent invoices (tuition − subsidy deduction) and grant invoices.
      inv({ qbo_id: 'a9', customer_qbo_id: '100', doc_number: '9506', txn_date: '2026-09-01', total_amt: '900.00', balance: '0.00' }),
      inv({ qbo_id: 'a10', customer_qbo_id: '100', doc_number: '9611', txn_date: '2026-10-01', total_amt: '500.00', balance: '0.00' }),
      inv({ qbo_id: 'a11', customer_qbo_id: '100', doc_number: '9702', txn_date: '2026-11-01', total_amt: '500.00', balance: '250.00' }),
      inv({ qbo_id: 'a12', customer_qbo_id: '100', doc_number: '9811', txn_date: '2026-12-01', total_amt: '500.00', balance: '500.00' }),
      inv({ qbo_id: 'g9', customer_qbo_id: '100', doc_number: '9507', txn_date: '2026-09-01', total_amt: '500.00', balance: '500.00', kind: 'subsidy_grant' }),
      inv({ qbo_id: 'g12', customer_qbo_id: '100', doc_number: '9812', txn_date: '2026-12-01', total_amt: '500.00', balance: '500.00', kind: 'subsidy_grant' }),
      // Younes: paid in full, a payment split across Oct and Nov.
      inv({ qbo_id: 'b9', customer_qbo_id: '200', doc_number: '9510', txn_date: '2026-09-01', total_amt: '850.00', balance: '0.00' }),
      inv({ qbo_id: 'b10', customer_qbo_id: '200', doc_number: '9620', txn_date: '2026-10-01', total_amt: '650.00', balance: '0.00' }),
      inv({ qbo_id: 'b11', customer_qbo_id: '200', doc_number: '9710', txn_date: '2026-11-01', total_amt: '650.00', balance: '0.00' }),
      inv({ qbo_id: 'b12', customer_qbo_id: '200', doc_number: '9810', txn_date: '2026-12-01', total_amt: '650.00', balance: '0.00' }),
      // Haddad: staff discount, a voided Oct invoice re-issued, an invoice dated after today.
      inv({ qbo_id: 'c9', customer_qbo_id: '300', doc_number: '9520', txn_date: '2026-09-01', total_amt: '525.00', balance: '0.00' }),
      inv({ qbo_id: 'c10v', customer_qbo_id: '300', doc_number: '9630', txn_date: '2026-10-01', total_amt: '0.00', balance: '0.00', is_voided: true }),
      inv({ qbo_id: 'c10', customer_qbo_id: '300', doc_number: '9631', txn_date: '2026-10-02', total_amt: '325.00', balance: '125.00' }),
      inv({ qbo_id: 'c1', customer_qbo_id: '300', doc_number: '9901', txn_date: '2027-01-01', total_amt: '325.00', balance: '325.00' }),
      // Khalil: September only, unpaid.
      inv({ qbo_id: 'd9', customer_qbo_id: '400', doc_number: '9530', txn_date: '2026-09-01', total_amt: '700.00', balance: '700.00' }),
      // Nasser: December unpaid.
      inv({ qbo_id: 'e12', customer_qbo_id: '500', doc_number: '9840', txn_date: '2026-12-01', total_amt: '650.00', balance: '650.00' }),
      // Mansour: a school-applied subsidy invoice and a paid parent invoice.
      inv({ qbo_id: 'h12s', customer_qbo_id: '700', doc_number: '9850', txn_date: '2026-12-01', total_amt: '300.00', balance: '300.00', kind: 'subsidy_school' }),
      inv({ qbo_id: 'h12', customer_qbo_id: '700', doc_number: '9851', txn_date: '2026-12-01', total_amt: '350.00', balance: '0.00' }),
    ],
    lines: [
      tuition('a9', 'Omar Saleh', 500), tuition('a9', 'Dana Saleh', 500), subsidy('a9', 'Omar Saleh', 250), subsidy('a9', 'Dana Saleh', 250),
      registration('a9', 'Omar Saleh'), registration('a9', 'Dana Saleh'),
      ...['a10', 'a11', 'a12'].flatMap((id) => [tuition(id, 'Omar Saleh', 500), tuition(id, 'Dana Saleh', 500), subsidy(id, 'Omar Saleh', 250), subsidy(id, 'Dana Saleh', 250)]),
      { invoice_qbo_id: 'g9', description: "Al-Ma'arif Subsidy", amount: '500.00', item_ref: '4' },
      { invoice_qbo_id: 'g12', description: "Al-Ma'arif Subsidy", amount: '500.00', item_ref: '4' },
      tuition('b9', 'Sara Younes', 650), registration('b9', 'Sara Younes'),
      ...['b10', 'b11', 'b12'].map((id) => tuition(id, 'Sara Younes', 650)),
      tuition('c9', 'Adam Haddad', 650), discount('c9', 325), registration('c9', 'Adam Haddad'),
      tuition('c10', 'Adam Haddad', 650), discount('c10', 325),
      tuition('c1', 'Adam Haddad', 650), discount('c1', 325),
      tuition('d9', 'Lina Khalil', 500), registration('d9', 'Lina Khalil'),
      tuition('e12', 'Yusuf Nasser', 650),
      { invoice_qbo_id: 'h12s', description: 'School subsidy - Zain Mansour', amount: '300.00', item_ref: '4' },
      tuition('h12', 'Zain Mansour', 650), { invoice_qbo_id: 'h12', description: 'School subsidy', amount: '-300.00', item_ref: '19' },
    ],
    applications: [
      app('pa1', 'a9', 900, '2026-09-03'), app('pa2', 'a10', 500, '2026-10-02'), app('pa3', 'a11', 250, '2026-11-05'),
      app('pb1', 'b9', 850, '2026-09-02'), app('pb2', 'b10', 650, '2026-10-15'), app('pb2', 'b11', 650, '2026-10-15'), app('pb3', 'b12', 650, '2026-12-01'),
      app('pc1', 'c9', 525, '2026-09-05'), app('pc2', 'c10', 200, '2026-10-20'),
      app('ph1', 'h12', 350, '2026-12-02'),
    ],
    payments: [
      { qbo_id: 'pb2', customer_qbo_id: '200', txn_date: '2026-10-15', total_amt: '1300.00', unapplied_amt: '0.00', deleted_at: null },
      { qbo_id: 'pb9', customer_qbo_id: '200', txn_date: '2026-12-20', total_amt: '650.00', unapplied_amt: '650.00', deleted_at: null },
    ],
    manualCredits: [],
    studentsWithoutFamily: 0,
    sync: { connected: true, status: 'active', last_success_at: '2026-12-30T13:00:00Z', last_error: null, cdc_cursor: '2026-12-30T13:00:00Z', pending: false },
  };
}

/** Rows filtered the way gridData does for statements: no invoice dated after today. */
function statementRows(overrides = {}) {
  const rows = { ...gridRows(), ...overrides };
  return { ...rows, invoices: rows.invoices.filter((i) => i.txn_date <= rows.today) };
}

module.exports = { YEAR, TODAY, gridRows, statementRows, inv, tuition, registration, subsidy, discount, app };
