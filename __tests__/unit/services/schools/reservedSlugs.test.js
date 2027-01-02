// Unit: a new school never takes a link the website itself serves at the top
// level (/timetable, /timetable-generator, /bell, /for, /login ...): its public
// pages live at /<slug>, and the website's own page would hide them. One list
// holds them all (services/schools/schoolCode.js, RESERVED_CODES), compared
// without hyphens and underscores, which a link name can't have.

const { isReservedCode } = require('../../../../services/schools/schoolCode');
const { uniqueSlug, createSchool } = require('../../../../services/schools/schools');

// The web's WEBSITE_SECTIONS (schoolmule src/lib/publicRoutes.ts), and some of
// its signed-in pages and public folders.
const WEBSITE_SECTIONS = ['for', 'about', 'product', 'pricing', 'demo', 'contact', 'privacy', 'terms', 'delete-account', 'bell', 'timetable-generator', 'timetable', 'start', 'get-started', 'billing'];
const APP_PAGES = ['login', 'signup', 'dashboard', 'admin-panel', 'my-schedule', 'school-schedule', 'pay', 'api', 'observe', 'parent', 'student', 'images', '_next'];

const reserved = (slug) => isReservedCode(slug.replace(/[^a-z0-9]/gi, ''));

/** A client whose schools table holds `taken` slugs. */
const clientWith = (taken = []) => {
  const query = jest.fn(async (sql, [slug]) => ({ rows: taken.includes(slug) ? [{ '?column?': 1 }] : [] }));
  return { query };
};

describe('reserved link names', () => {
  it("hold every website section and the web's other top-level pages, in any case", () => {
    for (const slug of [...WEBSITE_SECTIONS, ...APP_PAGES]) expect([slug, reserved(slug)]).toEqual([slug, true]);
    expect(isReservedCode('Timetable')).toBe(true);
    expect(isReservedCode('TIMETABLEGENERATOR')).toBe(true);
  });

  it('hold no school name', () => {
    for (const slug of ['maple-grove-academy', 'timetable-school', 'bellwood-school', 'formation-academy']) expect([slug, reserved(slug)]).toEqual([slug, false]);
  });
});

describe('uniqueSlug', () => {
  it('keeps a free slug as the name makes it', async () => {
    expect(await uniqueSlug(clientWith(), 'Maple Grove Academy', 'MAPLEGROVEACADEMY')).toBe('maple-grove-academy');
  });

  it("gives a school whose name makes a reserved slug its link name instead", async () => {
    expect(await uniqueSlug(clientWith(), 'Timetable', 'BIRCHHILL')).toBe('birchhill');
    expect(await uniqueSlug(clientWith(), 'Timetable Generator', 'BIRCHHILL')).toBe('birchhill');
    expect(await uniqueSlug(clientWith(), 'Bell', 'BIRCHHILL')).toBe('birchhill');
    expect(await uniqueSlug(clientWith(), 'FOR', 'BIRCHHILL')).toBe('birchhill');
  });

  it('adds the link name when the slug is taken, and never returns a reserved slug', async () => {
    expect(await uniqueSlug(clientWith(['maple-grove-academy']), 'Maple Grove Academy', 'MAPLEGROVEACADEMY')).toBe('maple-grove-academy-maplegroveacademy');
    for (const slug of [...WEBSITE_SECTIONS, ...APP_PAGES]) {
      expect([slug, reserved(await uniqueSlug(clientWith(), slug, 'BIRCHHILL'))]).toEqual([slug, false]);
    }
  });
});

describe('createSchool', () => {
  it("refuses a name whose link would be one of the website's pages, before anything is written", async () => {
    for (const name of ['Timetable', 'Timetable Generator', 'Bell', 'For']) {
      await expect(createSchool({ name })).rejects.toMatchObject({ status: 400, code: 'BAD_NAME' });
    }
  });
});
