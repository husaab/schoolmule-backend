// Uploads made to hurt the server. Each once ended the process, froze it or got
// past a check; now it is read as the small list it is, or refused, and the
// server hardly notices.
const { performance } = require('perf_hooks');
const JSZip = require('jszip');
const { cleanWorkbook } = require('../../../../services/spreadsheets/workbook');
const { inTurn, MAX_WAITING } = require('../../../../services/spreadsheets/isolated');
const { readUploads } = require('../../../../services/listImport/readFiles');
const { understand } = require('../../../../services/listImport/understand');
const { parseSpreadsheet } = require('../../../../services/classroom/emailImport');
const { plain, RANGES, BYPASSES, asExcel, asGoogle, bomb, bombBehindZip64, bombBehindExtraBytes, changed } = require('../../../helpers/craftedWorkbooks');

const LIST = [['Name', 'Grade'], ['Test A', '3']];
const upload = (buffer, fileName = 'a.xlsx', limits) => readUploads([{ buffer, fileName }], limits);
/** The work, how long it took, the longest this process couldn't answer, and how much it grew. */
async function measured(work) {
  const [started, before] = [performance.now(), process.memoryUsage().rss];
  let last = started;
  let blocked = 0;
  const watch = setInterval(() => { const now = performance.now(); blocked = Math.max(blocked, now - last); last = now; }, 2);
  try {
    const result = await work();
    return { result, ms: performance.now() - started, blocked, grew: (process.memoryUsage().rss - before) / 1e6 };
  } finally { clearInterval(watch); }
}

