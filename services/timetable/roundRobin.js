// A round robin's games, made by code and never by the AI (design 6b). Pure.
//
//   expandPairings(setup) -> activities[]
//
// One activity per pair of teams: a combined lesson that occupies both teams
// (groupIds [a, b]), led by any one of the pairing's officials, in the next
// place in turn, perPair times a week. Its id is the slugId of its name
// ("Lions vs Tigers" -> "lions-vs-tigers"), kept clear of every id already in
// the setup, so the same setup always gives the same games.

const { slugId, takenIds } = require('./names');

/**
 * Every pair once, round by round (the circle method): no team plays twice in
 * one round, so a round's games can share the day. Each pair keeps the order
 * its teams have in `ids`.
 */
function roundRobinPairs(ids) {
  const teams = [...new Set(ids)];
  const position = new Map(teams.map((id, i) => [id, i]));
  let ring = teams.length % 2 ? [...teams, null] : [...teams];
  const n = ring.length;
  const out = [];
  for (let round = 0; round < n - 1; round++) {
    for (let i = 0; i < n / 2; i++) {
      const a = ring[i];
      const b = ring[n - 1 - i];
      if (a === null || b === null) continue;
      out.push(position.get(a) < position.get(b) ? [a, b] : [b, a]);
    }
    ring = [ring[0], ring[n - 1], ...ring.slice(1, n - 1)];
  }
  return out;
}

function expandPairings(setup) {
  const p = setup && setup.pairings;
  if (!p || p.mode !== 'round_robin' || !Array.isArray(p.groupIds)) return [];
  const nameOf = new Map((setup.groups || []).map((g) => [g.id, g.name]));
  const places = Array.isArray(p.placeIds) ? p.placeIds : [];
  const people = Array.isArray(p.peopleIds) ? p.peopleIds : [];
  const taken = takenIds(setup);
  return roundRobinPairs(p.groupIds).map(([a, b], k) => {
    const name = `${nameOf.get(a) || a} vs ${nameOf.get(b) || b}`;
    const id = slugId(name, taken, 'game');
    taken.add(id);
    const game = { id, name, groupIds: [a, b], peopleIds: [...people], perWeek: p.perPair, minutes: p.minutes };
    if (places.length) game.placeId = places[k % places.length];
    return game;
  });
}

module.exports = { expandPairings, roundRobinPairs };
