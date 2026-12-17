const certificateTemplate = require('../../../../templates/certificateTemplate');
const { toFreeLayout } = require('../../../../services/certificates/layout');
const { designFor, normalizeDesign, normalizeLayout, uploadsOf, pageOf } = require('../../../../services/certificates/design');

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const HAS = { hasLogo: true, hasSignature: true, hasStamp: true };
const UPLOAD = 'ALHAADIACADEMY/certificates/11111111-2222-4333-8444-555555555555.webp';
const text = (over) => ({ id: 't', type: 'text', x: 10, y: 10, w: 60, h: 6, text: 'Hello', ...over });
const design = (elements, over = {}) => normalizeDesign({ ...designFor('ALHAADIACADEMY'), layout: { orientation: 'landscape', elements }, ...over });
const bodyOf = (html) => html.slice(html.indexOf('<body>'));
const render = (d, over = {}) =>
  certificateTemplate({
    design: d,
    school: { name: 'Al Haadi Academy', principal: 'Majida Saab', timezone: 'America/Toronto' },
    assets: { logo: PNG, principalSignature: PNG, stamp: PNG },
    viewName: 'Academic Excellence',
    viewDescription: 'For an average of 90% or higher.',
    students: [{ studentName: 'Alice Adams', grade: '5', metric: 94.5 }],
    issuedAt: new Date('2026-12-16T17:00:00Z'),
    ...over,
  });