describe('ranges over a million rows', () => {
  it.each(Object.entries(RANGES))('%s: read as the two rows it holds', async (_what, make) => {
    const buffer = await make();
    expect(buffer.length).toBeLessThan(15_000);
    const { result, ms, blocked, grew } = await measured(() => upload(buffer));
    expect(result).toMatchObject([{ fileName: 'a.xlsx', sheetName: 'S', rows: LIST, described: { headerRow: 1, rowCount: 1 } }]);
    // Each once took minutes or ended the process. Not to the millisecond: other tests run beside this one.
    expect(ms).toBeLessThan(12_000);
    expect(blocked).toBeLessThan(1500);
    expect(grew).toBeLessThan(200);
    // The live import of student emails opened the same file the same way.
    expect((await parseSpreadsheet(buffer, 'a.xlsx')).rows).toEqual(LIST);
  });

  it('a merge that is real still counts for the rows it covers', async () => {
    const buffer = await changed('xl/worksheets/sheet1.xml', (x) => x.replace('</sheetData>', '<row r="3"><c r="A3" t="inlineStr"><is><t>Test B</t></is></c></row></sheetData><mergeCells><mergeCell ref="B2:B1048576"/></mergeCells>'));
    expect((await upload(buffer))[0].rows).toEqual([...LIST, ['Test B', '3']]);
  });

  it.each(Object.entries(BYPASSES))('%s: refused, and quickly', async (_what, make) => {
    const buffer = await make();
    const started = Date.now();
    await expect(cleanWorkbook(buffer)).rejects.toMatchObject({ reason: 'UNREADABLE' });
    expect(Date.now() - started).toBeLessThan(8000);
    await expect(upload(buffer)).rejects.toMatchObject({ status: 400, code: 'UNREADABLE_FILE' });
  });

  it('nothing but cells and merges is handed on, and cell text stays text', async () => {
    const buffer = await changed('xl/worksheets/sheet1.xml', (x) => x.replace('</sheetData>', '<row r="3"><c r="A3" t="inlineStr"><is><t><![CDATA[<definedNames> & co]]></t></is></c><!-- <mergeCells> --></row></sheetData><conditionalFormatting sqref="A1:XFD1048576"/>'));
    expect((await upload(buffer))[0].rows[2]).toEqual(['<definedNames> & co']);
    const xml = await (await JSZip.loadAsync(await cleanWorkbook(buffer))).file('xl/worksheets/sheet1.xml').async('string');
    expect(xml).not.toMatch(/conditionalFormatting|<!--|CDATA|pageMargins/);
  });

  it('rich text keeps its words and loses its fonts, and what is left out goes with all that is in it', async () => {
    const rich = '<row r="3"><c r="A3" t="inlineStr"><is><r><rPr><b/><sz val="11"/><rFont val="Arial"/></rPr><t>Test </t></r><r><t>Person</t></r><rPh sb="0" eb="1"><t>reading</t></rPh><phoneticPr fontId="1"/></is></c><c r="B3"><f>1+3</f><v>4</v></c><extLst><ext uri="x"><mergeCells><mergeCell ref="A5:XFD1048576"/></mergeCells></ext></extLst></row></sheetData>';
    const buffer = await changed('xl/worksheets/sheet1.xml', (x) => x.replace('</sheetData>', rich));
    expect((await upload(buffer))[0].rows).toEqual([...LIST, ['Test Person', '4']]);
    const xml = await (await JSZip.loadAsync(await cleanWorkbook(buffer))).file('xl/worksheets/sheet1.xml').async('string');
    expect(xml).not.toMatch(/rPr|rPh|phonetic|extLst|mergeCell|reading/);
  });

  describe('tags as long as they are allowed to be', () => {
    const rowsOf = (n, attributes) => changed('xl/worksheets/sheet1.xml', (x) => x.replace('</sheetData>', `${Array.from({ length: n }, (_, i) => `<row ${attributes} r="${i + 3}"/>`).join('')}</sheetData>`));
    /** Refused or read, by the server's own cleaner and by both imports, without a clock worth looking at. */
    const quickly = async (buffer, reason) => {
      const from = performance.now();
      await expect(cleanWorkbook(buffer)).rejects.toMatchObject({ reason });
      await expect(upload(buffer)).rejects.toMatchObject({ status: 400 });
      await expect(parseSpreadsheet(buffer, 'a.xlsx')).rejects.toMatchObject({ status: 400 });
      expect(performance.now() - from).toBeLessThan(15_000);
    };

    it('29 KB that held the reader for 24 seconds: a thousand rows with a word of 19,000 letters', async () => {
      const buffer = await rowsOf(1000, 'a'.repeat(19_000));
      expect(buffer.length).toBeLessThan(60_000);
      await quickly(buffer, 'UNREADABLE');
    });
    it('the same just under the limit, and with every letter an attribute of its own', async () => {
      await quickly(await rowsOf(10_000, 'a'.repeat(1900)), 'UNREADABLE');
      const many = await rowsOf(8000, Array.from({ length: 300 }, (_, i) => `a${i}=""`).join(' ').slice(0, 1900).replace(/ [^ ]*$/, ''));
      const from = performance.now();
      await cleanWorkbook(many).catch((err) => expect(err.reason).toBe('TOO_BIG'));
      expect(performance.now() - from).toBeLessThan(8000); // two seconds and what it takes to write
    });
    it('a well-made one that is too long is refused among the cells', async () => {
      await expect(cleanWorkbook(await rowsOf(1, `spans="${'1:2 '.repeat(450)}"`))).resolves.toBeInstanceOf(Buffer);
      await expect(cleanWorkbook(await rowsOf(1, `spans="${'1:2 '.repeat(550)}"`))).rejects.toMatchObject({ reason: 'UNREADABLE' });
    });
    it('the time is looked at for every long one, not once in a while', async () => {
      const buffer = await rowsOf(100, `spans="${'1:2 '.repeat(200)}"`);
      await expect(cleanWorkbook(buffer, { timeMs: -1 })).rejects.toMatchObject({ reason: 'TOO_BIG' });
      await expect(cleanWorkbook(buffer)).resolves.toBeInstanceOf(Buffer);
    });
    it('a colour rule on hundreds of ranges, which real lists have, is left out and the list is read', async () => {
      const ranges = Array.from({ length: 1200 }, (_, i) => `B${i * 3 + 2}:B${i * 3 + 3}`).join(' ');
      expect(ranges.length).toBeGreaterThan(10_000);
      const buffer = await changed('xl/worksheets/sheet1.xml', (x) => x.replace('</sheetData>', `</sheetData><conditionalFormatting sqref="${ranges}"><cfRule type="duplicateValues" dxfId="0" priority="1"/></conditionalFormatting>`));
      expect((await upload(buffer))[0].rows).toEqual(LIST);
    });
    it('attributes are found wherever they stand and however they are quoted', async () => {
      const buffer = await changed('xl/worksheets/sheet1.xml', (x) => x.replace('</sheetData>', `<row spans='1:2' ht = "15" r='7' ><c r="A7" t="inlineStr"><is><t>Test B</t></is></c></row></sheetData>`));
      expect((await upload(buffer))[0].rows).toEqual([...LIST, [], [], [], [], ['Test B']]);
    });
  });

  it('has two seconds for all of it', async () => {
    const long = await changed('xl/worksheets/sheet1.xml', (x) => x.replace('</sheetData>', `${'<row><c/></row>'.repeat(100_000)}</sheetData>`));
    await expect(cleanWorkbook(long, { timeMs: 5 })).rejects.toMatchObject({ reason: 'TOO_BIG' });
  });
});

