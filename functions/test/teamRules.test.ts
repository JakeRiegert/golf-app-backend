import { describe, expect, it } from 'vitest';

import { validPlaces, aggregatePoints, aggregateRound, AggregateRow, matchTeamLines, MatchIn, partValues, sumMatchLines, teamSettingsOf, tournamentTeams } from '../src/teamRules';

const teamOf = (id: string) => ({ a1: 'A', a2: 'A', b1: 'B', b2: 'B', loner: null }[id as 'a1'] ?? null);
const side = (...ids: string[]) => ({ playerIds: ids });
const seg = (key: string, value: number, state: string, leader: 0 | 1 | null, thru: number, points: [number, number] | null) => ({ key, value, state, leader, thru, points });

describe('what a round does for the teams', () => {
  it('scores matches when match play is on, and nothing otherwise, unless told', () => {
    expect(teamSettingsOf({}).source).toBe('none');
    expect(teamSettingsOf({ match: { enabled: true } }).source).toBe('match');
    expect(teamSettingsOf({ match: { enabled: true }, teamPoints: { source: 'aggregate' } }).source).toBe('aggregate');
    expect(teamSettingsOf({ match: { enabled: true }, teamPoints: { source: 'none' } }).source).toBe('none');
  });
  it('fills in the aggregate settings', () => {
    expect(teamSettingsOf({ teamPoints: { source: 'aggregate', aggregate: { count: 2, scoring: 'gross', places: [3, 1] } } }).aggregate).toEqual({ count: 2, scoring: 'gross', format: 'strokePlay', places: [3, 1] });
    expect(teamSettingsOf({ teamPoints: { source: 'aggregate', aggregate: { count: 0, places: [1, 2] } } }).aggregate).toEqual({ count: 4, scoring: 'net', format: 'strokePlay', places: [1] });
    expect(teamSettingsOf({ teamPoints: { source: 'aggregate', aggregate: { format: 'stableford' } } }).aggregate.format).toBe('stableford');
    expect(teamSettingsOf({ teamPoints: { source: 'aggregate', aggregate: { format: 'wolf' } } }).aggregate.format).toBe('strokePlay');
  });
});

describe('match points for teams', () => {
  const match = (segments: MatchIn['segments'], s0 = side('a1'), s1 = side('b1')): MatchIn => ({ groupId: 'g', matchId: 'm', sides: [s0, s1], segments });

  it('gives settled parts to the team of the side that won, and halves split', () => {
    const [line] = matchTeamLines([match([seg('front', 1, 'won', 1, 9, [0, 1]), seg('back', 1, 'halved', null, 9, [0.5, 0.5]), seg('total', 1, 'inProgress', 0, 12, null)])], teamOf, []);
    expect(line.teams).toEqual(['A', 'B']);
    expect(line.points).toEqual([0.5, 1.5]);
    // The total is still being played and A leads: it would go to A.
    expect(line.projected).toEqual([1.5, 1.5]);
    expect(line.unsettled).toBe(1);
  });
  it('counts a level part in play as half each, and a part not started as nothing yet', () => {
    const [line] = matchTeamLines([match([seg('front', 2, 'inProgress', null, 4, null), seg('back', 2, 'notStarted', null, 0, null)])], teamOf, []);
    expect(line.projected).toEqual([1, 1]);
    expect(line.unsettled).toBe(4);
  });
  it('follows the sides, whichever team is on side 0', () => {
    const [line] = matchTeamLines([match([seg('total', 1, 'won', 0, 9, [1, 0])], side('b1'), side('a1'))], teamOf, []);
    expect(line.teams).toEqual(['B', 'A']);
    expect(sumMatchLines([line], ['A', 'B'])).toMatchObject({ A: { points: 0 }, B: { points: 1 } });
  });
  it('uses the values from the settings before the round has results', () => {
    const [line] = matchTeamLines([match(null)], teamOf, partValues(18, 'three', { front: 1, back: 1, total: 2 }));
    expect(line.unsettled).toBe(4);
    expect(partValues(9, 'three', { front: 1, back: 1, total: 2 })).toEqual([2]);
    expect(partValues(18, 'one', { front: 1, back: 1, total: 3 })).toEqual([3]);
  });
  it('does not count a match that is not team against team', () => {
    const lines = matchTeamLines(
      [match([seg('total', 1, 'won', 0, 9, [1, 0])], side('a1'), side('a2')), match([seg('total', 1, 'won', 0, 9, [1, 0])], side('a1', 'b1'), side('a2', 'b2')), match([seg('total', 1, 'won', 0, 9, [1, 0])], side('a1'), side('loner'))],
      teamOf,
      [],
    );
    expect(lines.map((l) => l.problem)).toEqual(['sameTeam', 'mixedSide', 'noTeam']);
    expect(lines.every((l) => l.teams === null && l.points[0] === 0)).toBe(true);
    expect(sumMatchLines(lines, ['A', 'B'])).toEqual({ A: { points: 0, projected: 0, remaining: 0 }, B: { points: 0, projected: 0, remaining: 0 } });
  });
  it('adds the matches of a round up per team', () => {
    const lines = matchTeamLines(
      [match([seg('total', 1, 'won', 0, 9, [1, 0])]), { ...match([seg('total', 1, 'inProgress', 1, 5, null)], side('a2'), side('b2')), matchId: 'm2' }],
      teamOf,
      [],
    );
    expect(sumMatchLines(lines, ['A', 'B'])).toEqual({ A: { points: 1, projected: 1, remaining: 1 }, B: { points: 0, projected: 1, remaining: 1 } });
  });
});

