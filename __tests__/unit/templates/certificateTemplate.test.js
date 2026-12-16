const certificateTemplate = require('../../../templates/certificateTemplate');
const { formatIssuedDate, gradeLine } = require('../../../templates/certificateTemplate');
const { designFor, normalizeDesign, DEFAULT_DESIGN } = require('../../../services/certificates/design');

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const ISSUED = new Date('2026-12-16T17:00:00Z');

const render = (overrides = {}) =>
  certificateTemplate({
    design: designFor('ALHAADIACADEMY'),
    school: { name: 'Al Haadi Academy', principal: 'Majida Saab', timezone: 'America/Toronto' },
    assets: { logo: PNG, principalSignature: PNG, stamp: PNG },
    viewName: 'Academic Excellence',
    viewDescription: 'Students with an average of 90% or higher.',
    students: [{ studentName: 'Alice Adams', grade: '5', metric: 94.5 }],
    issuedAt: ISSUED,
    ...overrides,
  });

/** The page markup without the <style> block (fonts make it large). */
const bodyOf = (html) => html.slice(html.indexOf('<body>'));

describe('certificateTemplate', () => {
  it('prints the logo in place of the school name', () => {
    const body = bodyOf(render());
    expect(body).toContain(`<img class="logo" src="${PNG}"`);
    expect(body).not.toContain('class="school"');
    expect(body).not.toContain('Al Haadi Academy');
  });

  it('prints the school name, never its code, when there is no logo', () => {
    const body = bodyOf(render({ assets: {} }));
    expect(body).toContain('<div class="school">Al Haadi Academy</div>');
    expect(body).not.toContain('class="logo"');
  });

  it('puts the written-out date above the line and "Date" under it', () => {
    const body = bodyOf(render());
    expect(body).toMatch(
      /<div class="above"><span>December 16, 2026<\/span><\/div><div class="rule"><\/div><div class="under">Date<\/div>/,
    );
  });

  it("puts the principal's signature alone above the line, in place of the name, and \"Principal\" under it", () => {
    const body = bodyOf(render());
    expect(body).toMatch(
      /<div class="above"><img class="signature" src="data:image\/png;base64,[^"]+" alt=""><\/div><div class="rule"><\/div><div class="under">Principal<\/div>/,
    );
    expect(body).not.toContain('Majida Saab');
  });

  it('prints the name when the design leaves the signature off', () => {
    const design = normalizeDesign({ signers: [{ principal: true, name: '', title: 'Head of School', signature: false }] });
    const body = bodyOf(render({ design }));
    expect(body).toContain('<div class="above"><span>Majida Saab</span></div><div class="rule"></div><div class="under">Head of School</div>');
    expect(body).not.toContain('class="signature"');
  });

  it('prints the labels and the date the design chooses', () => {
    const design = normalizeDesign({ dateLabel: 'Awarded on', dateFixed: '2027-06-18', metricLabel: 'Final Average', nameSize: 'small' });
    const body = bodyOf(render({ design }));
    expect(body).toContain('<span>June 18, 2027</span></div><div class="rule"></div><div class="under">Awarded on</div>');
    expect(body).toContain('Final Average: <strong>94.5%</strong>');
    expect(body).toContain(' name-small">');
    // No label at all: the line carries the date alone, and the number stands alone.
    const bare = bodyOf(render({ design: normalizeDesign({ dateLabel: '', metricLabel: '', signers: [{ principal: true, title: '', signature: false }] }) }));
    expect(bare).toContain('<span>December 16, 2026</span></div><div class="rule"></div></div>');
    expect(bare).toContain('<div class="metric"><strong>94.5%</strong></div>');
  });

  it('prints the name alone when no signature is on file', () => {
    const body = bodyOf(render({ assets: { logo: PNG } }));
    expect(body).toContain('<div class="above"><span>Majida Saab</span></div>');
    expect(body).not.toContain('class="signature"');
  });

  it('leaves a blank line to sign when the school has no principal on file', () => {
    const body = bodyOf(render({ school: { name: 'Test School' }, assets: {} }));
    expect(body).toContain('<div class="above"></div><div class="rule"></div><div class="under">Authorized Signature</div>');
  });

  it("uses Al Haadi's navy and gold, and charcoal for a school without a design", () => {
    expect(render()).toContain('--c: #062f6e; --a: #d6b25b;');
    const other = render({ design: designFor('SOMEOTHERSCHOOL') });
    expect(other).toContain(`--c: ${DEFAULT_DESIGN.color};`);
    expect(other).not.toContain('#062f6e');
  });

  it('prints on Letter by default and on A4 when asked', () => {
    expect(render()).toContain('@page { size: 11in 8.5in; margin: 0; }');
    expect(render({ design: designFor('ALHAADIACADEMY', { paper: 'a4' }) })).toContain('@page { size: 297mm 210mm; margin: 0; }');
  });

  it('prints one page per student with the grade and average', () => {
    const body = bodyOf(
      render({
        students: [
          { studentName: 'Alice Adams', grade: '5', metric: 94.5 },
          { studentName: 'Bilal Bashir', grade: 'SK', metric: 91.25 },
        ],
      }),
    );
    expect(body.match(/<section class="certificate /g)).toHaveLength(2);
    expect(body).toContain('<div class="grade">Grade 5</div>');
    expect(body).toContain('<div class="grade">Senior Kindergarten</div>');
    expect(body).toContain('Achieved Average: <strong>91.25%</strong>');
  });

  it('escapes names, titles and descriptions', () => {
    const body = bodyOf(
      render({
        viewName: '<b>Top</b>',
        viewDescription: '"quoted" & <i>more</i>',
        students: [{ studentName: "O'Brien <script>", grade: '5', metric: 90 }],
      }),
    );
    expect(body).not.toContain('<script>');
    expect(body).not.toContain('<b>Top</b>');
    expect(body).toContain('&lt;b&gt;Top&lt;/b&gt;');
    expect(body).toContain('O&#039;Brien &lt;script&gt;');
  });

  it('never prints an image that is not an image data URI', () => {
    const body = bodyOf(render({ assets: { logo: 'https://example.com/x.png', principalSignature: 'javascript:alert(1)' } }));
    expect(body).not.toContain('<img');
    expect(body).toContain('<div class="school">Al Haadi Academy</div>');
  });

  it('fills the blanks in custom wording', () => {
    const design = normalizeDesign({ title: 'Honour Roll', body: 'For {student} of grade {grade}, with {average}% at {school}.' });
    const body = bodyOf(render({ design }));
    expect(body).toContain('<div class="title">Honour Roll</div>');
    expect(body).toContain('For Alice Adams of grade 5, with 94.5% at Al Haadi Academy.');
  });

  it('sets a long name smaller', () => {
    const body = bodyOf(render({ students: [{ studentName: 'Muhammad Al-Husseini Abdulrahman', grade: '5', metric: 90 }] }));
    expect(body).toContain('<div class="student long">');
  });
});

describe('formatIssuedDate', () => {
  it("writes the date in the school's timezone", () => {
    // 03:00 UTC on the 17th is still the 16th in Toronto.
    const late = new Date('2026-12-17T03:00:00Z');
    expect(formatIssuedDate(late, 'long', 'America/Toronto')).toBe('December 16, 2026');
    expect(formatIssuedDate(late, 'dmy', 'America/Toronto')).toBe('16 December 2026');
    expect(formatIssuedDate(late, 'iso', 'America/Toronto')).toBe('2026-12-16');
  });

  it('still writes a date for an unknown timezone', () => {
    expect(formatIssuedDate(ISSUED, 'long', 'Not/AZone')).toMatch(/^December 1[67], 2026$/);
  });
});

describe('gradeLine', () => {
  it('names kindergarten and numbered grades', () => {
    expect(gradeLine('jk')).toBe('Junior Kindergarten');
    expect(gradeLine('8')).toBe('Grade 8');
    expect(gradeLine(null)).toBe('');
  });
});

describe('certificate design', () => {
  it('falls back to the default for anything outside the closed set', () => {
    const d = normalizeDesign({
      paper: 'poster',
      color: 'red; background:url(x)',
      accent: '#ABCDEF',
      frame: '<script>',
      lettering: 'comic',
      showGrade: 'yes',
      signers: [{ name: 'A'.repeat(200), title: 'Teacher', signature: 1 }, {}, {}],
    });
    expect(d.paper).toBe('letter');
    expect(d.color).toBe(DEFAULT_DESIGN.color);
    expect(d.accent).toBe('#abcdef');
    expect(d.frame).toBe('double');
    expect(d.lettering).toBe('classic');
    expect(d.showGrade).toBe(true);
    expect(d.signers).toHaveLength(2);
    expect(d.signers[0].name).toHaveLength(60);
    expect(d.signers[0].signature).toBe(false);
  });

  it('keeps a fixed date only when it is a real day', () => {
    expect(normalizeDesign({ dateFixed: '2027-06-18' }).dateFixed).toBe('2027-06-18');
    expect(normalizeDesign({ dateFixed: '2027-02-30' }).dateFixed).toBe('');
    expect(normalizeDesign({ dateFixed: 'June 18' }).dateFixed).toBe('');
    expect(normalizeDesign({ nameSize: 'huge' }).nameSize).toBe('medium');
    expect(normalizeDesign({}).dateLabel).toBe('Date');
  });

  it('ignores an unset paper choice', () => {
    expect(designFor('ALHAADIACADEMY', { paper: undefined }).paper).toBe('letter');
    expect(designFor('alhaadiacademy', { paper: 'a4' })).toMatchObject({ paper: 'a4', color: '#062f6e' });
  });
});
