// services/billing/columns.js: a server that starts before billing_migration.sql
// is applied goes on as it did before billing, and says so once.
const mockLog = { error: jest.fn(), info: jest.fn(), warn: jest.fn() };
jest.mock('../../../../logger', () => mockLog);

const undefinedColumn = () => Object.assign(new Error('column s.billing_exempt does not exist'), { code: '42703' });

describe('withBillingColumns', () => {
  let columns, rules;
  beforeEach(() => {
    jest.resetModules();
    columns = require('../../../../services/billing/columns');
    rules = require('../../../../services/billing/rules');
    process.env.BILLING = 'on';
  });
  afterEach(() => { delete process.env.BILLING; });
  /** A database that has the columns, or not. */
  const database = (has) => jest.fn(async ({ state }) => { if (!has && !state.includes('FALSE AS billing_exempt')) throw undefinedColumn(); return 'rows'; });

  it('asks for all of them where they are, and touches nothing', async () => {
    const query = database(true);
    expect(await columns.withBillingColumns(query)).toBe('rows');
    expect(query).toHaveBeenCalledTimes(1);
    expect(rules.billingOn()).toBe(true);
    expect(mockLog.error).not.toHaveBeenCalled();
  });

  it('where they are missing: asks again without them, treats billing as off, and says it once', async () => {
    const query = database(false);
    expect(await Promise.all([columns.withBillingColumns(query), columns.withBillingColumns(query)])).toEqual(['rows', 'rows']);
    expect(rules.billingOn()).toBe(false);
    const asked = query.mock.calls.length;
    expect(await columns.withBillingColumns(query)).toBe('rows');
    expect(query).toHaveBeenCalledTimes(asked + 1); // no longer tries
    expect(mockLog.error).toHaveBeenCalledTimes(1);
    expect(mockLog.error.mock.calls[0].at(-1)).toContain('billing_migration.sql');
  });

  it('another missing column, or any other error, is passed on and switches nothing off', async () => {
    await expect(columns.withBillingColumns(async () => { throw undefinedColumn(); })).rejects.toThrow('does not exist');
    await expect(columns.withBillingColumns(async () => { throw new Error('connection refused'); })).rejects.toThrow('refused');
    expect(rules.billingOn()).toBe(true);
    expect(mockLog.error).not.toHaveBeenCalled();
  });

  it('stands in for every column it leaves out, by the same names', () => {
    // What is worked out by a query of its own is one thing, whatever commas are in it.
    const flat = (list) => { let out = list; while (/\([^()]*\)/.test(out)) out = out.replace(/\([^()]*\)/g, ''); return out; };
    const names = (list) => flat(list).split(',').map((c) => c.trim().split(/(?:^|\s+)AS\s+|\./i).at(-1)).sort();
    for (const kind of ['state', 'owner']) expect(names(columns.WITHOUT[kind])).toEqual(names(columns.WITH[kind]));
  });
});