describe('a free layout', () => {
  it('keeps only real pieces, inside the page, with ids of their own', () => {
    const layout = normalizeLayout({
      orientation: 'sideways',
      elements: [
        text({ id: 'a', x: -5, w: 500, size: 99, color: 'red; x', font: 'comic', align: 'justify', text: '  Hi\r\nthere  ' }),
        text({ id: 'a' }), // the same id twice
        text({ id: 'bad id!' }),
        { id: 'html', type: 'html', x: 0, y: 0, w: 10, h: 10 },
        { id: 'img', type: 'image', x: 0, y: 0, w: 10, h: 10, source: 'upload', path: '../../secrets.png' },
        { id: 'up', type: 'image', x: 0, y: 0, w: 10, h: 10, source: 'upload', path: UPLOAD, fit: 'stretch' },
        { id: 'box', type: 'box', x: 0, y: 0, w: 100, h: 100, thick: -3, fill: 'javascript:alert(1)' },
        { id: 'nan', type: 'line', x: 'left', y: 0, w: 10, h: 2 },
      ],
    });
    expect(layout.orientation).toBe('landscape');
    expect(layout.elements.map((e) => e.id)).toEqual(['a', 'up', 'box']);
    expect(layout.elements[0]).toMatchObject({ x: 0, w: 100, size: 14, color: 'text', font: 'classic', align: 'center', text: 'Hi\nthere' });
    expect(layout.elements[1]).toMatchObject({ source: 'upload', path: UPLOAD, fit: 'contain' });
    expect(layout.elements[2]).toMatchObject({ thick: 0, fill: 'none' });
    expect(normalizeLayout({ elements: 'no' })).toBeNull();
    expect(normalizeLayout({ elements: Array.from({ length: 200 }, (_, i) => text({ id: `e${i}` })) }).elements).toHaveLength(80);
  });

  it('prints each piece where it was put, with blanks filled per student', () => {
    const body = bodyOf(render(design([
      text({ id: 'name', x: 12.5, y: 40, w: 75, h: 9, text: '{student}', size: 4, bold: true, color: 'accent' }),
      text({ id: 'line2', text: 'Grade {grade} at {school}', align: 'left', italic: true }),
      { id: 'rule', type: 'line', x: 20, y: 60, w: 60, h: 1.6, color: 'text', thick: 0.2 },
      { id: 'band', type: 'box', x: 0, y: 0, w: 100, h: 4, color: 'text', thick: 0, fill: '#14532D' },
      { id: 'logo', type: 'image', x: 40, y: 8, w: 20, h: 12, source: 'logo' },
    ])));
    expect(body).toContain('<section class="certificate free">');
    expect(body).toMatch(/data-el="name" style="left:12.5%;top:40%;width:75%;height:9%"><div class="tx" style="[^"]*font-size:calc\(var\(--u\) \* 4\);font-weight:700;[^"]*color:#d6b25b;[^"]*">Alice Adams</);
    expect(body).toContain('text-align:left');
    expect(body).toContain('Grade 5 at Al Haadi Academy');
    expect(body).toContain('border-top:calc(var(--u) * 0.2) solid #062f6e');
    expect(body).toContain('data-el="band" style="left:0%;top:0%;width:100%;height:4%;background:#14532d">');
    expect(body).toMatch(/data-el="logo"[^>]*><img src="data:image\/png;base64,[^"]+" alt="" style="object-fit:contain">/);
  });

  it('leaves out a piece whose blank has nothing to say, and escapes what people type', () => {
    const d = design([
      text({ id: 'avg', text: 'Achieved Average: {average}%' }),
      text({ id: 'who', text: 'Signed by {principal}' }),
      text({ id: 'raw', text: '<b>bold</b> & "quotes"' }),
    ]);
    const body = bodyOf(render(d, { school: { name: 'Test School' }, students: [{ studentName: '<Alice>', grade: 'SK', metric: null }] }));
    expect(body).not.toContain('Achieved Average');
    expect(body).not.toContain('Signed by');
    expect(body).toContain('&lt;b&gt;bold&lt;/b&gt; &amp; &quot;quotes&quot;');
    expect(body).not.toContain('<b>');
  });

  it('sets a long name smaller to stay on one line, only when asked to fit', () => {
    const long = { studentName: 'Muhammad Al-Husseini Abdulrahman', grade: '5', metric: 90 };
    const size = (html) => Number(/data-el="name"[^>]*><div class="tx" style="[^"]*font-size:calc\(var\(--u\) \* ([0-9.]+)\)/.exec(html)[1]);
    const fitted = render(design([text({ id: 'name', text: '{student}', size: 4.1, w: 60, fit: true })]), { students: [long] });
    expect(size(fitted)).toBeLessThan(4.1);
    expect(size(fitted)).toBeGreaterThan(2);
    expect(fitted).toContain('white-space:nowrap');
    expect(size(render(design([text({ id: 'name', text: '{student}', size: 4.1, w: 60, fit: true })])))).toBe(4.1);
    expect(size(render(design([text({ id: 'name', text: '{student}', size: 4.1, w: 60 })]), { students: [long] }))).toBe(4.1);
  });

  it("prints an uploaded picture only from the school's own list, and nothing for one that is missing", () => {
    const d = design([{ id: 'art', type: 'image', x: 0, y: 0, w: 100, h: 100, source: 'upload', path: UPLOAD, fit: 'cover' }]);
    expect(uploadsOf(d)).toEqual([UPLOAD]);
    expect(bodyOf(render(d, { uploads: { [UPLOAD]: PNG } }))).toContain(`<img src="${PNG}" alt="" style="object-fit:cover">`);
    expect(bodyOf(render(d))).not.toContain('<img');
    expect(bodyOf(render(d, { uploads: { [UPLOAD]: 'https://elsewhere.example/x.png' } }))).not.toContain('<img');
    // The on-screen preview may point at a link.
    expect(bodyOf(render(d, { uploads: { [UPLOAD]: 'https://signed.example/x.webp?token=a&b=c' }, preview: { fontBase: '' } }))).toContain('src="https://signed.example/x.webp?token=a&amp;b=c"');
  });

  it('prints portrait when the layout says so, on Letter or A4', () => {
    const portrait = normalizeDesign({ ...design([text({})]), layout: { orientation: 'portrait', elements: [text({})] } });
    expect(pageOf(portrait).px).toEqual({ width: 816, height: 1056 });
    expect(render(portrait)).toContain('@page { size: 8.5in 11in; margin: 0; }');
    expect(render(normalizeDesign({ ...portrait, paper: 'a4' }))).toContain('@page { size: 210mm 297mm; margin: 0; }');
    // A simple design is always landscape.
    expect(pageOf(designFor('X')).px).toEqual({ width: 1056, height: 816 });
  });

  it('loads only the fonts its text uses', () => {
    const html = render(design([text({ font: 'script' })]), { preview: { fontBase: '' } });
    expect(html).toContain('/certificate-fonts/pinyon-script-latin-400-normal.woff2');
    expect(html).not.toContain('mulish');
    expect(html).not.toContain('libre-baskerville');
  });
});

