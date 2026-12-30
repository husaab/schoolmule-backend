const {
  SCHOOLMULE_BRAND,
  schoolBrand,
  renderEmail,
  facts,
} = require('../../../templates/emailLayout');
const templates = require('../../../templates/emailTemplate');

describe('emailLayout', () => {
  describe('schoolBrand', () => {
    it('uses the hosted PNG logo for a school with one configured', () => {
      const brand = schoolBrand({ school_code: 'ALHAADIACADEMY', name: 'Al Haadi Academy' }, 'Fallback');
      expect(brand.name).toBe('Al Haadi Academy');
      expect(brand.logoUrl).toMatch(/^https?:\/\/.+\/email\/schools\/alhaadiacademy\.png$/);
      expect(brand.isSchool).toBe(true);
    });

    it('falls back to name only when the school has no logo or no info', () => {
      expect(schoolBrand({ school_code: 'NOLOGO', name: 'Test School' }).logoUrl).toBeNull();
      expect(schoolBrand(null, 'Test School')).toMatchObject({ name: 'Test School', logoUrl: null });
    });
  });

  describe('renderEmail', () => {
    it('renders a full document with the letterhead, heading and preheader', () => {
      const html = renderEmail({ brand: SCHOOLMULE_BRAND, heading: 'Hello', preheader: 'Preview text', content: '<p>Body</p>' });
      expect(html).toMatch(/^<!DOCTYPE html>/);
      expect(html).toContain('/email/schoolmule-mark.png');
      expect(html).toContain('>Hello</h1>');
      expect(html).toContain('Preview text');
      expect(html).toContain('<p>Body</p>');
    });

    it('shows "Sent with SchoolMule" only on school-branded emails', () => {
      const school = renderEmail({ brand: schoolBrand(null, 'Test School'), heading: 'H', content: '' });
      const platform = renderEmail({ brand: SCHOOLMULE_BRAND, heading: 'H', content: '' });
      expect(school).toContain('Sent with SchoolMule');
      expect(platform).not.toContain('Sent with SchoolMule');
    });

    it('escapes the heading, preheader and brand name', () => {
      const html = renderEmail({
        brand: schoolBrand(null, '<i>School</i>'),
        heading: '<script>x</script>',
        preheader: '"quoted"',
        content: '',
      });
      expect(html).not.toContain('<script>x</script>');
      expect(html).not.toContain('<i>School</i>');
      expect(html).toContain('&quot;quoted&quot;');
    });

    it('omits rows with empty values from facts tables', () => {
      const html = facts([['Student', 'Test Student'], ['Term', '']]);
      expect(html).toContain('Test Student');
      expect(html).not.toContain('>Term<');
    });
  });
});

