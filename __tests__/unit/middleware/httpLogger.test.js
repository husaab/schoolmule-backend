// The request log never keeps a free timetable's share token: the link is the
// only key to a shared timetable, and only its hash is stored anywhere else.

const { redactUrl } = require('../../../middleware/httpLogger');

describe('redactUrl', () => {
  const token = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';

  it('hides the token of a shared timetable and of its download', () => {
    expect(redactUrl(`/api/timetable/share/${token}`)).toBe('/api/timetable/share/[token]');
    expect(redactUrl(`/api/timetable/share/${token}/export?format=pdf&view=class`))
      .toBe('/api/timetable/share/[token]/export?format=pdf&view=class');
    // Inside the timetable router the path has no /api/timetable.
    expect(redactUrl(`/share/${token}/export`)).toBe('/share/[token]/export');
  });

  it('leaves every other address alone', () => {
    for (const url of ['/api/timetable/workspace/schedules/abc/share', '/api/health', '/api/classes?x=1', undefined]) {
      expect(redactUrl(url)).toBe(url);
    }
  });
});
