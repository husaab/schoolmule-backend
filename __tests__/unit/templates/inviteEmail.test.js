const { coBrand, schoolBrand, emailLogoFor } = require('../../../templates/emailLayout');
const { getInviteEmailHTML, inviteSubject } = require('../../../templates/emailTemplate');

// Synthetic school and people only.
const greenhill = {
  school_code: 'GREENHILLISLAMICSCHOOL', name: 'Greenhill Islamic School',
  address: '1 Test Rd', phone: '555-0100', email: 'office@example.com',
};

describe('invite email', () => {
  const base = {
    name: 'Test', schoolName: 'Greenhill Islamic School', schoolInfo: greenhill,
    invitedBy: 'Mrs. Test Principal', role: 'TEACHER', url: 'https://example.com/reset-password?token=t&invite=1',
    email: 'teacher@example.com',
  };

  it('subject names the school and the role', () => {
    expect(inviteSubject({ schoolName: 'Greenhill Islamic School', role: 'TEACHER' }))
      .toBe("You're invited to join Greenhill Islamic School as a teacher");
    expect(inviteSubject({ schoolName: 'Greenhill Islamic School', role: 'ADMIN' }))
      .toBe("You're invited to join Greenhill Islamic School as an administrator");
  });

  it('is co-branded: the school logo and name beside the SchoolMule mark', () => {
    const html = getInviteEmailHTML(base);
    expect(html).toContain('/email/schools/greenhillislamicschool.png');
    expect(html).toContain('/email/schoolmule-mark.png');
    expect(html).toContain('&times;');
    expect(html).not.toContain('Sent with SchoolMule');
    expect(html).toContain('You&#039;re invited to join Greenhill Islamic School');
  });

  it('names the inviter and the role, links the button and offers Google', () => {
    const html = getInviteEmailHTML(base);
    expect(html).toContain('Mrs. Test Principal invited you to join <strong>Greenhill Islamic School</strong> on SchoolMule as <strong>a teacher</strong>.');
    expect(html).toContain('Set up my account');
    expect(html).toContain('https://example.com/reset-password?token=t&amp;invite=1');
    expect(html).toContain('If teacher@example.com is a Google account');
    expect(html).toContain('ask your school office to resend it');
    expect(html).not.toContain('As an administrator');
  });

  it('an administrator invited by SchoolMule can invite teachers and other administrators, and replies to SchoolMule', () => {
    const html = getInviteEmailHTML({ ...base, role: 'ADMIN', invitedBy: null, fromPlatform: true });
    expect(html).toContain('SchoolMule invited you to join');
    expect(html).toContain('<strong>an administrator</strong>');
    expect(html).toContain('As an administrator, you can invite your teachers and other administrators!');
    expect(html).not.toContain('first administrator');
    expect(html).toContain('reply to this email and SchoolMule will send a new one');
    expect(html).not.toContain('classes and terms');
  });

  it('an administrator invited by a colleague is told the same', () => {
    const html = getInviteEmailHTML({ ...base, role: 'ADMIN' });
    expect(html).toContain('Mrs. Test Principal invited you to join');
    expect(html).toContain('As an administrator, you can invite your teachers and other administrators!');
  });

  it('escapes names', () => {
    const html = getInviteEmailHTML({ ...base, name: '<b>x</b>', invitedBy: '<i>y</i>' });
    expect(html).not.toContain('<b>x</b>');
    expect(html).not.toContain('<i>y</i>');
  });
});

describe('school email logos', () => {
  const OLD = process.env.SUPABASE_URL;
  beforeEach(() => { process.env.SUPABASE_URL = 'https://store.example.co'; });
  afterAll(() => { process.env.SUPABASE_URL = OLD; });

  it('an uploaded logo wins over the built-in file, versioned by the last change', () => {
    const logo = emailLogoFor({
      ...greenhill, logo_email_path: 'GREENHILLISLAMICSCHOOL/brand/logo-email.png', last_updated_at: '2026-12-02T10:00:00Z',
    });
    expect(logo).toEqual({
      url: `https://store.example.co/storage/v1/object/public/school-assets/GREENHILLISLAMICSCHOOL/brand/logo-email.png?v=${Date.parse("2026-12-02T10:00:00Z") / 1000}`,
      width: 40, height: 40,
    });
  });

  it('keeps Al Haadi at its own size and Greenhill square', () => {
    expect(schoolBrand({ school_code: 'ALHAADIACADEMY', name: 'A' })).toMatchObject({ logoWidth: 33, logoHeight: 40 });
    expect(schoolBrand(greenhill)).toMatchObject({ logoWidth: 40, logoHeight: 40 });
  });

  it('a school with neither shows its name only, co-branded too', () => {
    const brand = coBrand({ school_code: 'NEWSCHOOL', name: 'New School' });
    expect(brand).toMatchObject({ name: 'New School', logoUrl: null, coBrand: true, isSchool: true });
  });
});