describe('emailTemplate – every template uses the shared layout', () => {
  const school = { school_code: 'ALHAADIACADEMY', name: 'Al Haadi Academy', address: '1 Test Rd', phone: '555-0100', email: 'office@example.com' };
  const cases = {
    getVerificationEmailHTML: { name: 'Test User', url: 'https://example.com/v' },
    getConfirmedEmailHTML: { name: 'Test User' },
    getApprovalEmailHTML: { name: 'Test User' },
    getAdminNotifyEmailHTML: { new_user: 'testuser', school: 'ALHAADIACADEMY' },
    getDeclineEmailHTML: { name: 'Test User', school: 'ALHAADIACADEMY' },
    getResetEmailHTML: { name: 'there', url: 'https://example.com/r' },
    getInviteEmailHTML: { name: 'Test User', schoolName: 'Test School', invitedBy: 'Admin User', role: 'TEACHER', url: 'https://example.com/i' },
    getContactEmailHTML: { name: 'Test User', email: 'test@example.com', message: 'Line 1\nLine 2' },
    getTicketEmailHTML: { username: 'testuser', role: 'TEACHER', school: 'Test School', topic: "Something isn't working", description: 'Broken', contactEmail: 'test@example.com', accountEmail: 'account@example.com' },
    getConversationDigestEmailHTML: {
      recipientFirstName: 'Test', studentName: 'Test Student', className: 'Math', title: 'Quiz 1', contextLine: null,
      messages: [{ senderName: 'Test Teacher', body: 'Hi', sentAtLabel: 'Oct 7, 2:14 PM', attachmentCount: 0 }],
      link: 'https://example.com/m', schoolName: 'Al Haadi Academy', schoolInfo: school,
    },
    getFeedbackEmailHTML: { childName: 'Test Student', assessmentName: 'Quiz 1', courseName: 'Math', link: 'https://example.com/f' },
    getProgressReportEmailHTML: { studentName: 'Test Student', term: 'Term 1', schoolName: 'Al Haadi Academy', schoolInfo: school },
    getReportCardEmailHTML: { studentName: 'Test Student', term: 'Term 1', schoolName: 'Al Haadi Academy', schoolInfo: school },
    getCertificateEmailHTML: { studentName: 'Test Student', viewName: 'Honour Roll', schoolName: 'Al Haadi Academy', schoolInfo: school },
    getAssessmentPublishedEmailHTML: {
      studentName: 'Test Student', className: 'Grade 5 Math', schoolName: 'Al Haadi Academy', schoolInfo: school,
      portalUrl: 'https://example.com/p', batchComment: null,
      assessments: [{ name: 'Quiz 1', scoreLabel: '18 / 20', pctLabel: '90%', comment: '' }],
    },
    getGradesDigestEmailHTML: {
      studentName: 'Test Student', schoolName: 'Al Haadi Academy', schoolInfo: school, portalUrl: 'https://example.com/p',
      classes: [
        { className: 'English', assessments: [{ name: 'Spelling 4', group: 'Spelling', scoreLabel: '9/10', pctLabel: '90%', comment: null }], runningGradeLabel: '88% · based on 3 of 5' },
        { className: 'Math', assessments: [{ name: 'Quiz 2', group: 'Workbook Quiz', scoreLabel: '8.5/10', pctLabel: '85%', comment: null }], runningGradeLabel: null },
      ],
    },
  };

  it.each(Object.keys(cases))('%s renders a letterhead document without the old styling', (fn) => {
    const html = templates[fn](cases[fn]);
    expect(html).toMatch(/^<!DOCTYPE html>/);
    expect(html).not.toMatch(/#00ACC1/i);
    expect(html).not.toContain('School Mule Team');
  });

  it('parent emails lead with the school logo and contact details', () => {
    const html = templates.getAssessmentPublishedEmailHTML(cases.getAssessmentPublishedEmailHTML);
    expect(html).toContain('/email/schools/alhaadiacademy.png');
    expect(html).toContain('1 Test Rd');
    expect(html).toContain('One assessment in <strong>Grade 5 Math</strong> was graded');
  });

  it('one grades email can hold several classes, each with its own lines and current grade', () => {
    const html = templates.getGradesDigestEmailHTML(cases.getGradesDigestEmailHTML);
    expect(html).toContain('New grades for Test Student');
    expect(html).toContain('2 assessments in 2 classes were graded and shared with you.');
    expect(html).toContain('English');
    expect(html).toContain('Spelling 4');
    expect(html).toContain('90%');
    expect(html).toContain('Workbook Quiz');
    expect(html).toContain('Current grade in English: <strong>88% · based on 3 of 5</strong>');
    expect(html).not.toContain('Current grade in Math');
    expect(html).toContain('https://example.com/p');
    expect(html).toContain('/email/schools/alhaadiacademy.png');
  });

  it('escapes class and assessment names in the grades email', () => {
    const html = templates.getGradesDigestEmailHTML({
      ...cases.getGradesDigestEmailHTML,
      classes: [{ className: '<b>Art</b>', assessments: [{ name: '<i>Sketch</i>', group: '<u>Studio</u>', scoreLabel: '7/10', pctLabel: '70%', comment: null }], runningGradeLabel: null }],
    });
    expect(html).toContain('&lt;b&gt;Art&lt;/b&gt;');
    expect(html).toContain('&lt;i&gt;Sketch&lt;/i&gt;');
    expect(html).toContain('&lt;u&gt;Studio&lt;/u&gt;');
    expect(html).toContain('One assessment in <strong>&lt;b&gt;Art&lt;/b&gt;</strong> was graded and shared with you.');
  });

  describe('the new-grades rows', () => {
    const render = (assessments) => templates.getAssessmentPublishedEmailHTML({ ...cases.getAssessmentPublishedEmailHTML, assessments });

    it("show each item's own score under its category label", () => {
      const html = render([{ name: 'Spelling 4', group: 'Spelling', scoreLabel: '9.5/10', pctLabel: '95%', comment: null }]);
      expect(html).toContain('>Spelling</div>');
      expect(html).toContain('>Spelling 4</div>');
      expect(html).toContain('9.5/10');
      expect(html).toContain('>95%</div>');
    });

    it('show the assessment date under the name, and nothing when there is none', () => {
      const html = render([
        { name: 'Spelling 4', group: 'Spelling', dateLabel: 'Tue, Oct 13', scoreLabel: '9/10', pctLabel: '90%' },
        { name: 'Undated <quiz>', scoreLabel: '8/10', pctLabel: '80%' },
      ]);
      expect(html).toMatch(/>Spelling 4<\/div>\s*<div[^>]*>Tue, Oct 13<\/div>/);
      expect(html).toMatch(/>Undated &lt;quiz&gt;<\/div>\s*<\/td>/);
    });

    it('add "Speak to <teacher> about this" beside View in Parent Portal when the sender gives one', () => {
      const url = 'https://example.com/parent/messages?tab=conversations&ask=s1&askClass=c1&askAssessment=a1';
      const rows = [{ name: 'Quiz 1', scoreLabel: '9/10', pctLabel: '90%' }];
      const html = templates.getAssessmentPublishedEmailHTML({ ...cases.getAssessmentPublishedEmailHTML, assessments: rows, speak: { label: 'Speak to <Sara Clarke> about this', url } });
      expect(html).toContain('href="https://example.com/p"');
      expect(html).toContain('href="https://example.com/parent/messages?tab=conversations&amp;ask=s1&amp;askClass=c1&amp;askAssessment=a1"');
      expect(html).toContain('>Speak to &lt;Sara Clarke&gt; about this</a>');
      // Side by side, wrapping on a phone.
      expect(html.match(/display:inline-block;vertical-align:top/g)).toHaveLength(2);
      expect(render(rows)).not.toContain('Speak to');
    });

    it('give an address with no account "Create your account", with "Speak to" beside it going to the same signup', () => {
      const setupUrl = 'https://example.com/signup/alhaadiacademy/parent?email=a%40b.test';
      const html = templates.getAssessmentPublishedEmailHTML({
        ...cases.getAssessmentPublishedEmailHTML,
        speak: { label: 'Speak to Sara Clarke about this', url: setupUrl },
        setupUrl,
      });
      expect(html.match(/href="https:\/\/example\.com\/signup\/alhaadiacademy\/parent\?email=a%40b\.test"/g)).toHaveLength(2);
      expect(html).toContain('>Create your account</a>');
      expect(html).toContain('>Speak to Sara Clarke about this</a>');
      expect(html).toContain("You don't have a SchoolMule account yet");
      expect(html).not.toContain('View in Parent Portal');
      // Without a Speak button (a past-term class), the one Create button stands alone.
      const alone = templates.getAssessmentPublishedEmailHTML({ ...cases.getAssessmentPublishedEmailHTML, setupUrl });
      expect(alone).toContain('>Create your account</a>');
      expect(alone).not.toContain('Speak to');
    });

    describe('modified marks', () => {
      const EXPLAINER = "Modified means Adam wrote a different version of this assessment, set by the teacher. The mark shows how Adam did on that version, so it can&#039;t be compared directly to the class&#039;s test.";
      const row = (extra = {}) => ({ name: 'Fractions Test', scoreLabel: '36/50', pctLabel: '72%', modified: true, modifiedLabel: 'Earlier grade level skills', ...extra });
      const email = (assessments, extra = {}) => templates.getAssessmentPublishedEmailHTML({
        ...cases.getAssessmentPublishedEmailHTML, studentName: 'Adam Test', assessments, runningGradeLabel: '78% · based on 3 assessments', ...extra,
      });

      it('name the label on the row', () => {
        expect(email([row()])).toContain('Modified assessment · Earlier grade level skills');
      });

      it('stand alone with no label', () => {
        const html = email([row({ modifiedLabel: null })]);
        expect(html).toContain('>Modified assessment</div>');
      });

      it('explain the word once, however many rows have it', () => {
        const html = email([row(), row({ name: 'Second Test' })]);
        expect(html.split(EXPLAINER)).toHaveLength(2);
      });

      it('say so beside the current grade', () => {
        expect(email([row()], { modifiedCount: 1 })).toContain('</strong>, including 1 modified assessment. Work that has not been graded');
        expect(email([row()], { modifiedCount: 2 })).toContain('</strong>, including 2 modified assessments. Work that has not been graded');
      });

      it('explain the word when only the current grade includes one', () => {
        const html = email([row({ modified: false, modifiedLabel: null })], { modifiedCount: 1 });
        expect(html).toContain(EXPLAINER);
      });

      it('print nothing without one', () => {
        const html = email([row({ modified: false, modifiedLabel: null })]);
        expect(html).not.toContain('Modified');
        expect(html).not.toContain('modified');
      });

      it('print a hostile label as text', () => {
        const html = email([row({ modifiedLabel: '<b>Grade 3 & "up"</b>' })]);
        expect(html).not.toContain('<b>Grade 3');
        expect(html).toContain('&lt;b&gt;Grade 3 &amp; &quot;up&quot;&lt;/b&gt;');
      });

      it('work in the digest of several classes', () => {
        const html = templates.getGradesDigestEmailHTML({
          ...cases.getGradesDigestEmailHTML,
          studentName: 'Adam Test',
          classes: [{ className: 'Math 5', assessments: [row()], runningGradeLabel: '78%', modifiedCount: 1 }],
        });
        expect(html).toContain('Modified assessment · Earlier grade level skills');
        expect(html).toContain('including 1 modified assessment');
        expect(html).toContain(EXPLAINER);
      });
    });

    it('colour missing work rose', () => {
      const html = render([{ name: 'Reading Log', scoreLabel: 'Missing', pctLabel: '0%', isMissing: true }]);
      expect(html).toMatch(/color:#be123c;">Missing</);
      expect(html).toMatch(/color:#be123c;">0%</);
    });
  });

  it('account emails resolve a school code to its display name', () => {
    expect(templates.getDeclineEmailHTML(cases.getDeclineEmailHTML)).toContain('Al Haadi Academy');
  });

  it('escapes the certificate message, which used to be interpolated raw', () => {
    const html = templates.getCertificateEmailHTML({ ...cases.getCertificateEmailHTML, customMessage: '<img src=x onerror=alert(1)>' });
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img src=x');
  });
});
