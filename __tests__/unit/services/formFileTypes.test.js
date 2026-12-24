const { readFileName, contentsMatch } = require('../../../services/forms/fileTypes');
const { readTicks, answersForClient, changedSinceSigning, answerCell, csvSafe } = require('../../../services/forms/answers');
const { readSignature, formWording, wordingHash } = require('../../../services/forms/signatures');

describe('readFileName', () => {
  it('takes documents and photos, HEIC included, and decides the type from the name', () => {
    expect(readFileName('Report.PDF', 'text/html')).toEqual({ name: 'Report.PDF', ext: 'pdf', mime: 'application/pdf' });
    expect(readFileName('IMG_0001.HEIC').mime).toBe('image/heic');
    expect(readFileName('', 'image/heic')).toMatchObject({ name: 'file.heic' });
  });
  it.each(['run.exe', 'a.sh', 'a.js', 'page.html', 'pic.svg', 'macro.docm', 'macro.xlsm', 'x.zip', 'noextension', 'a.constructor'])('refuses %s', (name) => {
    expect(readFileName(name).error).toBeTruthy();
  });
  it('drops folders and marks that disguise a name', () => {
    expect(readFileName('../../etc/a.pdf').name).toBe('a.pdf');
    expect(readFileName('C:\\x\\a.pdf').name).toBe('a.pdf');
    expect(readFileName('photo\u202egnp.exe').error).toBeTruthy();
    expect(readFileName('a\u202eb.pdf').name).toBe('ab.pdf');
    expect(readFileName(`${'x'.repeat(400)}.pdf`).name).toHaveLength(200);
  });
});

describe('contentsMatch', () => {
  const b = (...v) => Buffer.concat(v.map((x) => (typeof x === 'string' ? Buffer.from(x, 'latin1') : Buffer.from(x))));
  it('knows real files', () => {
    expect(contentsMatch('pdf', b('%PDF-1.7'))).toBe(true);
    expect(contentsMatch('jpg', b([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(contentsMatch('jpg', b([0, 0, 0, 24], 'ftypheic'))).toBe(true); // an iPhone photo renamed .jpg
    expect(contentsMatch('docx', b([0x50, 0x4b, 3, 4]))).toBe(true);
    expect(contentsMatch('doc', b([0xd0, 0xcf, 0x11, 0xe0]))).toBe(true);
    expect(contentsMatch('txt', b('Hello'))).toBe(true);
  });
  it('refuses programs, pages and mismatches whatever they are called', () => {
    expect(contentsMatch('pdf', b('MZ\x90\x00'))).toBe(false);
    expect(contentsMatch('txt', b('MZ\x90\x00'))).toBe(false);
    expect(contentsMatch('txt', b('#!/bin/sh'))).toBe(false);
    expect(contentsMatch('csv', b('  <script>x'))).toBe(false);
    expect(contentsMatch('doc', b('<?xml version="1.0"?><svg>'))).toBe(false);
    expect(contentsMatch('png', b('%PDF-1.7'))).toBe(false);
    expect(contentsMatch('pdf', Buffer.alloc(0))).toBe(false);
  });
});

describe('tick boxes', () => {
  const box = { label: 'I agree', field_type: 'checkbox', options: null };
  const list = { label: 'Terms', field_type: 'checkbox', options: ['Fall', 'Winter', 'Spring'] };
  it('reads one box and a list', () => {
    expect(readTicks(box, 'Yes').value).toBe('Yes');
    expect(readTicks(box, 'maybe').error).toBeTruthy();
    expect(readTicks(list, ['Winter', 'Fall', 'Fall']).value).toEqual(['Fall', 'Winter']);
    expect(readTicks(list, ['Summer']).error).toBeTruthy();
  });
  it('keeps a list an older app sends back as the text it was shown, and options since removed', () => {
    expect(readTicks(list, 'Fall, Winter', ['Fall', 'Winter']).value).toEqual(['Fall', 'Winter']);
    expect(readTicks(list, ['Fall', 'Old'], ['Old']).value).toEqual(['Fall', 'Old']);
  });
  it('gives clients text, with the list beside it', () => {
    expect(answersForClient({ a: ['Fall', 'Winter'], b: 'x' })).toEqual({ answers: { a: 'Fall, Winter', b: 'x' }, choices: { a: ['Fall', 'Winter'] } });
  });
});

describe('signatures', () => {
  const drawn = (strokes) => readSignature({ name: ' Sam  Lee ', method: 'drawn', drawing: { width: 300, height: 100, strokes } });
  it('takes a drawing or a typed name', () => {
    expect(drawn([[10, 10, 100, 50]]).value).toEqual({ name: 'Sam Lee', method: 'drawn', drawing: { width: 300, height: 100, strokes: [[10, 10, 100, 50]] } });
    expect(readSignature({ name: 'Sam Lee', method: 'typed', drawing: { x: 1 } }).value).toEqual({ name: 'Sam Lee', method: 'typed', drawing: null });
  });
  it('refuses no name, a stray tap and anything but numbers', () => {
    expect(readSignature({ name: ' ', method: 'typed' }).error).toBeTruthy();
    expect(drawn([[10, 10]]).error).toBeTruthy();
    expect(drawn([[10, '"><script>']]).error).toBeTruthy();
    expect(drawn([[1, 2, 3]]).error).toBeTruthy();
    expect(readSignature(undefined).value).toBeNull();
  });
  it('covers the wording: any change to a question changes the version', () => {
    const field = { fieldId: 'f', fieldType: 'signature', label: 'Sign', helpText: 'I agree to A', isRequired: true };
    const hash = (f) => wordingHash(formWording({ title: 'T', schoolName: 'S', fields: [f] }));
    expect(hash(field)).toBe(hash({ ...field }));
    expect(hash(field)).not.toBe(hash({ ...field, helpText: 'I agree to B' }));
  });
  it('shows what changed since', () => {
    const signed = [{ fieldId: 'a', label: 'A', value: 'x' }, { fieldId: 'b', label: 'B', value: 'Fall, Winter' }];
    expect(changedSinceSigning(signed, { a: 'y', b: ['Fall', 'Winter'] })).toEqual([{ fieldId: 'a', label: 'A', before: 'x', after: 'y' }]);
  });
});

it('spreadsheet cells name the files and link to the response, never to the file', () => {
  const cell = answerCell({ field_id: 'f', field_type: 'file', form_id: 'form1' }, { submission_id: 's1', answers: { f: '=cmd.pdf' } });
  expect(cell).toMatch(/^=cmd\.pdf · .*\/admin-panel\/forms\/submissions\/form1\?submission=s1$/);
  expect(csvSafe(cell)[0]).toBe("'");
});
