// What is asked of the model, and what is believed of its answer. The model is
// a stub throughout. Made-up people only.
const { buildQuestion, mapSheet, remapSheet, readAnswer, valueOf } = require('../../../../services/listImport/mapper');
const { describeSheet, otherHeadingRows } = require('../../../../services/listImport/headings');

const rowsOf = (text) => text.split('\n').map((line) => { const r = line.split('|').map((c) => c.trim()); while (r.length && !r[r.length - 1]) r.pop(); return r; });
const STUDENTS = { fileName: 'our kids.csv', sheetName: null, rows: rowsOf(`Learner|Stage|Contact A|Sex
Amina Test|Gr. 4|l@example.test|Girl
Yusuf Sample|Gr. 5|s@example.test|Boy
Sara Example|Senior|t@example.test|Girl
Zayd Test|Gr. 9|u@example.test|n/a`) };
const good = {
  kind: 'students', headerRow: 1,
  columns: [{ index: 0, field: 'name', confidence: 0.95 }, { index: 1, field: 'grade', confidence: 0.8 }, { index: 2, field: 'motherEmail', confidence: 0.7 }, { index: 3, field: 'gender', confidence: 1 }],
  valueMaps: { grade: [{ from: 'Gr. 4', to: '4' }, { from: 'Senior', to: 'SK' }], gender: [{ from: 'Girl', to: 'female' }], role: [] }, nameOrder: 'first_last',
};
const used = { model: 'a-model', inputTokens: 900, cachedInputTokens: 0, outputTokens: 200, ms: 1200 };
const says = (answer) => jest.fn().mockResolvedValue({ ok: true, answer, ...used });
const changed = (more) => ({ ...good, ...more });

describe('the question', () => {
  it('is the names, the headings and the first rows as typed, and nothing else', () => {
    const { system, user, schema } = buildQuestion(STUDENTS, describeSheet(STUDENTS.rows, 1));
    expect(JSON.parse(user)).toEqual({
      fileName: 'our kids.csv', sheetName: null, headingRow: 1, rowCount: 4,
      columns: [{ index: 0, heading: 'Learner' }, { index: 1, heading: 'Stage' }, { index: 2, heading: 'Contact A' }, { index: 3, heading: 'Sex' }],
      rows: [
        { row: 2, cells: ['Amina Test', 'Gr. 4', 'l@example.test', 'Girl'] }, { row: 3, cells: ['Yusuf Sample', 'Gr. 5', 's@example.test', 'Boy'] },
        { row: 4, cells: ['Sara Example', 'Senior', 't@example.test', 'Girl'] }, { row: 5, cells: ['Zayd Test', 'Gr. 9', 'u@example.test', 'n/a'] },
      ],
    });
    expect(system).toMatch(/motherEmail/);
    expect(system).toMatch(/first rows exactly as the school typed them/);
    expect(Object.keys(schema.properties)).toEqual(['kind', 'headerRow', 'columns', 'valueMaps', 'nameOrder']);
  });

  it('is 25 rows at most, blank ones not counted, and leaves out empty columns', () => {
    const rows = [['Name', '', 'Grade', 'Bus'], [], ...Array.from({ length: 40 }, (_, i) => [`Test Person${i}`, '', '4'])];
    const sent = JSON.parse(buildQuestion({ fileName: 'a.csv', sheetName: null, rows }, describeSheet(rows, 1)).user);
    expect(sent.columns.map((c) => c.index)).toEqual([0, 2]);
    expect(sent.rows).toHaveLength(25);
    expect(sent.rows[0]).toEqual({ row: 3, cells: ['Test Person0', '4'] });
    expect(sent.rowCount).toBe(40);
  });

  it('cuts a long cell at 200 characters, and a very wide sheet to fewer rows', () => {
    const wide = { fileName: `${'f'.repeat(300)}.csv`, sheetName: 's'.repeat(900), rows: [Array.from({ length: 90 }, (_, i) => `Name ${i} ${'h'.repeat(400)}`), ...Array.from({ length: 30 }, () => Array.from({ length: 90 }, () => `${'x'.repeat(199)}😀 and more`))] };
    const { user } = buildQuestion(wide, describeSheet(wide.rows, 1));
    const sent = JSON.parse(user);
    expect(user.length).toBeLessThanOrEqual(40_000);
    expect(sent.columns).toHaveLength(60);
    expect(sent.rows.length).toBeGreaterThan(0);
    expect(sent.rows.length).toBeLessThan(25);
    for (const text of [sent.fileName, sent.sheetName, ...sent.columns.map((c) => c.heading), ...sent.rows.flatMap((r) => r.cells)]) { expect(text.length).toBeLessThanOrEqual(200); expect(text.isWellFormed()).toBe(true); }
  });

  it('every object in the schema is closed and requires all it has, as strict mode demands', () => {
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'object') { expect(node.additionalProperties).toBe(false); expect(node.required).toEqual(Object.keys(node.properties)); }
      Object.values(node).forEach(walk);
    };
    walk(buildQuestion(STUDENTS, describeSheet(STUDENTS.rows)).schema);
  });
});