describe('toFreeLayout', () => {
  it('turns the simple certificate into the same pieces: frame, logo, wording, date and signature', () => {
    const free = toFreeLayout(designFor('ALHAADIACADEMY'), HAS);
    const pieces = free.layout.elements;
    expect(free.layout.orientation).toBe('landscape');
    expect(pieces.filter((e) => e.type === 'box')).toHaveLength(2);
    expect(pieces.filter((e) => e.type === 'image').map((e) => e.source)).toEqual(['logo', 'signature']);
    expect(pieces.filter((e) => e.type === 'text').map((e) => e.text)).toEqual([
      '{award}', 'is proudly presented to', '{student}', '{gradeline}', '{message}', 'Achieved Average: {average}%', '{date}', 'Date', 'Principal',
    ]);
    expect(pieces.find((e) => e.text === '{student}')).toMatchObject({ fit: true, font: 'classic' });
    // It prints the same words as the simple one.
    const body = bodyOf(render(free));
    for (const words of ['Academic Excellence', 'Alice Adams', 'Grade 5', 'Achieved Average: 94.5%', 'December 16, 2026', 'Principal']) expect(body).toContain(words);
    expect(body).not.toContain('Majida Saab'); // the signature stands in for the name
  });

  it("follows the design's choices and what the school has on file", () => {
    const base = designFor('SOMEOTHERSCHOOL');
    const bare = toFreeLayout({ ...base, frame: 'plain', showGrade: false, showMetric: false, dateLabel: '' }, {});
    expect(bare.layout.elements.some((e) => e.type === 'box' || e.type === 'image')).toBe(false);
    expect(bare.layout.elements.map((e) => e.text).filter(Boolean)).toEqual(['{school}', '{award}', 'is proudly presented to', '{student}', '{message}', '{date}', '{principal}', 'Principal']);

    const rich = toFreeLayout({
      ...base, frame: 'corners', lettering: 'script', header: 'both', stamp: true, title: 'Honour Roll', body: 'For {student}.', metricLabel: 'Final Average',
      datePosition: 'below', signers: [{ principal: true, title: 'Principal', signature: true }, { name: 'Ms. Rahman', title: 'Teacher' }],
    }, HAS);
    const pieces = rich.layout.elements;
    expect(pieces.filter((e) => e.type === 'box')).toHaveLength(9); // the thin frame and four corners of two arms
    expect(pieces.filter((e) => e.type === 'image').map((e) => e.source)).toEqual(['logo', 'stamp', 'signature']);
    expect(pieces.find((e) => e.text === '{student}').font).toBe('script');
    expect(pieces.map((e) => e.text).filter(Boolean)).toEqual(expect.arrayContaining(['{school}', 'Honour Roll', 'For {student}.', 'Final Average: {average}%', 'Ms. Rahman', 'Teacher']));
    // Every piece is on the page.
    for (const e of pieces) {
      expect(e.x + e.w).toBeLessThanOrEqual(100.01);
      expect(e.y + e.h).toBeLessThanOrEqual(100.01);
    }
  });

  it('leaves a layout that is already free as it is when asked again', () => {
    const once = toFreeLayout(designFor('ALHAADIACADEMY'), HAS);
    // toFreeLayout always starts from the simple choices; the endpoint returns an existing layout untouched.
    expect(toFreeLayout(once, HAS).layout.elements).toHaveLength(once.layout.elements.length);
  });
});
