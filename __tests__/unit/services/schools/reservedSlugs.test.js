// Unit: a new school never takes a slug the website itself serves at the top
// level (/timetable, /bell, /for, /login ...): its public pages live at
// /<slug>, and the website's own page would hide them.

const { isReservedSlug } = require('../../../../services/schools/schoolCode');
const { uniqueSlug } = require('../../../../services/schools/schools');

// The web's WEBSITE_SECTIONS (schoolmule src/lib/publicRoutes.ts), and some of
// its signed-in pages and public folders.
const WEBSITE_SECTIONS = ['for', 'about', 'product', 'demo', 'contact', 'privacy', 'terms', 'delete-account', 'bell', 'timetable-generator', 'timetable'];
const APP_PAGES = ['login', 'signup', 'dashboard', 'admin-panel', 'my-schedule', 'school-schedule', 'pay', 'api', 'observe', 'parent', 'student', 'images', '_next'];

/** A client whose schools table holds `taken` slugs. */
const clientWith = (taken = []) => {
  const query = jest.fn(async (sql, [slug]) => ({ rows: taken.includes(slug) ? [{ '?column?': 1 }] : [] }));
  return { query };
};

describe('isReservedSlug', () => {
  it("is true for every website section and the web's other top-level pages, in any case", () => {
    for (const slug of [...WEBSITE_SECTIONS, ...APP_PAGES]) expect(isReservedSlug(slug)).toBe(true);
    expect(isReservedSlug('Timetable')).toBe(true);
  });

  it('is false for a school name', () => {
    for (const slug of ['maple-grove-academy', 'timetable-school', 'bellwood-school', 'formation-academy']) expect(isReservedSlug(slug)).toBe(false);
  });
});

describe('uniqueSlug', () => {
  it('keeps a free slug as the name makes it', async () => {
    expect(await uniqueSlug(clientWith(), 'Maple Grove Academy', 'MAPLEGROVEACADEMY')).toBe('maple-grove-academy');
  });

  it('gives a school whose name makes a reserved slug a suffix', async () => {
    expect(await uniqueSlug(clientWith(), 'Timetable', 'TIMETABLE')).toBe('timetable-school');
    expect(await uniqueSlug(clientWith(), 'Timetable Generator', 'TIMETABLEGENERATOR')).toBe('timetable-generator-school');
    expect(await uniqueSlug(clientWith(), 'Bell', 'BELL')).toBe('bell-school');
    expect(await uniqueSlug(clientWith(), 'FOR', 'FOR')).toBe('for-school');
    expect(await uniqueSlug(clientWith(), 'Login', 'LOGIN')).toBe('login-school');
  });

  it('falls back to the code when that one is taken too, and never returns a reserved slug', async () => {
    expect(await uniqueSlug(clientWith(['bell-school']), 'Bell', 'BELL')).toBe('bell-bell');
    expect(await uniqueSlug(clientWith(['maple-grove-academy']), 'Maple Grove Academy', 'MAPLEGROVEACADEMY')).toBe('maple-grove-academy-maplegroveacademy');
    for (const slug of WEBSITE_SECTIONS) {
      expect(isReservedSlug(await uniqueSlug(clientWith(), slug, slug.replace(/-/g, '').toUpperCase()))).toBe(false);
    }
  });
});
