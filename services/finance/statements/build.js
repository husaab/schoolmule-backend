// services/finance/statements/build.js
//
// Turns the Tuition grid into one statement per family for a period. Pure and
// DB-free. Every amount is read from the grid (assembleGrid → ledger.js); this
// file only picks the period's months and adds them up, so a statement's
// "owing" is always the sum of the balances the grid shows for those months,
// manual credits included. Only the parent stream is read: grant
// (Al-Ma'arif) and school-subsidy invoices never reach a statement.
//
// Each statement is a snapshot: everything the PDF and the email print. A
// send stores it, and the outbox renders from it, so what was reviewed is
// what goes out even if a sync lands in between. `hash` covers the numbers,
// names and addresses (not the dates), and is how a send knows the review
// went stale.

const crypto = require('crypto');
const { round2 } = require('../util');
const { monthLabel } = require('./period');

const EPSILON = 0.005;
const CHARGE_KEYS = ['tuition', 'registration', 'discounts', 'subsidyDeduction', 'other'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isActive = (e) => !e.voided && !e.deleted;

/** Codes of the flags a review row can carry. `attention` ones count under Needs attention. */
const FLAGS = {
  UNLINKED: { attention: true },
  NOTHING_BILLED: { attention: true },
  NO_EMAIL: { attention: true },
  CREDIT_AND_BALANCE: { attention: true },
  ALREADY_SENT: { attention: false },
  EARLIER_BALANCE: { attention: false },
  NO_ACTIVE_STUDENTS: { attention: false },
};

/** '4' → 'Grade 4'; 'JK' stays 'JK'. */
function gradeLabel(grade) {
  const g = String(grade ?? '').trim().replace(/^grade\s*/i, '');
  if (!g) return '';
  return /^\d+$/.test(g) ? `Grade ${g}` : g;
}

/** One month of the statement, from the grid's parent cell. */
function monthRow(cell, month) {
  const active = (cell?.invoices || []).filter(isActive);
  const charges = Object.fromEntries(CHARGE_KEYS.map((k) => [k, 0]));
  for (const inv of active) for (const k of CHARGE_KEYS) charges[k] += Number(inv.breakdown?.[k]) || 0;
  for (const k of CHARGE_KEYS) charges[k] = round2(charges[k]);
  return {
    month,
    label: monthLabel(month),
    // A blank doc number is a template-made invoice; QuickBooks ids never print.
    invoices: active.map((i) => i.docNumber).filter((d) => d && String(d).trim()).map(String),
    hasInvoice: active.length > 0,
    charges,
    billed: round2(cell?.invoiced || 0),
    paid: round2(cell?.paid || 0),
    balance: round2(cell?.balance || 0),
  };
}

/**
 * Money on the family's account the ledger knows of but hasn't put against a
 * month: unapplied QuickBooks payments (ledger `credit`), manual prepaid
 * credits still waiting for their month's invoice, and the part of a manual
 * credit beyond its month's balance (MANUAL_CREDIT_EXCEEDS).
 */
function creditOf(family) {
  let credit = Number(family.credit) || 0;
  for (const cell of Object.values(family.parent?.cells || {})) {
    if (cell.manualCredit?.pending) credit += Number(cell.manualCredit.amount) || 0;
  }
  for (const w of family.warnings || []) {
    if (w.code === 'MANUAL_CREDIT_EXCEEDS') credit += Number(w.excess) || 0;
  }
  return round2(credit);
}

/** The family's addresses, primary contact first, each once. */
function recipientsOf(family) {
  const seen = new Set();
  const out = [];
  const contacts = [...(family.contacts || [])].sort((a, b) => Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary)));
  for (const c of contacts) {
    const email = String(c.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email) || seen.has(email)) continue;
    seen.add(email);
    out.push({ email, name: (c.name && String(c.name).trim()) || null });
  }
  return out;
}

function studentsOf(family) {
  const all = family.students || [];
  const active = all.filter((s) => !s.isArchived);
  // A family whose children have all left can still owe: print who was billed.
  return (active.length ? active : all).map((s) => ({ name: s.name, grade: gradeLabel(s.grade) }));
}

/** The statement's numbers and words, without the dates, as a short hash. */
function statementHash(snapshot) {
  const { asOf, statementDate, ...rest } = snapshot;
  return crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex').slice(0, 24);
}

/**
 * One family's statement for the period.
 * @param {object} family    a grid family (assembleGrid)
 * @param {object} p
 * @param {string[]} p.months    the school year's months (grid.months)
 * @param {object}   p.period    resolvePeriod()
 * @param {boolean}  p.includeEarlier  add the year's unpaid balances from before the period
 * @param {string|null} p.asOf   the last successful sync (ISO)
 * @param {string}   p.today     'YYYY-MM-DD' in the school's timezone
 * @param {string}   [p.schoolYear] '2026-2027'
 * @returns {{ snapshot: object, earlierBalance: number }} earlierBalance: the year's unpaid
 *   balance from before the period, whether or not it is included
 */
