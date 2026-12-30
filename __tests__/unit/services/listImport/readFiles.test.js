// Turning an upload into rows of text exactly as the school typed them, and
// refusing what isn't a spreadsheet. Made-up people only.
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const { readFile, readUploads, cleanFileName } = require('../../../../services/listImport/readFiles');
const { MAX_ROWS } = require('../../../../services/listImport/rules');

const csv = (text, name = 'list.csv') => readFile({ buffer: Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8'), fileName: name });
const xlsx = async (build, name = 'list.xlsx') => {
  const wb = new ExcelJS.Workbook();
  build(wb);
  return readFile({ buffer: Buffer.from(await wb.xlsx.writeBuffer()), fileName: name });
};
const refused = (code) => expect.objectContaining({ status: 400, code, message: expect.any(String) });

describe('a CSV', () => {
  it('keeps every cell as typed: leading zeros, dates, long numbers', async () => {
    const [sheet] = await csv('\ufeffName,OEN,DOB,Phone\n"Test, Amina",012345678,2016-05-01,4165550100\n');
    expect(sheet).toEqual({ fileName: 'list.csv', sheetName: null, size: expect.any(Number), rows: [['Name', 'OEN', 'DOB', 'Phone'], ['Test, Amina', '012345678', '2016-05-01', '4165550100']] });
  });

  it('keeps blank rows in place, so row 5 of the file is row 5 here', async () => {
    const [{ rows }] = await csv('Test School\n\n\nName,Grade\nAmina Test,4\n\n');
    expect(rows).toEqual([['Test School'], [], [], ['Name', 'Grade'], ['Amina Test', '4']]);
  });

  it('reads what Excel writes elsewhere: semicolons, tabs, an old Windows encoding, UTF-16, ="0123"', async () => {
    expect((await csv('Nom;Niveau;Note\nTest, Amina;4;"a;b"\n'))[0].rows[1]).toEqual(['Test, Amina', '4', 'a;b']);
    expect((await csv('Name\tGrade\nAmina Test\t4\n'))[0].rows[1]).toEqual(['Amina Test', '4']);
    expect((await csv(Buffer.from('Pr\xe9nom,Classe\nJos\xe9e,4\n', 'latin1')))[0].rows).toEqual([['Prénom', 'Classe'], ['Josée', '4']]);
    expect((await csv(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Name,Grade\nAmina,4\n', 'utf16le')])))[0].rows[1]).toEqual(['Amina', '4']);
    expect((await csv('OEN\n="012345678"\n'))[0].rows[1]).toEqual(['012345678']);
  });

  it('Arabic from an Arabic Windows; and a list whose encoding nobody can tell says so', async () => {
    const [arabic] = await csv(Buffer.from([...Buffer.from('Name,Grade\n'), 0xe3, 0xcd, 0xe3, 0xcf, 0x20, 0xda, 0xe1, 0xed, ...Buffer.from(',4')]));
    expect([arabic.rows[1], arabic.textUnsure]).toEqual([['محمد علي', '4'], undefined]);
    const [polish] = await csv(Buffer.from('Name,Grade\nPaw\xb3owski,4', 'latin1'));
    expect([polish.rows[1][1], polish.textUnsure]).toEqual(['4', true]);
  });

  it('quotes, line breaks inside a cell, every kind of line ending, and no last line break', async () => {
    expect((await csv('Name,Note\r\n"Test ""Amy"", Amina","line one\nline two"\rYusuf Test,5" tall\n,last'))[0].rows)
      .toEqual([['Name', 'Note'], ['Test "Amy", Amina', 'line one\nline two'], ['Yusuf Test', '5" tall'], ['', 'last']]);
    expect((await csv('A,B,C\n1,,\n'))[0].rows).toEqual([['A', 'B', 'C'], ['1']]);
  });

  // 2 MB of line breaks or commas once cost 600 MB to read.
  it.each([['line breaks', '\n'], ['commas', ','], ['quotes', '""'], ['blank cells', ' ,']])('2 MB of %s costs next to nothing', async (_what, unit) => {
    const text = `Student Name,Grade\nTest Person,4\n${unit.repeat(Math.floor((2 * 1024 * 1024 - 40) / unit.length))}`;
    const [before, started] = [process.memoryUsage().heapUsed, Date.now()];
    await csv(text).catch((err) => expect(err).toEqual(refused(expect.any(String))));
    expect(Date.now() - started).toBeLessThan(1500);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(150e6);
  });

  it('a quote nobody closed', async () => {
    await expect(csv('Name,Grade\n"Amina Test,4\nYusuf Test,5')).rejects.toEqual(refused('UNREADABLE_FILE'));
  });

  it('drops characters a database cannot hold', async () => {
    expect((await csv('Name\nAmina\u0007 Test\n'))[0].rows[1]).toEqual(['Amina Test']);
  });
});

describe('a workbook', () => {
  it('gives the text a person sees: dates, zero-padded numbers, links, formulas, rich text', async () => {
    const [{ rows }] = await xlsx((wb) => {
      const ws = wb.addWorksheet('Students');
      ws.addRow(['DOB', 'OEN', 'Email', 'Grade', 'Name', 'Bad', 'Phone']);
      const row = ws.addRow([
        new Date(Date.UTC(2016, 4, 1)), 12345678, { text: 'amina@example.test', hyperlink: 'mailto:amina@example.test' }, { formula: '2+2', result: 4 },
        { richText: [{ text: 'Amina ' }, { text: 'Test' }] }, { error: '#N/A' }, 4165550100,
      ]);
      row.getCell(2).numFmt = '000000000';
    });
    expect(rows[1]).toEqual(['2016-05-01', '012345678', 'amina@example.test', '4', 'Amina Test', '', '4165550100']);
  });

  it('a title merged across is said once; a grade merged down belongs to every row', async () => {
    const [{ rows }] = await xlsx((wb) => {
      const ws = wb.addWorksheet('S');
      ws.addRows([['Test School', '', ''], ['Grade', 'Name', 'Room'], ['4', 'Amina Test', '1'], ['', 'Yusuf Test', '1']]);
      ws.mergeCells('A1:C1');
      ws.mergeCells('A3:A4');
    });
    expect(rows).toEqual([['Test School'], ['Grade', 'Name', 'Room'], ['4', 'Amina Test', '1'], ['4', 'Yusuf Test', '1']]);
  });

  it('reads the first five sheets that hold something, and no hidden one', async () => {
    const sheets = await xlsx((wb) => {
      wb.addWorksheet('Empty');
      wb.addWorksheet('Secret', { state: 'hidden' }).addRow(['Name']);
      for (let i = 1; i <= 6; i += 1) wb.addWorksheet(`S${i}`).addRow(['Name', 'Grade']);
    });
    expect(sheets.map((s) => s.sheetName)).toEqual(['S1', 'S2', 'S3', 'S4', 'S5']);
  });
});

describe('what is refused', () => {
  it.each([
    ['another kind of file', Buffer.from('%PDF-1.7 test'), 'list.pdf', 'BAD_FILE_TYPE'],
    ['an old .xls', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), 'list.xls', 'BAD_FILE_TYPE'],
    ['a PDF named .csv', Buffer.from('%PDF-1.7 test'), 'list.csv', 'UNREADABLE_FILE'],
    ['a workbook named .csv', Buffer.from('PK\u0003\u0004abc'), 'list.csv', 'UNREADABLE_FILE'],
    ['bytes named .csv', Buffer.from([1, 0, 2, 0, 0, 0, 9]), 'list.csv', 'UNREADABLE_FILE'],
    ['text named .xlsx', Buffer.from('Name,Grade'), 'list.xlsx', 'UNREADABLE_FILE'],
    ['an empty file', Buffer.alloc(0), 'list.csv', 'EMPTY_FILE'],
    ['only blank rows', Buffer.from('\n,,\n\n'), 'list.csv', 'EMPTY_FILE'],
  ])('%s', async (_what, buffer, fileName, code) => {
    await expect(readFile({ buffer, fileName })).rejects.toEqual(refused(code));
  });

  it('a zip that is not a workbook', async () => {
    const zip = new JSZip();
    zip.file('hello.txt', 'hello');
    await expect(readFile({ buffer: await zip.generateAsync({ type: 'nodebuffer' }), fileName: 'a.xlsx' })).rejects.toEqual(refused('UNREADABLE_FILE'));
  });

  it('a small workbook that unfolds into a huge one, whatever size it claims', async () => {
    const zip = new JSZip();
    zip.file('xl/workbook.xml', '<workbook/>');
    zip.file('xl/worksheets/sheet1.xml', Buffer.alloc(60 * 1024 * 1024, 0x20));
    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    expect(buffer.length).toBeLessThan(200_000);
    await expect(readFile({ buffer, fileName: 'a.xlsx' })).rejects.toEqual(refused('FILE_TOO_BIG'));

    // The same with the size field rewritten to 10 bytes.
    const at = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    buffer.writeUInt32LE(10, at + 24);
    await expect(readFile({ buffer, fileName: 'a.xlsx' })).rejects.toEqual(refused('FILE_TOO_BIG'));
  });

  it('one long text repeated in thousands of cells', async () => {
    await expect(xlsx((wb) => {
      const ws = wb.addWorksheet('S');
      for (let r = 0; r < 400; r += 1) ws.addRow(Array.from({ length: 20 }, () => 'x'.repeat(2000)));
    })).rejects.toEqual(refused('FILE_TOO_BIG'));
  });

  it(`a sheet that goes on far past ${MAX_ROWS} rows`, async () => {
    await expect(csv(Array.from({ length: MAX_ROWS * 21 }, () => 'a,b').join('\n'))).rejects.toEqual(refused('TOO_MANY_ROWS'));
  });
});

it('a file name is a name: no folders, no control characters, accents as typed', () => {
  expect(cleanFileName('C:\\lists\\students.csv')).toBe('students.csv');
  expect(cleanFileName('../../etc/élèves\u0000\n.csv')).toBe('élèves.csv');
  expect(cleanFileName(Buffer.from('élèves.csv', 'utf8').toString('latin1'))).toBe('élèves.csv');
  expect(cleanFileName(`${'a'.repeat(400)}.csv`)).toHaveLength(150);
  expect(cleanFileName('')).toBe('file');
});

it('a long file name keeps its ending, and no name is cut inside a character', () => {
  for (const ending of ['.xlsx', '.csv']) {
    const name = cleanFileName(`${'n'.repeat(200)}${ending}`);
    expect([name.length, name.endsWith(ending)]).toEqual([150, true]);
    for (const pad of ['', 'x']) expect(cleanFileName(`${pad}${'😀'.repeat(100)}${ending}`).isWellFormed()).toBe(true);
  }
});

it('a cell is cut at 2,000 characters, and never inside one', async () => {
  for (const pad of ['', 'x']) { const [[text]] = (await csv(`${pad}${'😀'.repeat(1500)}\n`))[0].rows; expect([text.length <= 2000, text.isWellFormed()]).toEqual([true, true]); }
});

it('a refusal never says the name of the file, only which one of the drop it was', async () => {
  const good = { buffer: Buffer.from('Name,Grade\nTest Person,4'), fileName: 'list.csv' };
  const long = Array.from({ length: MAX_ROWS + 5 }, (_, i) => `Test Person${i},4`).join('\n');
  const zip = new JSZip();
  zip.file('xl/workbook.xml', 'x'.repeat(26 * 1024 * 1024));
  const files = [
    ['BAD_FILE_TYPE', 'pdf', '%PDF-1.7'], ['UNREADABLE_FILE', 'xlsx', 'nothing'], ['UNREADABLE_FILE', 'csv', '%PDF-1.7'], ['EMPTY_FILE', 'csv', '\n,,\n'], ['TOO_MANY_ROWS', 'csv', `Student Name,Grade\n${long}`],
    ['FILE_TOO_BIG', 'xlsx', await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })],
  ];
  for (const [code, extension, content] of files) {
    const err = await readUploads([good, { buffer: Buffer.from(content), fileName: `Zelda Quill medical.${extension}` }]).catch((e) => e);
    expect(err).toMatchObject({ status: 400, code, file: 1 });
    expect(err.message).toMatch(/^(?:This file|We couldn't read this file)/);
    expect(err.message).not.toMatch(/zelda|quill|medical/i);
  }
}, 30_000);
