// Unit: the free workspace controller hands the owner's notifier only the
// lead's fields (school, person, role, email, template), never the whole row
// with its setup, token hash or address. The services are mocked.

jest.mock('../../../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../../services/timetable/notifyOwner', () => {
  const actual = jest.requireActual('../../../services/timetable/notifyOwner');
  return { ...actual, notifyOwner: jest.fn(async () => true) };
});
jest.mock('../../../services/timetable/workspaces', () => ({
  ...jest.requireActual('../../../services/timetable/workspaces'),
  openWorkspace: jest.fn(),
  markRequest: jest.fn(),
  newToken: jest.fn(() => ({ token: 'tok', hash: 'h'.repeat(64) })),
}));

const { notifyOwner } = require('../../../services/timetable/notifyOwner');
const workspaces = require('../../../services/timetable/workspaces');
const controller = require('../../../controllers/timetableWorkspaces.controller');

const ROW = {
  id: '00000000-0000-4000-8000-0000000000aa',
  email: 'test.teacher@example.test',
  school_name: 'Maple Grove Academy',
  person_name: 'Test Teacher',
  role: 'Principal',
  template: 'school',
  setup: { version: 1, groups: [{ id: 'g1', name: 'Secret Group Name' }] },
  token_hash: 'f'.repeat(64),
  created_ip: '203.0.113.5',
  runs_used: 0,
  notify: true,
};
const LEAD = {
  schoolName: 'Maple Grove Academy', personName: 'Test Teacher', role: 'Principal',
  email: 'test.teacher@example.test', template: 'school',
};

const makeRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

beforeEach(() => jest.clearAllMocks());

it('tells the owner about a new workspace with the lead only', async () => {
  workspaces.openWorkspace.mockResolvedValue({ status: 'ok', created: true, row: ROW });
  const req = { ip: '203.0.113.5', timetableSignIn: { email: ROW.email, code: {}, create: {} } };
  await controller.verify(req, makeRes());
  expect(notifyOwner).toHaveBeenCalledTimes(1);
  const [kind, payload] = notifyOwner.mock.calls[0];
  expect(kind).toBe('new_workspace');
  expect(payload).toMatchObject(LEAD);
  expect(JSON.stringify(payload)).not.toMatch(/Secret Group Name|ffff|203\.0\.113\.5|0000000000aa/);
});

it('tells the owner about a move request with the lead only', async () => {
  workspaces.markRequest.mockResolvedValue(ROW);
  await controller.moveRequest({ workspace: { id: ROW.id } }, makeRes());
  const [kind, payload] = notifyOwner.mock.calls[0];
  expect(kind).toBe('move_request');
  expect(payload).toMatchObject(LEAD);
  expect(JSON.stringify(payload)).not.toMatch(/Secret Group Name|ffff|203\.0\.113\.5|0000000000aa/);
});