describe('a good answer', () => {
  it('becomes the mapping, with our own reading of the values first and the model filling what we cannot read', async () => {
    const ask = says(good);
    const sheet = await mapSheet({ ...STUDENTS }, { ask });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(sheet).toMatchObject({
      kind: 'students', kindSource: 'ai', headerRow: 1, rowCount: 4, mapping: { 0: 'name', 1: 'grade', 2: 'motherEmail', 3: 'gender' },
      ai: { used: true, model: 'a-model', inputTokens: 900, outputTokens: 200, ms: 1200 },
    });
    expect(sheet.columns.map((c) => c.confidence)).toEqual([0.95, 0.8, 0.7, 1]);
    // "Senior" is the model's reading; "Gr. 9" is no grade here.
    expect(sheet.valueMaps).toEqual({ grade: { 'Gr. 4': '4', 'Gr. 5': '5', 'Gr. 9': null, Senior: 'SK' }, gender: { Girl: 'female', Boy: 'male', 'n/a': null } });
    expect(sheet.nameOrder).toBe('first_last');
  });

  it('fills in a value we could not read ourselves, and only with what it may become', async () => {
    const rows = rowsOf('Student|Grade\nAmina Test|Kindergarten\nYusuf Test|K\nSara Test|4\nOmar Test|4\nZayd Test|Owls');
    const answer = changed({ columns: good.columns.slice(0, 2), valueMaps: { grade: [{ from: 'Kindergarten', to: 'SK' }, { from: 'K', to: '12' }, { from: 'Owls', to: '4' }, { from: 'Bears', to: '4' }], gender: [], role: [] } });
    expect((await mapSheet({ fileName: 'a.csv', sheetName: null, rows }, { ask: says(answer) })).valueMaps).toEqual({ grade: { 4: '4', K: null, Kindergarten: 'SK', Owls: '4' } });
  });

  it('a grade we read as outside JK to 8 stays out, whatever the model says; the admin may say otherwise', async () => {
    const rows = rowsOf('Student|Grade\nAmina Test|Grade 9\nYusuf Test|Nursery\nSara Test|12B\nOmar Test|Owls');
    const grade = [{ from: 'Grade 9', to: '8' }, { from: 'Nursery', to: 'JK' }, { from: '12B', to: '2' }, { from: 'Owls', to: '3' }];
    const sheet = await mapSheet({ fileName: 'a.csv', sheetName: null, rows }, { ask: says(changed({ columns: good.columns.slice(0, 2), valueMaps: { grade, gender: [], role: [] } })) });
    expect(sheet.valueMaps).toEqual({ grade: { 'Grade 9': null, Nursery: null, '12B': null, Owls: '3' } });
    expect(remapSheet({ kind: 'students', rows, headerRow: 1, mapping: sheet.mapping, previous: { grade: { Nursery: 'JK' } } }, sheet.columns).valueMaps.grade.Nursery).toBe('JK');
  });

  it('never makes an administrator on the word of the model', async () => {
    const rows = rowsOf('Name|Email|Role\nAmina Test|a@example.test|Principal\nYusuf Test|b@example.test|Secretary\nSara Test|c@example.test|Resource\nOmar Test|d@example.test|Teacher\nHana Test|e@example.test|Teacher');
    const answer = {
      kind: 'staff', headerRow: 1, columns: [{ index: 0, field: 'fullName', confidence: 1 }, { index: 1, field: 'email', confidence: 1 }, { index: 2, field: 'role', confidence: 1 }],
      valueMaps: { grade: [], gender: [], role: [{ from: 'Principal', to: 'TEACHER' }, { from: 'Secretary', to: 'ADMIN' }, { from: 'Resource', to: 'TEACHER' }] },
    };
    expect((await mapSheet({ fileName: 'staff.csv', sheetName: null, rows }, { ask: says(answer) })).valueMaps).toEqual({ role: { Principal: 'ADMIN', Secretary: null, Resource: 'TEACHER', Teacher: 'TEACHER' } });
  });

  it('may move the heading row, only to one that reads like headings', async () => {
    const rows = rowsOf('Student information|Class list\nLearner|Grade|Email\nAmina Test|4|a@example.test');
    const columns = [{ index: 0, field: 'name', confidence: 1 }, { index: 1, field: 'grade', confidence: 1 }];
    const at = async (headerRow) => (await mapSheet({ fileName: 'a.csv', sheetName: null, rows, described: describeSheet(rows, 1), others: otherHeadingRows(rows, 1) }, { ask: says(changed({ headerRow, columns })) }));
    expect(await at(2)).toMatchObject({ headerRow: 2, rowCount: 1, kind: 'students' });
    expect((await at(2)).columns[0].heading).toBe('Learner');
    expect(await at(3)).toMatchObject({ headerRow: 1 });
  });
});

