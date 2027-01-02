// Unit: a round robin's games, made by code and never by the AI.

const { expandPairings, roundRobinPairs } = require('../../../../services/timetable/roundRobin');
const { leagueSetup } = require('./setupFixtures');

const pairKey = (ids) => [...ids].sort().join('+');

describe('expandPairings', () => {
  it('gives 15 games for 6 teams, two teams each, every pair once', () => {
    const games = expandPairings(leagueSetup());
    expect(games).toHaveLength(15);
    for (const g of games) expect(g.groupIds).toHaveLength(2);
    const keys = games.map((g) => pairKey(g.groupIds));
    expect(new Set(keys).size).toBe(15);
    const perTeam = {};
    for (const g of games) for (const id of g.groupIds) perTeam[id] = (perTeam[id] || 0) + 1;
    expect(Object.values(perTeam)).toEqual([5, 5, 5, 5, 5, 5]);
  });

  it('names each game "<A> vs <B>" with a stable id from the name', () => {
    const games = expandPairings(leagueSetup());
    for (const g of games) {
      expect(g.name).toMatch(/^[A-Z][a-z]+ vs [A-Z][a-z]+$/);
      expect(g.id).toBe(g.name.toLowerCase().replace(/ /g, '-'));
    }
    expect(games.map((g) => g.name)).toContain('Lions vs Tigers');
    expect(expandPairings(leagueSetup())).toEqual(games);
  });

  it('copies the officials, the lessons per pair and the length, and rotates through the places', () => {
    const setup = leagueSetup();
    setup.pairings.perPair = 2;
    const games = expandPairings(setup);
    for (const g of games) {
      expect(g.peopleIds).toEqual(['alex', 'jordan']);
      expect(g.perWeek).toBe(2);
      expect(g.minutes).toBe(60);
    }
    expect(games.map((g) => g.placeId).slice(0, 4)).toEqual(['north-field', 'south-field', 'north-field', 'south-field']);
    const north = games.filter((g) => g.placeId === 'north-field').length;
    expect([north, 15 - north]).toEqual([8, 7]);
  });

  it('leaves the place out when there are none, and keeps team order inside a game', () => {
    const setup = leagueSetup();
    setup.pairings.placeIds = [];
    const order = setup.pairings.groupIds;
    for (const g of expandPairings(setup)) {
      expect('placeId' in g).toBe(false);
      expect(order.indexOf(g.groupIds[0])).toBeLessThan(order.indexOf(g.groupIds[1]));
    }
  });

  it('handles an odd number of teams', () => {
    const setup = leagueSetup();
    setup.pairings.groupIds = setup.pairings.groupIds.slice(0, 5);
    expect(expandPairings(setup)).toHaveLength(10);
  });

  it('keeps ids unique against everything already in the setup', () => {
    const setup = leagueSetup();
    setup.activities.push({ id: 'lions-vs-tigers', name: 'Friendly', groupIds: ['lions', 'tigers'], peopleIds: [], perWeek: 1 });
    const games = expandPairings(setup);
    const game = games.find((g) => g.name === 'Lions vs Tigers');
    expect(game.id).toBe('lions-vs-tigers-2');
    expect(new Set(games.map((g) => g.id)).size).toBe(15);
  });

  it('gives nothing without a round robin', () => {
    const setup = leagueSetup();
    delete setup.pairings;
    expect(expandPairings(setup)).toEqual([]);
  });

  it('does not change the setup', () => {
    const setup = leagueSetup();
    const before = JSON.stringify(setup);
    expandPairings(setup);
    expect(JSON.stringify(setup)).toBe(before);
  });
});

describe('roundRobinPairs', () => {
  it('plays rounds: no team twice in one round', () => {
    const teams = ['a', 'b', 'c', 'd', 'e', 'f'];
    const pairs = roundRobinPairs(teams);
    for (let round = 0; round < 5; round++) {
      const inRound = pairs.slice(round * 3, round * 3 + 3).flat();
      expect(new Set(inRound).size).toBe(6);
    }
  });
});