it.each([['Excel', asExcel], ['Google Sheets', asGoogle]])('a workbook the way %s writes it is read as it is', async (_who, make) => {
  const buffer = await make();
  expect((await upload(buffer))[0].rows).toEqual(LIST);
  expect((await parseSpreadsheet(buffer, 'a.xlsx')).rows).toEqual(LIST);
});

describe('zips that unfold', () => {
  const tooBig = expect.objectContaining({ status: 400, code: 'FILE_TOO_BIG' });
  const unreadable = expect.objectContaining({ status: 400, code: 'UNREADABLE_FILE' });
  it('60 MB from 60 KB', async () => {
    const buffer = await bomb();
    expect(buffer.length).toBeLessThan(80_000);
    await expect(upload(buffer)).rejects.toEqual(tooBig);
    await expect(cleanWorkbook(buffer)).rejects.toMatchObject({ reason: 'TOO_BIG' });
  });
  it.each([['a second directory behind a zip64 record', bombBehindZip64], ['a directory moved by extra bytes', bombBehindExtraBytes]])('%s', async (_what, make) => {
    const buffer = await make(60);
    await expect(upload(buffer)).rejects.toEqual(unreadable);
    await expect(cleanWorkbook(buffer)).rejects.toMatchObject({ reason: 'UNREADABLE' });
    await expect(parseSpreadsheet(buffer, 'a.xlsx')).rejects.toMatchObject({ status: 400 });
  });
  it('bytes after the end, or before the start', async () => {
    const buffer = await plain();
    for (const odd of [Buffer.concat([buffer, Buffer.from('x')]), Buffer.concat([Buffer.from('PK\u0003\u0004', 'latin1'), buffer])]) await expect(cleanWorkbook(odd)).rejects.toMatchObject({ reason: 'UNREADABLE' });
    await expect(cleanWorkbook(buffer)).resolves.toBeInstanceOf(Buffer);
  });
  it('a document type, which could define its own entities', async () => {
    await expect(cleanWorkbook(await changed('xl/workbook.xml', (x) => x.replace('<workbook', '<!DOCTYPE a [<!ENTITY b "c">]><workbook')))).rejects.toMatchObject({ reason: 'UNREADABLE' });
  });
});