describe('an answer that is only partly right', () => {
  const rows3 = STUDENTS.rows.map((row, i) => [row[0], ['Zone', 'north', 'south', 'east', 'west'][i], row[2]]); // headings only the model could place
  const read = (more) => readAnswer(changed(more), describeSheet(rows3, 1));
  it.each([
    ['a field that is not on the list', [{ index: 0, field: 'name', confidence: 1 }, { index: 1, field: 'password', confidence: 1 }], { 0: 'name' }],
    ["another kind's field", [{ index: 0, field: 'name', confidence: 1 }, { index: 2, field: 'email', confidence: 1 }], { 0: 'name' }],
    ['a column that is not there', [{ index: 0, field: 'name', confidence: 1 }, { index: 44, field: 'grade', confidence: 1 }, { index: -1, field: 'oen', confidence: 1 }], { 0: 'name' }],
    ['a field the content cannot be', [{ index: 0, field: 'name', confidence: 1 }, { index: 2, field: 'motherPhone', confidence: 1 }], { 0: 'name' }],
    ['one field twice: the surer one', [{ index: 0, field: 'name', confidence: 0.4 }, { index: 1, field: 'name', confidence: 0.9 }], { 1: 'name' }],
    ['one column twice', [{ index: 0, field: 'name', confidence: 0.9 }, { index: 0, field: 'homeroomTeacher', confidence: 0.5 }], { 0: 'name' }],
    ['rubbish among the columns', [null, 7, { index: '0', field: 'name' }, { index: 0, field: 'name', confidence: 'high' }], { 0: 'name' }],
  ])('drops %s', (_what, columns, mapping) => expect(read({ columns }).mapping).toEqual(mapping));

  it('a confidence stays between 0 and 1', () => {
    expect(read({ columns: [{ index: 0, field: 'name', confidence: 7 }, { index: 1, field: 'grade', confidence: -1 }] }).confidence).toEqual({ 0: 1, 1: 0 });
  });

  it('a column the model left alone stays alone: it has seen what is in it', () => {
    const rows = rowsOf('Name|Grade|Email|Birth date\nAmina Test|4|a@example.test|2016-05-01');
    expect(readAnswer(changed({ columns: [{ index: 0, field: 'name', confidence: 1 }, { index: 1, field: 'grade', confidence: 1 }, { index: 3, field: null, confidence: 0.9 }] }), describeSheet(rows)).mapping).toEqual({ 0: 'name', 1: 'grade' });
  });

  it('rubbish among the values and the order of the names is dropped', () => {
    const valueMaps = { grade: [null, 7, { from: 4, to: '4' }, { from: 'Gr. 9', to: '9' }, { from: ' Owls  A ', to: '5' }], gender: 'x', role: [{ from: 'Head', to: 'ADMIN' }, { from: 'Helper', to: 'TEACHER' }] };
    expect(read({ valueMaps }).suggested).toEqual({ grade: { 'Owls A': '5' }, gender: {}, role: { Helper: 'TEACHER' } });
    for (const nameOrder of ['sideways', 7, undefined, null]) expect(read({ nameOrder }).nameOrder).toBe(null);
  });

  it('several columns may make up an address', () => {
    const rows = rowsOf('Name|Street|City\nAmina Test|12 Test St|Maple');
    const columns = [{ index: 0, field: 'name', confidence: 1 }, { index: 1, field: 'address', confidence: 1 }, { index: 2, field: 'address', confidence: 1 }];
    expect(readAnswer(changed({ columns }), describeSheet(rows)).mapping).toEqual({ 0: 'name', 1: 'address', 2: 'address' });
  });
});