describe('an aggregate round', () => {
  const row = (playerId: string, teamId: string | null, toPar: number | null, extra: Partial<AggregateRow> = {}): AggregateRow => ({ playerId, teamId, toPar, thru: 18, withdrawn: false, incomplete: false, ...extra });

  it('adds each team\'s best N and the lowest total wins', () => {
    const r = aggregateRound([row('a1', 'A', 2), row('a2', 'A', -1), row('a3', 'A', 5), row('b1', 'B', 0), row('b2', 'B', 1), row('b3', 'B', 4)], ['A', 'B'], 2);
    expect(r.teams.map((t) => [t.teamId, t.total])).toEqual([['A', 1], ['B', 1]]);
    expect(r.leaders).toEqual(['A', 'B']);
    expect(aggregatePoints(r, [1])).toEqual({ A: 0.5, B: 0.5 });
    expect(aggregatePoints(r, [1, 0])).toEqual({ A: 0.5, B: 0.5 });
  });
  it('picks the lower team and records who counted', () => {
    const r = aggregateRound([row('a1', 'A', 3), row('a2', 'A', 3), row('b1', 'B', 0), row('b2', 'B', 4)], ['A', 'B'], 2);
    expect(r.teams[1].counted.map((c) => c.playerId)).toEqual(['b1', 'b2']);
    expect(r.leaders).toEqual(['B']);
    expect(aggregatePoints(r, [2])).toEqual({ A: 0, B: 2 });
  });
  it('counts an empty place as the worst score in the round', () => {
    const r = aggregateRound([row('a1', 'A', -2), row('b1', 'B', 0), row('b2', 'B', 6)], ['A', 'B'], 2);
    expect(r.fill).toBe(6);
    expect(r.teams[0]).toMatchObject({ total: 4, missing: 1 });
    expect(r.leaders).toEqual(['A']);
  });
  it('leaves out withdrawn, incomplete, team-less and handicap-less players', () => {
    const r = aggregateRound([row('a1', 'A', 1), row('a2', 'A', -9, { withdrawn: true }), row('a3', 'A', -9, { incomplete: true }), row('x', null, -9), row('b1', 'B', null), row('b2', 'B', 2)], ['A', 'B'], 1);
    expect(r.teams.map((t) => t.total)).toEqual([1, 2]);
  });
  it('leaves a team with nobody on it out of the comparison', () => {
    const r = aggregateRound([row('a1', 'A', 1), row('b1', 'B', 0)], ['A', 'B', 'C'], 1);
    expect(r.leaders).toEqual(['B']);
    expect(aggregatePoints(r, [3, 2, 1])).toEqual({ A: 2, B: 3, C: 0 });
  });
  it('awards nothing until every team has a score', () => {
    const r = aggregateRound([row('a1', 'A', -3), row('b1', 'B', 0, { thru: 0 })], ['A', 'B'], 1);
    expect(r.teams[1].total).toBeNull();
    expect(r.leaders).toEqual([]);
    expect(aggregatePoints(r, [1])).toEqual({ A: 0, B: 0 });
  });
});

