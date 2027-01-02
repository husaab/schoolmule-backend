const message = require('../../../../../services/finance/statements/message');

const snapshot = (over = {}) => ({
  familyName: 'Saleh family',
  recipients: [{ email: 'karim@example.com', name: 'Karim Saleh' }, { email: 'rania@example.com', name: null }],
  period: { from: '2026-09', to: '2026-12', label: 'September to December 2026', short: 'Sep-Dec 2026' },
  totals: { billed: 2400, paid: 1250, periodBalance: 1150, owing: 1150 },
  credit: 0,
  status: 'owing',
  asOf: '2026-12-30T03:00:00Z',
  statementDate: '2026-12-30',
  ...over,
});
const SCHOOL = { name: 'Al Haadi Academy', email: 'office@alhaadi.test', address: '1 School Rd', phone: '416-555-0100' };

describe('tuition statement words', () => {
  test('money is CAD with cents', () => {
    expect(message.formatMoney(1150)).toBe('$1,150.00');
    expect(message.formatMoney(0)).toBe('$0.00');
    expect(message.formatMoney(-0)).toBe('$0.00');
    expect(message.formatMoney(12.5)).toBe('$12.50');
    expect(message.formatMoney(-250)).toBe('−$250.00');
  });

  test('as of is the sync day in the school timezone', () => {
    // 03:00 UTC on Dec 30 is still Dec 29 in Toronto.
    expect(message.asOfText(snapshot(), 'America/Toronto')).toBe('December 29, 2026');
    expect(message.asOfText(snapshot({ asOf: null }), 'America/Toronto')).toBe('December 30, 2026');
  });

  test('the balance sentence: owing, paid in full, paid with a credit', () => {
    expect(message.balanceSentence(snapshot(), 'America/Toronto')).toBe('As of December 29, 2026, your balance is $1,150.00.');
    expect(message.balanceSentence(snapshot({ status: 'paid', totals: { owing: 0 } }), 'America/Toronto'))
      .toBe('As of December 29, 2026, your account is paid in full. Thank you!');
    expect(message.balanceSentence(snapshot({ status: 'credit', credit: 650, totals: { owing: 0 } }), 'America/Toronto'))
      .toBe('As of December 29, 2026, your account is paid in full, with a credit of $650.00 that will go toward upcoming months.');
  });

  test('earlier months left out: the sentence speaks of the period only, never "paid in full"', () => {
    const tz = 'America/Toronto';
    expect(message.balanceSentence(snapshot({ earlierUnpaid: true }), tz))
      .toBe('As of December 29, 2026, your balance for September to December 2026 is $1,150.00.');
    expect(message.balanceSentence(snapshot({ earlierUnpaid: true, status: 'paid', totals: { owing: 0 } }), tz))
      .toBe('As of December 29, 2026, nothing is owing for September to December 2026.');
    expect(message.balanceSentence(snapshot({ earlierUnpaid: true, status: 'credit', credit: 650, totals: { owing: 0 } }), tz))
      .toBe('As of December 29, 2026, nothing is owing for September to December 2026, and there is a credit of $650.00 on your account.');
  });

  test('the default subject and message', () => {
    const email = message.statementEmail({
      snapshot: snapshot(), recipient: null, subject: message.DEFAULT_SUBJECT, body: message.DEFAULT_BODY,
      contactEmail: 'accounts@alhaadi.test', schoolInfo: SCHOOL, schoolName: 'Al Haadi Academy', timeZone: 'America/Toronto',
    });
    expect(email.subject).toBe('Tuition statement: September to December 2026 – Al Haadi Academy');
    expect(email.text).toBe([
      'Dear Karim Saleh,',
      'Attached is your tuition statement for September to December 2026.',
      'As of December 29, 2026, your balance is $1,150.00.',
      'If you have any questions about this statement, please contact us at accounts@alhaadi.test.',
      'Thank you,\nAl Haadi Academy',
    ].join('\n\n'));
    expect(email.html).toContain('your balance is $1,150.00');
    expect(email.html).toContain('accounts@alhaadi.test');
  });

  test('the greeting uses the address being sent to, else the family name', () => {
    const base = { snapshot: snapshot(), subject: 'x', body: 'Dear {parent},', contactEmail: null, schoolInfo: SCHOOL, schoolName: 'S' };
    expect(message.statementEmail({ ...base, recipient: { email: 'rania@example.com', name: 'Rania Saleh' } }).text).toBe('Dear Rania Saleh,');
    expect(message.statementEmail({ ...base, recipient: { email: 'rania@example.com', name: null } }).text).toBe('Dear Saleh family,');
  });

  test('the contact email falls back to the school email', () => {
    const email = message.statementEmail({ snapshot: snapshot(), subject: 's', body: '{contact email}', contactEmail: null, schoolInfo: SCHOOL, schoolName: 'S' });
    expect(email.text).toBe('office@alhaadi.test');
  });

  test('placeholders: the five, in any case; anything else is refused', () => {
    expect(message.fill('{PERIOD} {School}', { period: 'P', school: 'S' })).toBe('P S');
    expect(message.unknownPlaceholders('Hi {parent}, {amount} {Balance Sentence}')).toEqual(['{amount}']);
    expect(message.templateProblem({ subject: 'Hi {name}', body: 'ok' })).toMatch(/\{name\}/);
    expect(message.templateProblem({ subject: message.DEFAULT_SUBJECT, body: message.DEFAULT_BODY })).toBeNull();
    expect(message.templateProblem({ subject: '  ', body: 'x' })).toBe('The subject is empty');
    expect(message.templateProblem({ subject: 'a\nb', body: 'x' })).toBe('The subject must be one line');
    expect(message.templateProblem({ subject: 'a', body: '' })).toBe('The message is empty');
    expect(message.templateProblem({ subject: 'a'.repeat(201), body: 'x' })).toMatch(/under 200/);
    expect(message.templateProblem({ footerNote: 'n'.repeat(501) })).toMatch(/under 500/);
  });

  test('html escapes what the admin wrote', () => {
    const email = message.statementEmail({ snapshot: snapshot(), subject: 's', body: '<script>alert(1)</script>', contactEmail: null, schoolInfo: SCHOOL, schoolName: 'S' });
    expect(email.html).not.toContain('<script>');
    expect(email.html).toContain('&lt;script&gt;');
  });
});
