// The Excel download of a free timetable: an "All" sheet with every lesson,
// then one sheet per class, teacher or room, read back with ExcelJS. Names are
// made up. A name can never become a formula, and sheet names are always ones
// Excel accepts.

const ExcelJS = require('exceljs');
const { timetableXlsx, sheetNames, safeText } = require('../../../../services/timetable/exportXlsx');
const { birchSetup, birchWeek, campSetup, at } = require('./setupFixtures');

async function read(buffer) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(buffer);
  return book;
}
const cells = (sheet) => {
  const out = [];
  sheet.eachRow((row) => row.eachCell((cell) => out.push(cell)));
  return out;
};
const texts = (sheet) => cells(sheet).map((c) => c.text);
const rowValues = (sheet, n) => sheet.getRow(n).values.slice(1);

const twoClasses = () => {
  const setup = birchSetup();
  setup.groups.push({ id: 'g5', name: 'Grade 5' });
  setup.places.push({ id: 'lab', name: 'Science Lab' });
  setup.activities.push({ id: 'g5-science', name: 'Science', groupIds: ['g5'], peopleIds: ['test-teacher'], placeId: 'lab', perWeek: 1 });
  const sessions = [
    ...birchWeek(),
    { courseId: 'g5-science', sessionIndex: 0, classGroupId: 'g5', courseName: 'Science', day: 2, startMin: at(10, 30), endMin: at(11, 10), teacherId: 'test-teacher', roomId: 'lab' },
  ];
  return { setup, sessions };
};

const make = (o = {}) => {
  const { setup, sessions } = twoClasses();
  return timetableXlsx({ title: 'Option 1: Fewest gaps', schoolName: 'Birch Lane School', setup, sessions, view: 'class', ...o });
};

describe('timetableXlsx', () => {
  it('has "All" and then one sheet per class, in the setup\'s order', async () => {
    const book = await read(await make());
    expect(book.worksheets.map((s) => s.name)).toEqual(['All', 'Grade 4', 'Grade 5']);
  });

  it('lists every lesson on "All", in the template\'s words', async () => {
    const book = await read(await make());
    const all = book.getWorksheet('All');
    expect(all.getCell('A1').text).toBe('Option 1: Fewest gaps');
    expect(all.getCell('A2').text).toBe('Birch Lane School');
    expect(rowValues(all, 4)).toEqual(['Day', 'Start', 'End', 'Subject', 'Class', 'Teacher', 'Room']);
    expect(rowValues(all, 5)).toEqual(['Monday', '8:30 AM', '9:10 AM', 'Math', 'Grade 4', 'Test Teacher']);
    const gym = [...Array(all.rowCount).keys()].map((i) => rowValues(all, i + 1)).find((r) => r[3] === 'Gym');
    expect(gym).toEqual(['Monday', '9:50 AM', '10:30 AM', 'Gym', 'Grade 4', 'Mr. Patel', 'Gym']);
    // 8 lessons for Grade 4 and 1 for Grade 5, under the header row.
    expect(all.rowCount).toBe(4 + 9);
  });

  it('draws each class\'s week: times down, days across, the teacher and room in each lesson', async () => {
    const book = await read(await make());
    const g4 = book.getWorksheet('Grade 4');
    expect(g4.getCell('A1').text).toBe('Option 1: Fewest gaps');
    expect(g4.getCell('A2').text).toBe('Class: Grade 4');
    expect(rowValues(g4, 4)).toEqual(['Time', 'Monday', 'Tuesday', 'Wednesday']);
    expect(rowValues(g4, 5)[0]).toBe('8:30 AM–9:10 AM');
    expect(rowValues(g4, 5).slice(1)).toEqual(['Math\nTest Teacher', 'Math\nTest Teacher', 'Math\nTest Teacher']);
    const gymRow = rowValues(g4, 7);
    expect(gymRow[0]).toBe('9:50 AM–10:30 AM');
    expect(gymRow[1]).toBe('Gym\nMr. Patel\nGym');
  });

  it('makes one sheet per teacher, and per room, for those views', async () => {
    const byTeacher = await read(await make({ view: 'teacher' }));
    expect(byTeacher.worksheets.map((s) => s.name)).toEqual(['All', 'Mr. Patel', 'Test Teacher']);
    expect(byTeacher.getWorksheet('Test Teacher').getCell('A2').text).toBe('Teacher: Test Teacher');
    expect(texts(byTeacher.getWorksheet('Test Teacher'))).toContain('Science\nGrade 5\nScience Lab');
    const byRoom = await read(await make({ view: 'room' }));
    expect(byRoom.worksheets.map((s) => s.name)).toEqual(['All', 'Gym', 'Science Lab']);
    expect(byRoom.getWorksheet('Science Lab').getCell('A2').text).toBe('Room: Science Lab');
  });

  it('uses a camp\'s words', async () => {
    const { setup, sessions } = twoClasses();
    setup.template = 'camp';
    const book = await read(await timetableXlsx({ title: 'Week 1', schoolName: null, setup, sessions, view: 'teacher' }));
    const all = book.getWorksheet('All');
    expect(all.getCell('A2').text).toBe('');
    expect(rowValues(all, 4)).toEqual(['Day', 'Start', 'End', 'Activity', 'Group', 'Leader', 'Place']);
    expect(book.getWorksheet('Mr. Patel').getCell('A2').text).toBe('Leader: Mr. Patel');
  });

  it('lists the days by their number, as the web and the PDF do, whatever their order in the setup', async () => {
    // A camp whose Day 3 was deleted and a day added after it: the list is 1, 3, 2.
    const setup = campSetup();
    setup.days = [setup.days[0], { ...setup.days[2], id: 'day-3', label: 'Day 3', iso: 3 }, setup.days[1]];
    const swim = (sessionIndex, day) => ({ courseId: 'otters-swim', sessionIndex, courseName: 'Swimming', classGroupId: 'otters', teacherId: 'sam', roomId: 'pool', day, startMin: at(10), endMin: at(11) });
    const sessions = [swim(0, 3), swim(1, 1), swim(2, 2)];
    const book = await read(await timetableXlsx({ title: 'Week 1', schoolName: null, setup, sessions, view: 'class' }));
    const all = book.getWorksheet('All');
    expect([5, 6, 7].map((r) => rowValues(all, r)[0])).toEqual(['Day 1', 'Day 2', 'Day 3']);
    // The class's own sheet has its days across in the same order.
    const otters = texts(book.getWorksheet('Otters'));
    expect(otters.indexOf('Day 1')).toBeLessThan(otters.indexOf('Day 2'));
    expect(otters.indexOf('Day 2')).toBeLessThan(otters.indexOf('Day 3'));
  });

  it('never makes a sheet for a lesson nobody leads', async () => {
    const { setup, sessions } = twoClasses();
    sessions.push({ ...sessions[0], courseId: 'g4-math', sessionIndex: 9, teacherId: 'nobody:g4-math', day: 3, startMin: at(12, 30), endMin: at(13, 10) });
    const book = await read(await timetableXlsx({ title: 'T', setup, sessions, view: 'teacher' }));
    expect(book.worksheets.map((s) => s.name)).toEqual(['All', 'Mr. Patel', 'Test Teacher']);
  });

  it('never lets a name become a formula', async () => {
    const { setup, sessions } = twoClasses();
    const hostile = ['=HYPERLINK("http://example.test","x")', '+1+1', '-2+3', '@SUM(A1)', '\tTabbed', '\rReturn'];
    setup.groups[0].name = hostile[0];
    setup.people[0].name = hostile[1];
    setup.people[1].name = hostile[2];
    setup.places[0].name = hostile[3];
    setup.activities[1].name = hostile[4];
    setup.activities[2].name = hostile[5];
    const book = await read(await timetableXlsx({ title: '=1+1', schoolName: '@school', setup, sessions, view: 'class' }));
    for (const sheet of book.worksheets) {
      for (const cell of cells(sheet)) {
        expect(cell.type).not.toBe(ExcelJS.ValueType.Formula);
        expect(cell.formula).toBeUndefined();
        expect(/^[=+\-@\t\r]/.test(cell.text)).toBe(false);
      }
    }
    const all = book.getWorksheet('All');
    expect(all.getCell('A1').text).toBe("'=1+1");
    expect(all.getCell('A2').text).toBe("'@school");
    // A lesson's cell starts with the lesson's name: that is what is guarded.
    const grid = texts(book.worksheets[1]);
    expect(grid).toContain("'\tTabbed\n-2+3");
    expect(book.worksheets[1].getCell('A2').text).toBe('Class: =HYPERLINK("http://example.test","x")');
    expect(texts(all)).toContain("'+1+1");
  });
});