/** `sheets` of 1,000 rows and so many columns of different texts. */
async function fullWorkbook(sheets, columns = 50, more = ' dolor sit amet, consectetur') {
  const letters = (c) => (c > 25 ? String.fromCharCode(64 + Math.floor(c / 26)) : '') + String.fromCharCode(65 + (c % 26));
  const zip = await JSZip.loadAsync(await plain());
  const base = await zip.file('xl/worksheets/sheet1.xml').async('string');
  const [list, links] = [[], []];
  for (let s = 1; s <= sheets; s += 1) {
    const rows = Array.from({ length: 1000 }, (_, r) => `<row r="${r + 1}">${Array.from({ length: columns }, (_c, c) => `<c r="${letters(c)}${r + 1}" t="str"><v>${r ? `Lorem Ipsum ${s}x${r}x${c}${more}` : `Name ${letters(c)}`}</v></c>`).join('')}</row>`);
    zip.file(`xl/worksheets/sheet${s}.xml`, base.replace(/<sheetData[\s\S]*<\/sheetData>/, () => `<sheetData>${rows.join('')}</sheetData>`));
    list.push(`<sheet name="S${s}" sheetId="${s}" r:id="rX${s}"/>`);
    links.push(`<Relationship Id="rX${s}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${s}.xml"/>`);
  }
  zip.file('xl/workbook.xml', (await zip.file('xl/workbook.xml').async('string')).replace(/<sheets>[\s\S]*<\/sheets>/, `<sheets>${list.join('')}</sheets>`));
  zip.file('xl/_rels/workbook.xml.rels', (await zip.file('xl/_rels/workbook.xml.rels').async('string')).replace('</Relationships>', `${links.join('')}</Relationships>`));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

it('a drop as full as one may be leaves the server free to answer', async () => {
  const buffer = await fullWorkbook(3, 10, ' sit');
  expect(buffer.length).toBeLessThan(2 * 1024 * 1024);
  const { result, blocked } = await measured(async () => understand(await readUploads(Array.from({ length: 6 }, () => ({ buffer, fileName: 'a.xlsx' }))), { school: 'PLAYGROUND', userId: 'u1' }));
  expect(result).toHaveLength(18);
  expect(result[17]).toMatchObject({ rowCount: 999, kindSource: 'rules' });
  const held = JSON.stringify(result.map((s) => s.rows)).length;
  expect([held > 4_000_000, held < 5_500_000]).toEqual([true, true]);
  process.stderr.write(`\n[blocked] six full workbooks: ${blocked.toFixed(0)} ms at most\n`);
  expect(blocked).toBeLessThan(1500); // reading them here would take many seconds
}, 60_000);

describe('what the files of one drop may come to together', () => {
  const heavy = Buffer.from(['Name,Notes', ...Array.from({ length: 900 }, (_, i) => `Test Person${i},${'n'.repeat(1900)}`)].join('\n'));
  const file = (buffer, fileName) => ({ buffer, fileName });
  const together = { status: 400, code: 'FILES_TOO_BIG' };

  it('5 MB, and it is nobody’s file in particular', async () => {
    expect(await readUploads([file(heavy, 'a.csv'), file(heavy, 'b.csv')])).toHaveLength(2);
    const err = await readUploads([file(heavy, 'a.csv'), file(heavy, 'b.csv'), file(heavy, 'c.csv')]).catch((e) => e);
    expect(err).toMatchObject(together);
    expect(err.file).toBeUndefined();
  });
  it('one file past it is said to be the one', async () => {
    const cells = await fullWorkbook(3, 50);
    await expect(readUploads([file(await plain(), 'ok.xlsx'), file(cells, 'a.xlsx')])).rejects.toMatchObject({ status: 400, code: 'FILE_TOO_BIG', file: 1 });
  });
  it('one time limit, however many files there are', async () => {
    const slow = file(await fullWorkbook(3, 10, ''), 'a.xlsx');
    const from = performance.now();
    const err = await readUploads(Array.from({ length: 6 }, () => slow), { dropMs: 150 }).catch((e) => e);
    expect(err).toMatchObject({ ...together, message: 'These files take too long to read together. Bring in fewer at a time.' });
    expect(err.file).toBeUndefined();
    expect(performance.now() - from).toBeLessThan(3000);
    // Also in the middle of a file; and one that is slow by itself is still told apart.
    await expect(readUploads([slow], { dropMs: 20 })).rejects.toMatchObject(together);
    await expect(readUploads([slow], { timeoutMs: 1 })).rejects.toMatchObject({ code: 'FILE_TOO_BIG', file: 0 });
  });
});

it('JSZip still keeps a part the way we read it, and stays at the version that does', async () => {
  // workbook.js unfolds each part itself, within a budget, from two fields JSZip doesn't promise to keep.
  const zip = new JSZip();
  zip.file('a.xml', '<a>text</a>');
  const entry = (await JSZip.loadAsync(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))).files['a.xml'];
  expect(entry._data.compressedContent).toBeInstanceOf(Uint8Array);
  expect(require('zlib').inflateRawSync(entry._data.compressedContent).toString()).toBe('<a>text</a>');
  expect(entry._data.compression.magic).toBe('\x08\x00');
  const { dependencies } = require('../../../../package.json');
  expect(dependencies.jszip).toBe(require('jszip/package.json').version); // exact: "^" would let another one in
});

