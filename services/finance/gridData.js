// services/finance/gridData.js
//
// Reads everything the Tuition grid is computed from and assembles it. The
// grid, its CSV, the attention list and tuition statements all start here, so
// they can never disagree about what a family owes: the money is worked out
// once, by assembleGrid → ledger.js.
//
// `invoicesThrough` ('YYYY-MM-DD') leaves out invoices dated after that day
// before the ledger sees them. Statements pass today: an invoice made ahead of
// its date is never counted on one. The grid passes nothing.

const defaultDb = require('../../config/database');
const queries = require('../../queries/finance.queries');
const { assembleGrid, monthWindow } = require('./gridAssembly');
const { loadFamilyYear } = require('./familyShape');
const { resolveSettings } = require('./classify');
const { dateStr } = require('./util');

// Successful jobs are deleted, failed ones linger. A failed job older than the
// last success is history, not the current state.
const currentJob = (job, conn) => {
  if (!job) return null;
  if (job.state === 'failed' && conn?.last_success_at && new Date(job.created_at) < new Date(conn.last_success_at)) return null;
  return job;
};

async function loadSyncState(school, db = defaultDb) {
  const [{ rows: conn }, { rows: jobs }] = await Promise.all([
    db.query(queries.selectConnection, [school]),
    db.query(queries.selectLatestJob, [school]),
  ]);
  const row = conn[0] || null;
  const job = currentJob(jobs[0] || null, row);
  return {
    row,
    job,
    shaped: row ? {
      connected: row.status !== 'disconnected', status: row.status, last_success_at: row.last_success_at,
      last_error: row.last_error, cdc_cursor: row.cdc_cursor, pending: Boolean(job && job.state !== 'failed'),
    } : null,
  };
}

/**
 * The year's grid and the rows it was built from.
 * @param {{ school: string, year: object, today: string, invoicesThrough?: string|null, db?: object }} p
 *   `year` a school_years row
 */
async function loadGridData({ school, year, today, invoicesThrough = null, db = defaultDb }) {
  const yearId = year.school_year_id;
  const { from, to } = monthWindow(year);

  const { row: connRow, shaped: sync } = await loadSyncState(school, db);
  const settings = resolveSettings(connRow?.settings || {});

  const [{ families, students, contacts, links }, customers, allInvoices, missing, manualCredits] = await Promise.all([
    loadFamilyYear(db, school, yearId),
    db.query(queries.selectCustomerSummaries, [school]).then((r) => r.rows),
    db.query(queries.selectInvoicesInWindow, [school, from, to]).then((r) => r.rows),
    db.query(queries.countStudentsWithoutFamily, [school, yearId]).then((r) => r.rows),
    db.query(queries.selectManualCreditsByYear, [school, yearId]).then((r) => r.rows),
  ]);
  const invoices = invoicesThrough ? allInvoices.filter((i) => dateStr(i.txn_date) <= invoicesThrough) : allInvoices;

  const invoiceIds = invoices.map((i) => i.qbo_id);
  const customerIds = [...new Set(links.map((l) => l.qbo_customer_id))];
  const [lines, applications, payments] = await Promise.all([
    invoiceIds.length ? db.query(queries.selectInvoiceLinesForInvoices, [school, invoiceIds]) : { rows: [] },
    invoiceIds.length ? db.query(queries.selectApplicationsForInvoices, [school, invoiceIds]) : { rows: [] },
    customerIds.length ? db.query(queries.selectPaymentsForCustomers, [school, customerIds]) : { rows: [] },
  ].map((p) => Promise.resolve(p).then((r) => r.rows)));

  const grid = assembleGrid({
    year, today, settings,
    families, students, contacts, links, customers, invoices, lines, applications, payments, manualCredits,
    studentsWithoutFamily: missing[0]?.count ?? 0,
    sync,
  });
  return { grid, year, yearId, school, connection: connRow, rows: { families, students, contacts, links, customers, invoices } };
}

module.exports = { loadGridData, loadSyncState, currentJob };
