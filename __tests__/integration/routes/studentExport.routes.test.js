// Students → Export: the columns on offer, the file, and who may have it. Made-up people only.
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({}) } })) }));

const ExcelJS = require('exceljs');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { columnsFor } = require('../../../services/students/exportStudents');

const SCHOOL = 'ALHAADIACADEMY';
const ADMIN = '550e8400-e29b-41d4-a716-446655440000';
const TEACHER = '550e8400-e29b-41d4-a716-446655440010';

describe('Integration: exporting students', () => {
  let pool, yearId, amira, zed, kay;
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const student = async (fields) => {
    const all = { school: SCHOOL, school_year_id: yearId, ...fields };
    const keys = Object.keys(all);
    const marks = keys.map((_, i) => '$' + (i + 1)).join(', ');
    return (await one(`INSERT INTO students (${keys.join(', ')}) VALUES (${marks}) RETURNING student_id`, Object.values(all))).student_id;
  };
  const columns = async () => (await authenticatedRequest('get', '/api/students/export/columns').expect(200)).body.data.columns;
  const ask = (body) => authenticatedRequest('post', '/api/students/export').send(body);
  const csv = async (studentIds, keys) => {
    const res = await ask({ studentIds, columns: keys, format: 'csv' }).expect(200);
    expect(res.text.startsWith('\uFEFF')).toBe(true);
    return res.text.slice(1).trimEnd().split('\r\n');
  };

  beforeAll(() => { getApp(); pool = getTestPool(); });
  beforeEach(async () => {
    for (const [id, email, first, role] of [[ADMIN, 'admin@example.test', 'Ada', 'ADMIN'], [TEACHER, 'teacher@example.test', 'Tess', 'TEACHER']]) {
      await pool.query(
        `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
         VALUES ($1, $2, $3, '!', $3, 'Example', $4, $5, true, true)`, [id, email, first, SCHOOL, role]);
    }
    yearId = (await one('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL])).school_year_id;
    zed = await student({ name: 'Zed Sample', grade: '1', oen: '012345678', date_of_birth: '2019-03-05', homeroom_teacher_id: TEACHER, mother_name: 'N/A' });
    amira = await student({
      name: 'Amira Sample', grade: '10', gender: 'female', mother_name: 'Mona Sample', mother_email: 'mona@example.test', mother_number: '555-0100',
      address: '1 Test St, "Unit 2"', student_email: 'amira@example.test', medical_notes: 'None known',
    });
    kay = await student({ name: '=SUM(1,2)', grade: 'JK' });
  });

  it('offers the office every column, with the usual ones marked', async () => {
    const list = await columns();
    expect(list.filter((c) => c.usual).map((c) => c.key)).toEqual(['name', 'grade', 'homeroom', 'motherName', 'motherEmail', 'motherNumber', 'fatherName', 'fatherEmail', 'fatherNumber']);
    expect(list.filter((c) => c.group === 'private').map((c) => c.key)).toEqual(['medicalNotes', 'healthCard']);
    expect(list.map((c) => c.key)).toContain('studentEmail');
    // A student's own address is only for people who look after accounts.
    expect((await columnsFor(SCHOOL, (permission) => permission !== 'users')).map((c) => c.key)).not.toContain('studentEmail');
  });

  it('writes the picked columns in their own order, by grade and then name', async () => {
    const lines = await csv([amira, zed, kay], ['motherName', 'name', 'grade', 'homeroom', 'dateOfBirth', 'address']);
    expect(lines).toEqual([
      'Name,Grade,Homeroom teacher,Date of birth,Address,Mother’s name',
      // A name that looks like a formula is never run as one.
      '"\'=SUM(1,2)",JK,,,,',
      'Zed Sample,1,Tess Example,2019-03-05,,',
      'Amira Sample,10,,,"1 Test St, ""Unit 2""",Mona Sample',
    ]);
  });

  it('a workbook keeps the zeros of an OEN, real dates, and formulas as text', async () => {
    const collect = (r, done) => {
      const parts = [];
      r.on('data', (d) => parts.push(d));
      r.on('end', () => done(null, Buffer.concat(parts)));
    };
    const res = await ask({ studentIds: [zed, kay], columns: ['name', 'grade', 'oen', 'dateOfBirth'], format: 'xlsx' }).buffer(true).parse(collect).expect(200);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(res.body);
    const sheet = workbook.getWorksheet('Students');
    expect(sheet.getRow(1).values.slice(1)).toEqual(['Name', 'Grade', 'Date of birth', 'OEN']);
    expect(sheet.getCell('A2').value).toBe('=SUM(1,2)');
    expect(sheet.getCell('A2').type).toBe(ExcelJS.ValueType.String);
    expect([sheet.getCell('B3').value, sheet.getCell('C3').value, sheet.getCell('D3').value]).toEqual([1, new Date('2019-03-05T00:00:00Z'), '012345678']);
  });

  it('names the guardians who are not the parents on the file, and the school’s own fields', async () => {
    const link = (name, email, number, relation) => pool.query(
      'INSERT INTO parent_students (student_id, parent_name, parent_email, parent_number, relation, school) VALUES ($1, $2, $3, $4, $5, $6)', [amira, name, email, number, relation, SCHOOL]);
    await link('Mona S.', 'MONA@example.test', null, 'Mother');
    await link('Aunt Example', 'aunt@example.test', '555-0111', 'Aunt');
    const { field_id: bus } = await one("INSERT INTO student_custom_fields (school, label, field_type, sort_order) VALUES ($1, 'Takes the bus', 'boolean', 0) RETURNING field_id", [SCHOOL]);
    await pool.query('UPDATE students_all SET custom_fields = $2 WHERE student_id = $1', [amira, JSON.stringify({ values: { [bus]: true }, notes: [] })]);
    expect((await columns()).at(-1)).toEqual({ key: `custom:${bus}`, label: 'Takes the bus', group: 'school', usual: false });
    expect(await csv([amira, zed], ['otherGuardians', `custom:${bus}`])).toEqual([
      'Other guardians,Takes the bus', ',', '"Aunt Example (Aunt), aunt@example.test, 555-0111",Yes',
    ]);
  });

  it('leaves a line in the activity log: who, how many and which columns, never a student', async () => {
    await csv([amira, zed], ['name', 'medicalNotes']);
    const row = await one("SELECT actor_user_id, summary, changes FROM audit_log WHERE action = 'student.export'");
    expect(row).toMatchObject({ actor_user_id: ADMIN, summary: 'Exported 2 students', changes: [{ after: 'Name, Medical notes' }] });
    expect(JSON.stringify(row)).not.toContain('Amira');
  });

  it('is for people who may export, not every teacher, and only for students of their own school and year', async () => {
    const teacher = { userId: TEACHER, email: 'teacher@example.test', username: 'Tess', role: 'TEACHER', school: SCHOOL };
    await authenticatedRequest('get', '/api/students/export/columns', teacher).expect(403);
    await authenticatedRequest('post', '/api/students/export', teacher).send({ studentIds: [amira], columns: ['name'] }).expect(403);
    const unknown = '550e8400-e29b-41d4-a716-446655449999';
    await ask({ studentIds: [amira, unknown], columns: ['name'] }).expect(409);
    const other = await student({ name: 'Other School', grade: '1', school: 'PLAYGROUND', school_year_id: null });
    await ask({ studentIds: [other], columns: ['name'] }).expect(409);
  });

  it('refuses what it can’t do in words', async () => {
    expect((await ask({ studentIds: [], columns: ['name'] }).expect(400)).body.message).toMatch(/no students/);
    expect((await ask({ studentIds: [amira], columns: [] }).expect(400)).body.message).toMatch(/at least one column/);
    expect((await ask({ studentIds: [amira], columns: ['name', 'password'] }).expect(400)).body.message).toMatch(/no longer there/);
    expect((await ask({ studentIds: [amira], columns: ['name'], format: 'pdf' }).expect(400)).body.message).toBe('Choose Excel or CSV');
    await authenticatedRequest('delete', `/api/students/${zed}`).expect(200);
    expect((await ask({ studentIds: [amira, zed], columns: ['name'] }).expect(409)).body.message).toMatch(/Refresh/);
  });
});