describe('the child process', () => {
  const wide = Buffer.from(['Student Name,Grade', ...Array.from({ length: 900 }, (_, i) => Array.from({ length: 60 }, (_c, c) => `v${i}x${c}`).join(','))].join('\n'));

  it.each([['runs out of heap', { heapMb: 1 }], ['weighs too much', { memoryMb: 10, timeoutMs: 10_000 }], ['takes too long', { timeoutMs: 1 }]])('is ended when it %s, and this process goes on', async (_what, limits) => {
    await expect(upload(limits.memoryMb ? await fullWorkbook(2) : wide, limits.memoryMb ? 'a.xlsx' : 'a.csv', limits)).rejects.toMatchObject({ status: 400, code: 'FILE_TOO_BIG' });
    expect((await upload(await plain()))[0].rows).toEqual(LIST);
  });

  it('a refusal keeps its words', async () => {
    await expect(upload(Buffer.from('%PDF-1.7'), 'list.csv')).rejects.toMatchObject({ status: 400, code: 'UNREADABLE_FILE', message: expect.stringMatching(/this file/i) });
  });

  it('is given nothing of the environment, and limits on its memory', async () => {
    const fork = jest.fn(() => ({ on: jest.fn(), once: jest.fn(), send: jest.fn(), kill: jest.fn(), pid: 0 }));
    await jest.isolateModulesAsync(async () => {
      jest.doMock('child_process', () => ({ fork, execFile: (_c, _a, done) => done(new Error('gone')) }));
      await require('../../../../services/spreadsheets/isolated').inTurn('list', (read) => read({ buffer: Buffer.alloc(1), fileName: 'a.csv' }, { timeoutMs: 5 })).catch(() => {});
    });
    expect(fork.mock.calls[0][2]).toMatchObject({ env: {}, execArgv: ['--max-old-space-size=256', '--max-semi-space-size=16'] });
  });
});

describe('taking turns', () => {
  const held = () => { let release; const until = new Promise((resolve) => { release = resolve; }); return { until, release }; };
  afterEach(() => { delete process.env.LIST_IMPORT_PARSERS; });

  it('a drop has one turn for all its files; past the queue a whole drop is refused, before any file is opened', async () => {
    const { until, release } = held();
    const order = [];
    const first = inTurn('list', async () => { order.push('first'); await until; });
    const buffer = await plain();
    const drops = Array.from({ length: MAX_WAITING }, (_, i) => readUploads([{ buffer, fileName: `a${i}.xlsx` }, { buffer, fileName: `b${i}.xlsx` }]).then((sheets) => { order.push(`${sheets.length} of drop ${i}`); }));
    // Now, while the first still has its turn: nothing was waited for.
    await expect(readUploads([{ buffer, fileName: 'late.xlsx' }, { buffer, fileName: 'later.xlsx' }])).rejects.toMatchObject({ status: 503, code: 'BUSY' });
    expect(order).toEqual(['first']);
    release();
    await Promise.all([first, ...drops]);
    expect(order).toEqual(['first', ...Array.from({ length: MAX_WAITING }, (_, i) => `2 of drop ${i}`)]);
  });

  it('the student email import never waits for a list', async () => {
    const { until, release } = held();
    const list = inTurn('list', () => until);
    expect((await parseSpreadsheet(await plain(), 'a.xlsx')).rows).toEqual(LIST);
    release();
    await list;
  });

  it('one at a time, unless LIST_IMPORT_PARSERS says more', async () => {
    const at = async () => {
      let [now, most] = [0, 0];
      await Promise.all(Array.from({ length: 4 }, () => inTurn('list', async () => { now += 1; most = Math.max(most, now); await new Promise((r) => { setTimeout(r, 20); }); now -= 1; })));
      return most;
    };
    expect(await at()).toBe(1);
    process.env.LIST_IMPORT_PARSERS = '2';
    expect(await at()).toBe(2);
    process.env.LIST_IMPORT_PARSERS = 'many';
    expect(await at()).toBe(1);
  });
});
