jest.mock('../../../../services/reportEngine/data/common', () => ({
  loadSchool: jest.fn(),
  loadAssets: jest.fn(),
}));
jest.mock('../../../../services/reportEngine/render', () => ({
  inlineAssets: jest.fn(),
}));

const { loadSchool, loadAssets } = require('../../../../services/reportEngine/data/common');
const { inlineAssets } = require('../../../../services/reportEngine/render');
const { loadCertificateContext } = require('../../../../services/certificates/context');

const SIGNED = { logo: 'https://signed/logo', principalSignature: 'https://signed/sig', stamp: null, teacherSignature: null };
const INLINED = { logo: 'data:image/png;base64,AAAA', principalSignature: 'data:image/png;base64,BBBB', stamp: null };

beforeEach(() => {
  loadSchool.mockReset();
  loadAssets.mockReset().mockResolvedValue(SIGNED);
  inlineAssets.mockReset().mockResolvedValue({ assets: INLINED });
});

describe('loadCertificateContext', () => {
  it("reads the school's name, principal, timezone and images", async () => {
    loadSchool.mockResolvedValue({
      schoolId: 'school-1',
      timezone: 'America/Vancouver',
      info: { name: 'Al Haadi Academy', principal: 'Majida Saab' },
    });

    const ctx = await loadCertificateContext('ALHAADIACADEMY');

    expect(ctx.school).toEqual({ code: 'ALHAADIACADEMY', name: 'Al Haadi Academy', principal: 'Majida Saab', timezone: 'America/Vancouver' });
    expect(ctx.assets).toEqual(INLINED);
    expect(loadAssets.mock.calls[0][1]).toEqual({ schoolId: 'school-1', code: 'ALHAADIACADEMY' });
    // Only the three images a certificate uses are fetched.
    expect(Object.keys(inlineAssets.mock.calls[0][0].assets)).toEqual(['logo', 'principalSignature', 'stamp']);
  });

  it('uses a schools row the caller already read, without reading it again', async () => {
    const ctx = await loadCertificateContext('ALHAADIACADEMY', {
      schoolInfo: { school_id: 'school-1', name: ' Al Haadi Academy ', principal_name: null, timezone: null },
    });

    expect(loadSchool).not.toHaveBeenCalled();
    expect(ctx.school).toMatchObject({ name: 'Al Haadi Academy', principal: '', timezone: 'America/Toronto' });
  });

  it("falls back to the school's display name, never its code, when there is no schools row", async () => {
    // loadSchool answers with the code as the name when the row is missing.
    loadSchool.mockResolvedValue({ schoolId: null, timezone: 'America/Toronto', info: { name: 'ALHAADIACADEMY', principal: '' } });

    const ctx = await loadCertificateContext('ALHAADIACADEMY');

    expect(ctx.school.name).toBe('Al Haadi Academy');
  });

  it('still answers when the images cannot be loaded', async () => {
    loadSchool.mockResolvedValue({ schoolId: 'school-1', timezone: 'America/Toronto', info: { name: 'Test School', principal: '' } });
    loadAssets.mockRejectedValue(new Error('storage down'));

    const ctx = await loadCertificateContext('TESTSCHOOL');

    expect(ctx.assets).toEqual({ logo: null, principalSignature: null, stamp: null });
    expect(ctx.school.name).toBe('Test School');
  });
});