function buildSnapshot(family, { months, period, includeEarlier, asOf, today, schoolYear = null }) {
  const cells = family.parent?.cells || {};
  const rows = period.months.map((m) => monthRow(cells[m], m));
  const earlierBalance = round2(months.filter((m) => m < period.from).reduce((s, m) => s + (Number(cells[m]?.balance) || 0), 0));
  const periodTotals = {
    billed: round2(rows.reduce((s, r) => s + r.billed, 0)),
    paid: round2(rows.reduce((s, r) => s + r.paid, 0)),
    balance: round2(rows.reduce((s, r) => s + r.balance, 0)),
  };
  const earlier = includeEarlier && earlierBalance > EPSILON ? { balance: earlierBalance, before: monthLabel(period.from) } : null;
  const owing = round2(periodTotals.balance + (earlier ? earlier.balance : 0));
  const credit = creditOf(family);
  const status = owing > EPSILON ? 'owing' : credit > EPSILON ? 'credit' : 'paid';

  const snapshot = {
    v: 1,
    familyId: family.familyId,
    familyName: family.name,
    students: studentsOf(family),
    recipients: recipientsOf(family),
    period: { from: period.from, to: period.to, label: period.label, short: period.short },
    schoolYear,
    months: rows,
    earlier,
    // Unpaid months before the period that this statement leaves out: the
    // words then speak of the period only and never say "paid in full".
    earlierUnpaid: !earlier && earlierBalance > EPSILON,
    totals: { billed: periodTotals.billed, paid: periodTotals.paid, periodBalance: periodTotals.balance, owing: owing > EPSILON ? owing : 0 },
    credit,
    status,
    asOf: asOf ? new Date(asOf).toISOString() : null,
    statementDate: today,
  };
  return { snapshot, earlierBalance };
}

/**
 * The review list: one row per family of the grid, with its snapshot.
 * @param {object} grid      assembleGrid() output (invoices after today already left out)
 * @param {object} p
 * @param {object} p.period  resolvePeriod()
 * @param {boolean} [p.includeEarlier]
 * @param {string|null} p.asOf
 * @param {string} p.today
 * @param {Map<string,string>} [p.sentBefore]  familyId → when a statement for this period last went to it
 */
function buildStatementRows(grid, { period, includeEarlier = false, asOf = null, today, sentBefore = new Map() }) {
  const rows = grid.families.map((family) => {
    const { snapshot, earlierBalance } = buildSnapshot(family, { months: grid.months, period, includeEarlier, asOf, today, schoolYear: grid.year?.label ?? null });
    const hasBilling = snapshot.months.some((m) => m.hasInvoice);

    const flags = [];
    let reason = null;
    if (!family.customer) reason = 'UNLINKED';
    else if (!hasBilling && !snapshot.earlier) reason = 'NOTHING_BILLED';
    if (reason) flags.push({ code: reason });
    if (snapshot.recipients.length === 0) flags.push({ code: 'NO_EMAIL' });
    if (snapshot.status === 'owing' && snapshot.credit > EPSILON) flags.push({ code: 'CREDIT_AND_BALANCE', credit: snapshot.credit });
    if (sentBefore.has(family.familyId)) flags.push({ code: 'ALREADY_SENT', sentAt: sentBefore.get(family.familyId) });
    if (!includeEarlier && earlierBalance > EPSILON) flags.push({ code: 'EARLIER_BALANCE', amount: earlierBalance, before: monthLabel(period.from) });
    if ((family.warnings || []).some((w) => w.code === 'NO_ACTIVE_STUDENTS')) flags.push({ code: 'NO_ACTIVE_STUDENTS' });

    const included = !reason;
    return {
      familyId: family.familyId,
      name: family.name,
      students: snapshot.students,
      recipients: snapshot.recipients.map((r) => r.email),
      status: snapshot.status,
      included,
      sendable: included && snapshot.recipients.length > 0,
      reason,
      owing: snapshot.totals.owing,
      billed: snapshot.totals.billed,
      paid: snapshot.totals.paid,
      credit: snapshot.credit,
      earlierBalance,
      isSubsidy: Boolean(family.isSubsidy),
      flags,
      attention: flags.some((f) => FLAGS[f.code]?.attention),
      hash: statementHash(snapshot),
      snapshot,
    };
  });

  const included = rows.filter((r) => r.included);
  const sendable = rows.filter((r) => r.sendable);
  const totals = {
    families: included.length,
    owingCount: included.filter((r) => r.status === 'owing').length,
    totalOwing: round2(included.reduce((s, r) => s + r.owing, 0)),
    paidCount: included.filter((r) => r.status !== 'owing').length,
    creditCount: included.filter((r) => r.status === 'credit').length,
    attentionCount: rows.filter((r) => r.attention).length,
    excludedCount: rows.length - included.length,
    sendableCount: sendable.length,
    addresses: sendable.reduce((s, r) => s + r.recipients.length, 0),
  };
  return { rows, totals };
}

module.exports = { buildStatementRows, buildSnapshot, statementHash, creditOf, gradeLabel, FLAGS, CHARGE_KEYS };
