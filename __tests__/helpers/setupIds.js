// A timetable setup with every id replaced by its place, so two setups that
// differ only in their ids compare equal: days, groups, people, places,
// activities and rules by position, breaks by where their id first appears.
// Every reference (a rule's target, a window's day, a break's groups, an
// order rule's first lessons, avoid_after's break) is rewritten the same way.

const TARGET = { activityIds: 'activity', peopleIds: 'person', groupIds: 'group', placeIds: 'place' };

function withoutIds(setup) {
  const maps = {};
  const index = (key, list) => {
    maps[key] = new Map((list || []).map((x, i) => [x.id, `${key}${i}`]));
  };
  index('day', setup.days);
  index('group', setup.groups);
  index('person', setup.people);
  index('place', setup.places);
  index('activity', setup.activities);
  index('rule', setup.rules);
  maps.break = new Map();
  for (const d of setup.days || []) {
    for (const b of d.breaks || []) if (!maps.break.has(b.id)) maps.break.set(b.id, `break${maps.break.size}`);
  }
  const id = (key, value) => (maps[key].has(value) ? maps[key].get(value) : `unknown:${value}`);
  const ids = (key, list) => (Array.isArray(list) ? list.map((v) => id(key, v)) : list);

  const rule = (r) => {
    const out = { ...r, id: id('rule', r.id) };
    if (r.target && typeof r.target === 'object') {
      out.target = {};
      for (const [k, list] of Object.entries(r.target)) out.target[k] = TARGET[k] ? ids(TARGET[k], list) : list;
    }
    if (r.params && typeof r.params === 'object') {
      const p = { ...r.params };
      if (Array.isArray(p.windows)) {
        p.windows = p.windows.map((w) => (w && w.dayId != null ? { ...w, dayId: id('day', w.dayId) } : w));
      }
      if (Array.isArray(p.beforeActivityIds)) p.beforeActivityIds = ids('activity', p.beforeActivityIds);
      if (p.breakId != null) p.breakId = id('break', p.breakId);
      out.params = p;
    }
    return out;
  };

  return {
    ...setup,
    days: (setup.days || []).map((d) => ({
      ...d,
      id: id('day', d.id),
      breaks: (d.breaks || []).map((b) => ({
        ...b,
        id: id('break', b.id),
        ...(Array.isArray(b.groupIds) ? { groupIds: ids('group', b.groupIds) } : {}),
      })),
    })),
    groups: (setup.groups || []).map((g) => ({ ...g, id: id('group', g.id) })),
    people: (setup.people || []).map((p) => ({ ...p, id: id('person', p.id) })),
    places: (setup.places || []).map((p) => ({ ...p, id: id('place', p.id) })),
    activities: (setup.activities || []).map((a) => ({
      ...a,
      id: id('activity', a.id),
      groupIds: ids('group', a.groupIds),
      peopleIds: ids('person', a.peopleIds),
      ...(a.placeId != null ? { placeId: id('place', a.placeId) } : {}),
    })),
    rules: (setup.rules || []).map(rule),
  };
}

module.exports = { withoutIds };
