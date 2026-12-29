// Unit: what happens to uploaded files before the reader sees them. Text PDFs
// are read here; scanned PDFs and photos become file and image inputs for the
// model. Nothing is ever written to disk or storage.

const fs = require('fs');
const supabase = require('../../../../config/supabaseClient');
const logger = require('../../../../logger');
const { prepareUploads } = require('../../../../services/timetable/files/prepareUploads');
const { UploadError } = require('../../../../services/timetable/ai/errors');
const LIMITS = require('../../../../config/timetableLimits');
const { textPdf, pagesPdf, scannedPdf, png, jpeg, heic, corruptPdf, bombPdf, upload } = require('./fileFixtures');

const refusal = async (files) => {
  try {
    await prepareUploads(files);
  } catch (err) {
    return err;
  }
  throw new Error('expected a refusal');
};

describe('prepareUploads', () => {
  it('needs nothing for no files', async () => {
    expect(await prepareUploads([])).toEqual({ texts: [], parts: [], truncated: false });
    expect(await prepareUploads(undefined)).toEqual({ texts: [], parts: [], truncated: false });
  });

  it('reads a text PDF here, page by page, and sends no file to the model', async () => {
    const pdf = await textPdf([
      'Grade 4 has Math 5 times a week and English 6 times a week with Ms. Lee.',
      'Mr. Park teaches Science to Grade 4 three times a week. He does not work on Fridays at all. Gym is twice a week in the gym with Mr. Park. Recess is at 10:00 for fifteen minutes.',
    ]);
    const out = await prepareUploads([upload('timetable-2025.pdf', pdf, 'application/pdf')]);
    expect(out.parts).toEqual([]);
    // The real name is kept for the rule's source; the prompt only ever sees the label.
    expect(out.texts.map((t) => [t.file, t.label, t.page])).toEqual([['timetable-2025.pdf', 'file-1', 1], ['timetable-2025.pdf', 'file-1', 2]]);
    expect(out.texts[0].text).toContain('Grade 4 has Math 5 times a week');
    expect(out.truncated).toBe(false);
  });

  it('sends a scanned PDF (under 200 characters of text) to the model as a file', async () => {
    const pdf = await scannedPdf();
    const out = await prepareUploads([upload('scan.pdf', pdf, 'application/pdf')]);
    expect(out.texts).toEqual([]);
    // Each file part comes after a line that labels it; the person's file name never reaches the model.
    expect(out.parts.map((p) => p.type)).toEqual(['text', 'file']);
    expect(out.parts[0].text).toBe('file-1 (a scanned PDF):');
    expect(out.parts[1].file.filename).toBe('file-1.pdf');
    expect(JSON.stringify(out.parts)).not.toContain('scan.pdf');
    expect(out.parts[1].file.file_data).toBe(`data:application/pdf;base64,${pdf.toString('base64')}`);
  });

  it('sends a photo to the model as an image, re-encoded without its metadata', async () => {
    const out = await prepareUploads([upload('week.png', await png(), 'image/png')]);
    expect(out.texts).toEqual([]);
    expect(out.parts.map((p) => p.type)).toEqual(['text', 'image_url']);
    expect(out.parts[0].text).toBe('file-1 (a photo):');
    expect(JSON.stringify(out.parts)).not.toContain('week.png');
    expect(out.parts[1].image_url.url).toMatch(/^data:image\/jpeg;base64,/);
    expect(out.parts[1].image_url.detail).toBe('high');
  });

  it('goes by the bytes, not the name or the declared type', async () => {
    const out = await prepareUploads([upload('looks-like.pdf', await jpeg(), 'application/pdf')]);
    expect(out.parts.map((p) => p.type)).toEqual(['text', 'image_url']);
    const err = await refusal([upload('notes.png', Buffer.from('just some words, not a picture'), 'image/png')]);
    expect(err).toBeInstanceOf(UploadError);
    expect(err.status).toBe(400);
    expect(err.message).toBe('Add PDFs or photos (JPEG, PNG, HEIC or WebP).');
  });

  it('refuses a fourth file', async () => {
    const pdf = await textPdf(['One']);
    const files = [1, 2, 3, 4].map((n) => upload(`f${n}.pdf`, pdf, 'application/pdf'));
    const err = await refusal(files);
    expect(err).toBeInstanceOf(UploadError);
    expect(err.message).toBe('Add up to 3 files.');
    expect(err.status).toBe(400);
  });

  it('refuses a PDF with more than 10 pages', async () => {
    const err = await refusal([upload('long.pdf', await pagesPdf(LIMITS.MAX_PDF_PAGES + 1), 'application/pdf')]);
    expect(err.message).toBe('Up to 10 pages per PDF.');
  });

  it('accepts a PDF of exactly 10 pages', async () => {
    const out = await prepareUploads([upload('ten.pdf', await pagesPdf(10), 'application/pdf')]);
    expect(out.texts.length + out.parts.length).toBeGreaterThan(0);
  });

  it('refuses an empty or unreadable file', async () => {
    expect((await refusal([upload('empty.pdf', Buffer.alloc(0), 'application/pdf')])).message).toBe("This file is empty or can't be read.");
    expect((await refusal([upload('broken.pdf', corruptPdf(), 'application/pdf')])).message).toBe("This file is empty or can't be read.");
    const brokenPng = Buffer.concat([(await png()).subarray(0, 40)]);
    expect((await refusal([upload('broken.png', brokenPng, 'image/png')])).message).toBe("This file is empty or can't be read.");
  });

  it('numbers files in the order they came', async () => {
    const out = await prepareUploads([
      upload('IMG_1.png', await png(), 'image/png'),
      upload('scan.pdf', await scannedPdf(), 'application/pdf'),
    ]);
    expect(out.parts.filter((p) => p.type === 'text').map((p) => p.text)).toEqual(['file-1 (a photo):', 'file-2 (a scanned PDF):']);
  });

  it('refuses a PDF that opens up to more than 50 MB', async () => {
    const err = await refusal([upload('bomb.pdf', await bombPdf(60), 'application/pdf')]);
    expect(err).toBeInstanceOf(UploadError);
    expect(err.message).toBe('This PDF is too big to read once opened. Try a smaller PDF or a photo of the page.');
  });

  it('logs why a file could not be read, without its name or contents', async () => {
    const warn = jest.spyOn(logger, 'warn');
    await refusal([upload('secret-staff-list.pdf', corruptPdf(), 'application/pdf')]);
    await refusal([upload('my-photo.png', (await png()).subarray(0, 40), 'image/png')]);
    const lines = warn.mock.calls.filter(([obj]) => obj && obj.kind);
    expect(lines.map(([obj]) => obj.kind)).toEqual(['pdf', 'png']);
    for (const [obj] of lines) expect(typeof obj.err).toBe('string');
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret-staff-list|my-photo|this is not really a pdf/);
    warn.mockRestore();
  });

  it('refuses a photo when it cannot be re-encoded here, rather than send it with its metadata', async () => {
    let isolated;
    jest.isolateModules(() => {
      jest.doMock('sharp', () => {
        throw new Error('sharp is not installed');
      });
      isolated = require('../../../../services/timetable/files/prepareUploads');
    });
    let err = null;
    try {
      await isolated.prepareUploads([upload('week.jpg', await jpeg(), 'image/jpeg')]);
    } catch (e) {
      err = e;
    }
    jest.dontMock('sharp');
    expect(err && err.message).toBe("This photo can't be read. Try a JPEG or PNG.");
    expect(err.status).toBe(400);
  });

  it('refuses a file over 10 MB', async () => {
    const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(LIMITS.MAX_FILE_BYTES)]);
    const err = await refusal([upload('big.pdf', big, 'application/pdf')]);
    expect(err.message).toBe('Each file can be up to 10 MB.');
  });

  it('recognises a HEIC photo and says plainly when it cannot be converted here', async () => {
    let out = null;
    let err = null;
    try {
      out = await prepareUploads([upload('IMG_0001.HEIC', heic(), 'image/heic')]);
    } catch (e) {
      err = e;
    }
    // This filler isn't a real photo, so it can never convert; the point is the message.
    expect(out).toBeNull();
    expect(err).toBeInstanceOf(UploadError);
    expect(err.message).toBe("We can't read this HEIC photo. Save it as a JPEG or PNG and try again.");
  });

  it('caps the text sent from files at 30,000 characters and says so', async () => {
    const line = 'Grade 4 Math with Ms. Lee on Monday. ';
    const page = line.repeat(70); // about 2,600 characters a page
    const pdf = await textPdf(Array.from({ length: 10 }, () => page.match(/.{1,90}/g).join('\n')));
    const out = await prepareUploads([
      upload('a.pdf', pdf, 'application/pdf'),
      upload('b.pdf', pdf, 'application/pdf'),
    ]);
    const total = out.texts.reduce((n, t) => n + t.text.length, 0);
    expect(total).toBeLessThanOrEqual(LIMITS.MAX_FILE_TEXT_CHARS);
    expect(total).toBeGreaterThan(LIMITS.MAX_FILE_TEXT_CHARS - 3000);
    expect(out.truncated).toBe(true);
  });

  it('never writes a file to disk or to storage', async () => {
    const spies = [
      jest.spyOn(fs, 'writeFile'),
      jest.spyOn(fs, 'writeFileSync'),
      jest.spyOn(fs, 'createWriteStream'),
      jest.spyOn(fs, 'mkdtemp'),
      jest.spyOn(fs, 'mkdtempSync'),
      jest.spyOn(fs.promises, 'writeFile'),
    ];
    supabase.storage.from.mockClear();
    await prepareUploads([
      upload('timetable.pdf', await textPdf(['Grade 4 has Math 5 times a week with Ms. Lee and English 6 times. '.repeat(4)]), 'application/pdf'),
      upload('scan.pdf', await scannedPdf(), 'application/pdf'),
      upload('week.png', await png(), 'image/png'),
    ]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(supabase.storage.from).not.toHaveBeenCalled();
    spies.forEach((s) => s.mockRestore());
  });
});