describe('sheetNames', () => {
  it('drops the characters Excel refuses, and keeps to 31 characters', () => {
    const [name] = sheetNames(['Grade 4/5: [Room A] *?\\ new']);
    expect(name).toBe('Grade 45 Room A new');
    const [long] = sheetNames(['A very long class name that goes on and on']);
    expect(long).toHaveLength(31);
    expect(long).toBe('A very long class name that goe');
  });

  it('keeps names unique, whatever their case, and never "All"', () => {
    expect(sheetNames(['Art', 'art', 'ART', 'All', 'all'])).toEqual(['Art', 'art (2)', 'ART (3)', 'All (2)', 'all (3)']);
  });

  it('shortens a long name to fit its number', () => {
    const long = 'B'.repeat(40);
    const [first, second] = sheetNames([long, long]);
    expect(first).toBe('B'.repeat(31));
    expect(second).toBe(`${'B'.repeat(27)} (2)`);
    expect(second).toHaveLength(31);
  });

  it('names an empty or quoted name plainly, and avoids Excel\'s reserved name', () => {
    expect(sheetNames(['', '***', "'quoted'", 'History'])).toEqual(['Sheet', 'Sheet (2)', 'quoted', 'History (2)']);
  });

  it('gives Excel only names it accepts', async () => {
    const book = new ExcelJS.Workbook();
    const names = sheetNames(['[x]', 'a:b', 'c*d', 'e?f', 'g/h', 'i\\j', 'k'.repeat(50), 'Grade 4', 'grade 4', "'x'"]);
    for (const n of names) {
      expect(n.length).toBeLessThanOrEqual(31);
      expect(/[[\]:*?/\\]/.test(n)).toBe(false);
      book.addWorksheet(n);
    }
    await read(await book.xlsx.writeBuffer());
  });
});

describe('safeText', () => {
  it('puts an apostrophe before text that a spreadsheet would read as a formula', () => {
    expect(safeText('=A1')).toBe("'=A1");
    expect(safeText('+A1')).toBe("'+A1");
    expect(safeText('-A1')).toBe("'-A1");
    expect(safeText('@A1')).toBe("'@A1");
    expect(safeText('\tA1')).toBe("'\tA1");
    expect(safeText('\rA1')).toBe("'\rA1");
    expect(safeText('Math')).toBe('Math');
    expect(safeText('Grade 4 = best')).toBe('Grade 4 = best');
    expect(safeText(null)).toBe('');
  });
});