describe('an aggregate round with three or more teams', () => {
  const row = (playerId: string, teamId: string, toPar: number): AggregateRow => ({ playerId, teamId, toPar, thru: 18, withdrawn: false, incomplete: false });
  const three = aggregateRound([row('a', 'A', 5), row('b', 'B', -2), row('c', 'C', 1)], ['A', 'B', 'C'], 1);

  it('ranks the teams and pays each place', () => {
    expect(three.leaders).toEqual(['B']);
    expect(aggregatePoints(three, [3, 2, 1])).toEqual({ B: 3, C: 2, A: 1 });
    // Places past the end of the list pay nothing.
    expect(aggregatePoints(three, [1])).toEqual({ B: 1, C: 0, A: 0 });
  });
  it('shares the places that tied teams span', () => {
    const r = aggregateRound([row('a', 'A', 1), row('b', 'B', -2), row('c', 'C', -2), row('d', 'D', 3)], ['A', 'B', 'C', 'D'], 1);
    // B and C share 1st and 2nd: (3 + 2) / 2 each.
    expect(aggregatePoints(r, [3, 2, 1, 0])).toEqual({ B: 2.5, C: 2.5, A: 1, D: 0 });
  });
  it('accepts only a sensible list of places', () => {
    expect(validPlaces([2, 1, 0.5])).toBe(true);
    expect([validPlaces([]), validPlaces([1, 2]), validPlaces([0.3]), validPlaces([11]), validPlaces('1'), validPlaces(new Array(9).fill(1))]).toEqual([false, false, false, false, false, false]);
  });
});

describe('the tournament', () => {
  const t = (points: number, projected: number, remaining: number) => ({ points, projected, remaining });
  it('adds the rounds, skips a cancelled one and counts only unfinished rounds as still to play', () => {
    const teams = tournamentTeams(['A', 'B'], [
      { roundId: 'r1', status: 'finalized', totals: { A: t(2, 2, 0), B: t(1, 1, 0) } },
      { roundId: 'r2', status: 'live', totals: { A: t(1, 2, 3), B: t(0, 1, 3) } },
      { roundId: 'r3', status: 'scheduled', totals: { A: t(0, 0, 4), B: t(0, 0, 4) } },
      { roundId: 'r4', status: 'cancelled', totals: { A: t(9, 9, 9), B: t(9, 9, 9) } },
    ]);
    expect(teams[0]).toEqual({ teamId: 'A', points: 3, projected: 4, remaining: 7, rounds: { r1: 2, r2: 1, r3: 0 } });
    expect(teams[1]).toMatchObject({ teamId: 'B', points: 1, projected: 2, remaining: 7 });
  });
  it('lists a team with no points yet, and orders by points', () => {
    expect(tournamentTeams(['A', 'B'], []).map((x) => x.teamId)).toEqual(['A', 'B']);
    expect(tournamentTeams(['A', 'B'], [{ roundId: 'r', status: 'live', totals: { B: t(1, 1, 0) } }]).map((x) => x.teamId)).toEqual(['B', 'A']);
  });
});

describe('an aggregate round where the highest total wins (Stableford)', () => {
  const row = (playerId: string, teamId: string | null, toPar: number | null, extra: Partial<AggregateRow> = {}): AggregateRow => ({ playerId, teamId, toPar, thru: 18, withdrawn: false, incomplete: false, ...extra });

  it('adds the best N, the highest total leads, ties share the places', () => {
    const r = aggregateRound([row('a1', 'A', 30), row('a2', 'A', 20), row('a3', 'A', 5), row('b1', 'B', 25), row('b2', 'B', 24), row('b3', 'B', 40)], ['A', 'B'], 2, true);
    expect(r.teams.map((t) => [t.teamId, t.total, t.counted.map((c) => c.toPar)])).toEqual([['A', 50, [30, 20]], ['B', 65, [40, 25]]]);
    expect(r.leaders).toEqual(['B']);
    expect(r.higherIsBetter).toBe(true);
    expect(aggregatePoints(r, [3, 1])).toEqual({ A: 1, B: 3 });
    const tie = aggregateRound([row('a1', 'A', 30), row('b1', 'B', 30)], ['A', 'B'], 1, true);
    expect(aggregatePoints(tie, [3, 1])).toEqual({ A: 2, B: 2 });
  });

  it('a missing place counts as the lowest total in the field, and a player with no total is not counted', () => {
    const r = aggregateRound([row('a1', 'A', 30), row('b1', 'B', 20), row('b2', 'B', 10), row('b3', 'B', null)], ['A', 'B'], 2, true);
    // Aces have one player: the second place counts as the field's worst (10), so 40; Birdies 30.
    expect(r.fill).toBe(10);
    expect(r.teams.map((t) => [t.teamId, t.total, t.missing])).toEqual([['A', 40, 1], ['B', 30, 0]]);
    expect(r.leaders).toEqual(['A']);
  });
});
