// The daily clean-up: once a day, and an error of the database, which can quote
// a row, is logged without it.
jest.mock('../../../../services/listImport/batches', () => ({ clearOldRows: jest.fn() }));
const { clearOldRows } = require('../../../../services/listImport/batches');
const logger = require('../../../../logger');
const worker = require('../../../../services/listImport/retentionWorker');

it('logs what went wrong and no row, and tries again', async () => {
  jest.useFakeTimers();
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
  clearOldRows.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: '23514', detail: 'Failing row contains (Zelda Quill)', where: 'Zelda Quill' })).mockResolvedValue({ drafts: 0, sheets: 0 });
  worker.startWorker(1000);
  await jest.advanceTimersByTimeAsync(3000);
  worker.stopWorker();
  expect(clearOldRows).toHaveBeenCalledTimes(2); // the second worked, and that is it for today
  expect(warn.mock.calls[0][0].err).toMatchObject({ message: 'refused', code: '23514' });
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Zelda/);
  jest.useRealTimers();
});
