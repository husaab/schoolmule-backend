// Uploads made to hurt the server. Each once ended the process or got past the
// zip check; now it is read as the small list it is, or refused.
const { cleanWorkbook } = require('../../../../services/spreadsheets/workbook');
const { readIsolated, IsolatedError, AT_ONCE, MAX_WAITING } = require('../../../../services/spreadsheets/isolated');
const { readUpload } = require('../../../../services/listImport/readFiles');
const { parseSpreadsheet } = require('../../../../services/classroom/emailImport');
const { plain, RANGES, bomb, bombBehindZip64, bombBehindExtraBytes, changed } = require('../../../helpers/craftedWorkbooks');

const LIST = [['Name', 'Grade'], ['Test A', '3']];
const upload = (buffer, fileName = 'a.xlsx') => readUpload({ buffer, fileName });
/** The work, how long it took and how much this process grew while it ran. */
const measured = async (work) => {
  const [started, before] = [Date.now(), process.memoryUsage().rss];
  const result = await work();
  return { result, ms: Date.now() - started, grew: (process.memoryUsage().rss - before) / 1e6 };
};

describe('ranges over a million rows', () => {
  it.each(Object.entries(RANGES))('%s: read as the two rows it holds', async (_what, make) => {
    const buffer = await make();
    expect(buffer.length).toBeLessThan(15_000);
    const { result, ms, grew } = await measured(() => upload(buffer));
    expect(result).toEqual([{ fileName: 'a.xlsx', sheetName: 'S', rows: LIST }]);
    expect(ms).toBeLessThan(4000);
    expect(grew).toBeLessThan(80);
    // The live import of student emails opened the same file the same way.
    expect((await parseSpreadsheet(buffer, 'a.xlsx')).rows).toEqual(LIST);
  });

  it('a merge that is real still counts for the rows it covers', async () => {
    const buffer = await changed('xl/worksheets/sheet1.xml', (x) => x.replace('</sheetData>', '<row r="3"><c r="A3" t="inlineStr"><is><t>Test B</t></is></c></row></sheetData><mergeCells><mergeCell ref="B2:B1048576"/></mergeCells>'));
    expect((await upload(buffer))[0].rows).toEqual([...LIST, ['Test B', '3']]);
  });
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

describe('the child process', () => {
  it('running out of memory ends the child, and this process goes on', async () => {
    const rows = ['Student Name,Grade', ...Array.from({ length: 900 }, (_, i) => Array.from({ length: 60 }, (_c, c) => `v${i}x${c}`).join(','))].join('\n');
    await expect(readIsolated('list', { buffer: Buffer.from(rows), fileName: 'a.csv' }, { heapMb: 1 })).rejects.toMatchObject({ reason: 'CRASHED' });
    expect((await upload(await plain()))[0].rows).toEqual(LIST);
  });

  it('is stopped when it takes too long', async () => {
    await expect(readIsolated('list', { buffer: await plain(), fileName: 'a.xlsx' }, { timeoutMs: 1 })).rejects.toMatchObject({ reason: 'TIMEOUT' });
  });

  it('a refusal keeps its words', async () => {
    await expect(upload(Buffer.from('%PDF-1.7'), 'list.csv')).rejects.toMatchObject({ status: 400, code: 'UNREADABLE_FILE', message: expect.stringContaining('list.csv') });
  });

  it('only a few run at once; past the queue one is told to try again', async () => {
    const buffer = await plain();
    const all = await Promise.allSettled(Array.from({ length: AT_ONCE + MAX_WAITING + 3 }, () => upload(buffer)));
    expect(all.filter((r) => r.status === 'fulfilled')).toHaveLength(AT_ONCE + MAX_WAITING);
    for (const r of all.filter((x) => x.status === 'rejected')) expect(r.reason).toMatchObject({ status: 503, code: 'BUSY' });
    await expect(upload(buffer)).resolves.toHaveLength(1);
    expect(new IsolatedError('BUSY').reason).toBe('BUSY');
  });

  it('is given nothing of the environment, and a limit on its memory', async () => {
    const fork = jest.fn(() => ({ once: jest.fn(), send: jest.fn(), kill: jest.fn() }));
    await jest.isolateModulesAsync(async () => {
      jest.doMock('child_process', () => ({ fork }));
      await require('../../../../services/spreadsheets/isolated').readIsolated('list', { buffer: Buffer.alloc(1), fileName: 'a.csv' }, { timeoutMs: 5 }).catch(() => {});
    });
    expect(fork.mock.calls[0][2]).toMatchObject({ env: {}, execArgv: [expect.stringMatching(/^--max-old-space-size=\d+$/)] });
  });
});