describe('the rules take over', () => {
  const clean = { fileName: 'students.csv', sheetName: null, rows: rowsOf('Student Name|Grade|Mother Email\nAmina Test|4|l@example.test') };
  const byRules = { kind: 'students', kindSource: 'rules', mapping: { 0: 'name', 1: 'grade', 2: 'motherEmail' }, valueMaps: { grade: { 4: '4' } } };

  it.each(['TIMEOUT', 'NETWORK', 'HTTP_429', 'BAD_ANSWER', 'NO_KEY'])('when the model fails: %s', async (reason) => {
    const sheet = await mapSheet(clean, { ask: jest.fn().mockResolvedValue({ ok: false, reason, ms: 5 }) });
    expect(sheet).toMatchObject({ ...byRules, ai: { used: false, reason } });
  });

  it.each([
    ['not an object', 'hello'], ['null', null], ['no columns', { kind: 'students' }], ['a kind we do not have', { ...good, kind: 'parents' }],
    ['"skip", which is the admin\'s word', { ...good, kind: 'skip' }], ['a kind with not one usable column', { ...good, columns: [{ index: 0, field: 'nope', confidence: 1 }] }],
  ])('when the answer is %s, and the tokens it used are kept', async (_what, answer) => {
    expect(await mapSheet(clean, { ask: says(answer) })).toMatchObject({ ...byRules, ai: { used: false, reason: 'BAD_ANSWER', inputTokens: 900 } });
  });

  it('when nobody may be asked', async () => {
    expect(await mapSheet(clean, { refused: 'AI_LIMIT_SCHOOL_MONTHLY' })).toMatchObject({ ...byRules, ai: { used: false, reason: 'AI_LIMIT_SCHOOL_MONTHLY' } });
  });

  it('an unknown sheet is believed, and has no mapping', async () => {
    expect(await mapSheet(clean, { ask: says(changed({ kind: 'unknown', columns: [] })) })).toMatchObject({ kind: 'unknown', kindSource: 'ai', mapping: {}, valueMaps: {} });
  });
});

it("remapSheet keeps the admin's own choices for values that are still there", () => {
  const rows = rowsOf('Student|Grade\nAmina Test|Owls\nYusuf Test|4');
  const { columns } = describeSheet(rows);
  expect(remapSheet({ kind: 'students', rows, headerRow: 1, mapping: { 0: 'name', 1: 'grade' }, previous: { grade: { Owls: '5', Bears: '6', 4: '7' } } }, columns).valueMaps)
    .toEqual({ grade: { 4: '7', Owls: '5' } });
  // "None of these" is a choice as well.
  expect(remapSheet({ kind: 'students', rows, headerRow: 1, mapping: { 1: 'grade' }, previous: { grade: { 4: null } } }, columns).valueMaps).toEqual({ grade: { 4: null, Owls: null } });
});

it('valueOf reads a cell by the maps, then by our own readers', () => {
  const maps = { grade: { Owls: '5', 4: null, 'Gr. 6': '6' } };
  expect(['Owls', ' Owls ', '4', 'Gr. 6', 'Grade 7', 'Bears', ''].map((raw) => valueOf('grade', raw, maps))).toEqual(['5', '5', null, '6', '7', null, null]);
  expect(valueOf('gender', 'Girl', {})).toBe('female');
});

describe('the order names are written in', () => {
  const sheet = (names, heading = 'Student') => ({ fileName: 'a.csv', sheetName: null, rows: rowsOf([`${heading}|Grade`, ...names.map((n) => `${n}|4`)].join('\n')) });
  const told = async (names, nameOrder) => (await mapSheet(sheet(names), { ask: says(changed({ columns: good.columns.slice(0, 2), nameOrder })) })).nameOrder;
  it("is the model's word, or by the commas, or the usual one", async () => {
    expect(await told(['Test Amina', 'Sample Yusuf'], 'last_first')).toBe('last_first');
    expect(await told(['Test, Amina', 'Sample, Yusuf'], null)).toBe('last_first');
    expect(await told(['Amina Test', 'Yusuf Sample'], null)).toBe('first_last');
    expect((await mapSheet(sheet(['Test, Amina', 'Sample, Yusuf']), { refused: 'NO_KEY' })).nameOrder).toBe('last_first');
  });
  it('is told of a staff list the same way', async () => {
    const staff = (name) => ({ fileName: 'staff.csv', sheetName: null, rows: rowsOf(`Name|Email|Role\n${name}|a@example.test|Teacher`) });
    expect((await mapSheet(staff('Test, Amina'), { refused: 'NO_KEY' })).nameOrder).toBe('last_first');
    const answer = { kind: 'staff', headerRow: 1, columns: [{ index: 0, field: 'fullName', confidence: 1 }, { index: 1, field: 'email', confidence: 1 }], valueMaps: {}, nameOrder: 'last_first' };
    expect((await mapSheet(staff('Khan Amina'), { ask: says(answer) })).nameOrder).toBe('last_first');
  });

  it('is nothing where no column holds whole names, or on another kind of list', async () => {
    const halves = { fileName: 'a.csv', sheetName: null, rows: rowsOf('First Name|Last Name|Grade\nAmina|Test|4') };
    expect((await mapSheet(halves, { refused: 'NO_KEY' })).nameOrder).toBe(null);
    const classes = { fileName: 'classes.csv', sheetName: null, rows: rowsOf('Subject|Grade|Teacher\nMath|4|Test, Amina') };
    expect((await mapSheet(classes, { refused: 'NO_KEY' })).nameOrder).toBe(null);
  });
});
