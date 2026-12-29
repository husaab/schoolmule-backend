// What is asked of the model, and what is believed of its answer. The model is
// a stub throughout. Made-up people only.
const { buildQuestion, mapSheet, remapSheet, readAnswer, valueOf } = require('../../../../services/listImport/mapper');
const { describeSheet } = require('../../../../services/listImport/headings');

const rowsOf = (text) => text.split('\n').map((line) => { const r = line.split('|').map((c) => c.trim()); while (r.length && !r[r.length - 1]) r.pop(); return r; });
const STUDENTS = { fileName: 'our kids.csv', sheetName: null, rows: rowsOf(`Learner|Stage|Contact A|Sex
Amina Test|Gr. 4|l@example.test|Girl
Yusuf Sample|Gr. 5|s@example.test|Boy
Sara Example|Senior|t@example.test|Girl
Zayd Test|Gr. 9|u@example.test|n/a`) };
const good = {
  kind: 'students', headerRow: 1,
  columns: [{ index: 0, field: 'name', confidence: 0.95 }, { index: 1, field: 'grade', confidence: 0.8 }, { index: 2, field: 'motherEmail', confidence: 0.7 }, { index: 3, field: 'gender', confidence: 1 }],
  valueMaps: { grade: [{ from: 'Gr. 4', to: '4' }, { from: 'Senior', to: 'SK' }], gender: [{ from: 'Girl', to: 'female' }], role: [] }, notes: '',
};
const used = { model: 'a-model', inputTokens: 900, cachedInputTokens: 0, outputTokens: 200, ms: 1200 };
const says = (answer) => jest.fn().mockResolvedValue({ ok: true, answer, ...used });
const changed = (more) => ({ ...good, ...more });

