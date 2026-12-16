jest.mock('../../../../services/certificates/context', () => ({
  loadCertificateContext: jest.fn().mockResolvedValue({
    school: { code: 'ALHAADIACADEMY', name: 'Al Haadi Academy', principal: 'Majida Saab', timezone: 'America/Toronto' },
    assets: { logo: null, principalSignature: null, stamp: null },
  }),
}));

const db = require('../../../../config/database');
const q = require('../../../../queries/certificateTemplates.queries');
const { resolveDesign, certificateSetup } = require('../../../../services/certificates/templates');
const { DEFAULT_DESIGN } = require('../../../../services/certificates/design');

const SCHOOL = 'ALHAADIACADEMY';
const PICKED = '11111111-1111-4111-8111-111111111111';
const OF_VIEW = '22222222-2222-4222-8222-222222222222';
const row = (id, name, design) => ({ template_id: id, school: SCHOOL, name, design, is_default: false });

/** Answer each query from a table of saved templates, as the real ones would. */
function withTemplates({ byId = {}, schoolDefault = null } = {}) {
  db.query.mockImplementation((sql, params) => {
    if (sql === q.selectTemplate) return Promise.resolve({ rows: byId[params[0]] ? [byId[params[0]]] : [] });
    if (sql === q.selectDefaultTemplate) return Promise.resolve({ rows: schoolDefault ? [schoolDefault] : [] });
    return Promise.resolve({ rows: [] });
  });
}

afterEach(() => db.query.mockReset());

describe('resolveDesign', () => {
  it('prints with the template picked for this print before the view\'s or the default', async () => {
    withTemplates({
      byId: { [PICKED]: row(PICKED, 'Picked', { frame: 'band' }), [OF_VIEW]: row(OF_VIEW, 'Of the view', { frame: 'corners' }) },
      schoolDefault: row('d', 'Default', { frame: 'plain' }),
    });
    const { design, template } = await resolveDesign({ school: SCHOOL, templateId: PICKED, viewTemplateId: OF_VIEW });
    expect(design.frame).toBe('band');
    expect(template).toEqual({ templateId: PICKED, name: 'Picked' });
  });

  it("falls to the view's template, then the school's default", async () => {
    withTemplates({ byId: { [OF_VIEW]: row(OF_VIEW, 'Of the view', { frame: 'corners' }) }, schoolDefault: row('d', 'Default', { frame: 'plain' }) });
    expect((await resolveDesign({ school: SCHOOL, viewTemplateId: OF_VIEW })).design.frame).toBe('corners');
    // A picked template that is gone (or another school's) is skipped like a missing one.
    expect((await resolveDesign({ school: SCHOOL, templateId: PICKED })).template.name).toBe('Default');
    expect((await resolveDesign({ school: SCHOOL, templateId: 'not-a-uuid' })).design.frame).toBe('plain');
  });

  it("skips the view's template when this print asks for the school's default", async () => {
    withTemplates({ byId: { [OF_VIEW]: row(OF_VIEW, 'Of the view', { frame: 'corners' }) }, schoolDefault: row('d', 'Default', { frame: 'plain' }) });
    expect((await resolveDesign({ school: SCHOOL, templateId: 'default', viewTemplateId: OF_VIEW })).template.name).toBe('Default');
    withTemplates({ byId: { [OF_VIEW]: row(OF_VIEW, 'Of the view', { frame: 'corners' }) } });
    expect((await resolveDesign({ school: SCHOOL, templateId: 'default', viewTemplateId: OF_VIEW })).template).toBeNull();
  });

  it('prints the built-in design when the school has no template', async () => {
    withTemplates();
    const alHaadi = await resolveDesign({ school: SCHOOL });
    expect(alHaadi.template).toBeNull();
    expect(alHaadi.design.color).toBe('#062f6e');
    expect((await resolveDesign({ school: 'SOMEOTHERSCHOOL' })).design.color).toBe(DEFAULT_DESIGN.color);
  });

  it("lets this print's paper choice win over the template's", async () => {
    withTemplates({ schoolDefault: row('d', 'Default', { paper: 'a4' }) });
    expect((await resolveDesign({ school: SCHOOL })).design.paper).toBe('a4');
    expect((await resolveDesign({ school: SCHOOL, paper: 'letter' })).design.paper).toBe('letter');
    expect((await resolveDesign({ school: SCHOOL, paper: 'poster' })).design.paper).toBe('a4');
  });

  it('still answers with the built-in design when templates cannot be read', async () => {
    db.query.mockRejectedValue(new Error('relation "certificate_templates" does not exist'));
    const { design, template } = await resolveDesign({ school: SCHOOL, templateId: PICKED });
    expect(template).toBeNull();
    expect(design.color).toBe('#062f6e');
  });
});

describe('certificateSetup', () => {
  it("joins the school's details with the design of the view's template", async () => {
    withTemplates({ byId: { [OF_VIEW]: row(OF_VIEW, 'Of the view', { lettering: 'script' }) } });
    const setup = await certificateSetup({ school: SCHOOL, certificate_template_id: OF_VIEW });
    expect(setup.school.name).toBe('Al Haadi Academy');
    expect(setup.design.lettering).toBe('script');
    expect(setup.template.name).toBe('Of the view');
    expect(setup.issuedAt).toBeInstanceOf(Date);
  });
});