describe('the question', () => {
  it('is the names, the heading row and the column profiles, and nothing else', () => {
    const { system, user, schema } = buildQuestion(STUDENTS, describeSheet(STUDENTS.rows, 1));
    expect(JSON.parse(user)).toEqual({
      fileName: 'our kids.csv', sheetName: null, headingRow: 1, rowCount: 4,
      columns: [
        { index: 0, heading: 'Learner', type: 'text', filled: 4, distinct: 4, shapes: expect.any(Array) },
        { index: 1, heading: 'Stage', type: 'text', filled: 4, distinct: 4, values: ['Gr. 4', 'Gr. 5', 'Gr. 9'] },
        { index: 2, heading: 'Contact A', type: 'email', filled: 4, distinct: 4 },
        { index: 3, heading: 'Sex', type: 'text', filled: 4, distinct: 3, values: ['Girl', 'Boy', 'n/a'] },
      ],
    });
    expect(system).toMatch(/motherEmail/);
    expect(user + system).not.toMatch(/Amina|Yusuf|Sara|Zayd|example\.test/);
    expect(Object.keys(schema.properties)).toEqual(['kind', 'headerRow', 'columns', 'valueMaps', 'notes']);
  });

  it('every object in the schema is closed and requires all it has, as strict mode demands', () => {
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'object') { expect(node.additionalProperties).toBe(false); expect(node.required).toEqual(Object.keys(node.properties)); }
      Object.values(node).forEach(walk);
    };
    walk(buildQuestion(STUDENTS, describeSheet(STUDENTS.rows)).schema);
  });

  it('scrubs what stands in the names and headings', () => {
    const rows = rowsOf('Student Name|Grade|Phone (or email amina@example.test)\nAmina Test|4|416-555-0100');
    const { user } = buildQuestion({ fileName: 'list 416-555-0100.csv', sheetName: 'a@example.test', rows }, describeSheet(rows, 1));
    expect(user).not.toMatch(/amina@|example\.test|555/);
    expect(JSON.parse(user)).toMatchObject({ fileName: 'list [hidden].csv', sheetName: '[hidden]' });
  });

  it('a person used as a heading, a tab or a file name is masked; an ordinary label is not', () => {
    const rows = rowsOf('Subject|Grade|Amina Test|Yusuf Al-Sample|Ms. Example|Legal Guardian|Bus Route\nMath|4|A|B|C|x|y\nArt|4|B|B|C|x|y');
    const asked = (fileName, sheetName) => JSON.parse(buildQuestion({ fileName, sheetName, rows }, describeSheet(rows, 1)).user);
    expect(asked('a.xlsx', null).columns.map((c) => c.heading)).toEqual(['Subject', 'Grade', 'Aaaaa Aaaa', 'Aaaaa Aa-Aaaaaa', 'Aa. Aaaaaaa', 'Legal Guardian', 'Aaa Aaaaa']);
    expect(asked('Amina Test.xlsx', 'Yusuf Sample')).toMatchObject({ fileName: 'Aaaaa Aaaa.xlsx', sheetName: 'Aaaaa Aaaaaa' });
    expect(asked('Class List 2026-2027.xlsx', 'Student Information')).toMatchObject({ fileName: 'Class List 2026-2027.xlsx', sheetName: 'Student Information' });
    expect(asked('our kids.csv', 'Sheet1')).toMatchObject({ fileName: 'our kids.csv', sheetName: 'Sheet1' });
  });

  it('is bounded: an empty column is left out and only the first 60 are asked about', () => {
    const wide = { fileName: 'a.csv', sheetName: null, rows: [Array.from({ length: 90 }, (_, i) => `Name ${i}`), Array.from({ length: 90 }, () => 'x')] };
    expect(JSON.parse(buildQuestion(wide, describeSheet(wide.rows, 1)).user).columns).toHaveLength(60);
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
    // "Senior" was never sent (it isn't a word lists are made of), so the model's word on it isn't taken; "Gr. 9" is no grade here.
    expect(sheet.valueMaps).toEqual({ grade: { 'Gr. 4': '4', 'Gr. 5': '5', 'Gr. 9': null, Senior: null }, gender: { Girl: 'female', Boy: 'male', 'n/a': null } });
  });

  it('fills in a value we sent and could not read ourselves', async () => {
    const rows = rowsOf('Student|Grade\nAmina Test|Kindergarten\nYusuf Test|Owls');
    const answer = changed({ columns: good.columns.slice(0, 2), valueMaps: { grade: [{ from: 'Kindergarten', to: 'SK' }, { from: 'Owls', to: '12' }, { from: 'Bears', to: '4' }], gender: [], role: [] } });
    expect((await mapSheet({ fileName: 'a.csv', sheetName: null, rows }, { ask: says(answer) })).valueMaps).toEqual({ grade: { Kindergarten: 'SK', Owls: null } });
  });

  it('never makes an administrator on the word of the model', async () => {
    const rows = rowsOf('Name|Email|Role\nAmina Test|a@example.test|Principal\nYusuf Test|b@example.test|Secretary\nSara Test|c@example.test|Resource');
    const answer = {
      kind: 'staff', headerRow: 1, notes: '', columns: [{ index: 0, field: 'fullName', confidence: 1 }, { index: 1, field: 'email', confidence: 1 }, { index: 2, field: 'role', confidence: 1 }],
      valueMaps: { grade: [], gender: [], role: [{ from: 'Principal', to: 'TEACHER' }, { from: 'Secretary', to: 'ADMIN' }, { from: 'Resource', to: 'TEACHER' }] },
    };
    expect((await mapSheet({ fileName: 'staff.csv', sheetName: null, rows }, { ask: says(answer) })).valueMaps).toEqual({ role: { Principal: 'ADMIN', Secretary: null, Resource: 'TEACHER' } });
  });

  it('may move the heading row, only to one that reads like headings', async () => {
    const rows = rowsOf('Student information|Class list\nLearner|Grade|Email\nAmina Test|4|a@example.test');
    const columns = [{ index: 0, field: 'name', confidence: 1 }, { index: 1, field: 'grade', confidence: 1 }];
    const at = async (headerRow) => (await mapSheet({ fileName: 'a.csv', sheetName: null, rows, headerRow: 1 }, { ask: says(changed({ headerRow, columns })) }));
    expect(await at(2)).toMatchObject({ headerRow: 2, rowCount: 1, kind: 'students' });
    expect((await at(2)).columns[0].heading).toBe('Learner');
    expect(await at(3)).toMatchObject({ headerRow: 1 });
  });
});

describe('an answer that is only partly right', () => {
  const read = (more) => readAnswer(changed(more), STUDENTS.rows, describeSheet(STUDENTS.rows, 1));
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

  it('several columns may make up an address', () => {
    const rows = rowsOf('Name|Street|City\nAmina Test|12 Test St|Maple');
    const columns = [{ index: 0, field: 'name', confidence: 1 }, { index: 1, field: 'address', confidence: 1 }, { index: 2, field: 'address', confidence: 1 }];
    expect(readAnswer(changed({ columns }), rows, describeSheet(rows)).mapping).toEqual({ 0: 'name', 1: 'address', 2: 'address' });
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
