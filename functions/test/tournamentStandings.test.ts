import { describe, expect, it } from 'vitest';

import { CountedRound, overallStandings, RoundRow } from '../src/tournamentStandings';

// The tournament leaderboard: the rounds' standings added up, ranked by score to par over the holes played.

function row(playerId: string, grossToPar: number, opts: { thru?: number; netToPar?: number | null; incomplete?: boolean; holesMissing?: number; teamId?: string } = {}): RoundRow {
  const thru = opts.thru ?? 18;
  return {
    playerId,
    thru,
    pickups: 0,
    gross: { total: 72 + grossToPar, toPar: grossToPar },
    net: opts.netToPar === null ? null : { total: 72 + (opts.netToPar ?? grossToPar), toPar: opts.netToPar ?? grossToPar },
    incomplete: opts.incomplete ?? false,
    holesMissing: opts.holesMissing ?? 0,
    teamId: opts.teamId ?? null,
    withdrawn: false,
  };
}

function round(roundId: string, rows: RoundRow[], opts: { ended?: boolean } = {}): CountedRound {
  return { roundId, number: 1, name: null, date: '2026-11-14', status: opts.ended === false ? 'live' : 'finalized', ended: opts.ended !== false, amendments: 0, outstanding: 0, holesInPlay: 18, rows };
}

describe('overallStandings', () => {
  it('adds the rounds up and ranks by total score to par', () => {
    const rows = overallStandings([
      round('r1', [row('a', 2), row('b', -1), row('c', 0)]),
      round('r2', [row('a', -4), row('b', 1), row('c', 3)]),
    ]);
    expect(rows.map((r) => [r.playerId, r.gross?.toPar, r.gross?.rank, r.thru, r.roundsPlayed])).toEqual([
      ['a', -2, 1, 36, 2],
      ['b', 0, 2, 36, 2],
      ['c', 3, 3, 36, 2],
    ]);
    expect(rows[0].gross?.total).toBe(72 + 2 + 72 - 4);
    expect(Object.keys(rows[0].rounds)).toEqual(['r1', 'r2']);
  });

  it('gives equal totals the same place, marked tied', () => {
    const rows = overallStandings([round('r1', [row('a', 1), row('b', 1), row('c', 3)])]);
    expect(rows.map((r) => [r.playerId, r.gross?.rank, r.gross?.tied])).toEqual([['a', 1, true], ['b', 1, true], ['c', 3, false]]);
  });

  it('ranks net separately from gross', () => {
    const rows = overallStandings([round('r1', [row('a', -2, { netToPar: 4 }), row('b', 3, { netToPar: -5 })])]);
    const byId = Object.fromEntries(rows.map((r) => [r.playerId, r]));
    expect([byId.a.gross?.rank, byId.b.gross?.rank]).toEqual([1, 2]);
    expect([byId.a.net?.rank, byId.b.net?.rank]).toEqual([2, 1]);
  });

  it('leaves net blank for a player with a round that has no net score, but keeps their gross', () => {
    const rows = overallStandings([round('r1', [row('a', 1), row('b', 2)]), round('r2', [row('a', 1, { netToPar: null }), row('b', 2)])]);
    const byId = Object.fromEntries(rows.map((r) => [r.playerId, r]));
    expect(byId.a.net).toBeNull();
    expect(byId.a.gross?.rank).toBe(1);
    expect(byId.b.net?.rank).toBe(1);
  });

  it('lists a player marked incomplete in any round with their scores and no place', () => {
    const rows = overallStandings([
      round('r1', [row('a', 5), row('b', 0)]),
      round('r2', [row('a', -1), row('b', 0, { thru: 7, incomplete: true, holesMissing: 11 })]),
    ]);
    const byId = Object.fromEntries(rows.map((r) => [r.playerId, r]));
    expect(byId.b.incomplete).toBe(true);
    expect(byId.b.gross).toMatchObject({ toPar: 0, rank: null });
    expect(byId.b.net).toMatchObject({ rank: null });
    expect(byId.a.gross?.rank).toBe(1);
    expect(rows[rows.length - 1].playerId).toBe('b');
  });

  it('treats a player missing from an ended round as unplaced, but not from a live one', () => {
    const rows = overallStandings([round('r1', [row('a', 0), row('b', 2)]), round('r2', [row('a', 1)])]);
    const byId = Object.fromEntries(rows.map((r) => [r.playerId, r]));
    expect(byId.b.incomplete).toBe(true);
    expect(byId.b.gross?.rank).toBeNull();

    const live = overallStandings([round('r1', [row('a', 0), row('b', 2)]), round('r2', [row('a', 1, { thru: 4 })], { ended: false })]);
    expect(live.find((r) => r.playerId === 'b')?.incomplete).toBe(false);
    expect(live.find((r) => r.playerId === 'b')?.gross?.rank).toBe(2);
  });

  it('ranks over the holes played so far, so a player midway through the second round is placed', () => {
    const rows = overallStandings([round('r1', [row('a', 0), row('b', 0)]), round('r2', [row('a', -3, { thru: 9 }), row('b', 1, { thru: 18 })], { ended: false })]);
    expect(rows.map((r) => [r.playerId, r.thru, r.gross?.rank])).toEqual([['a', 27, 1], ['b', 36, 2]]);
  });

  it('lists a player who has not scored yet, unplaced', () => {
    const rows = overallStandings([round('r1', [row('a', 2), { ...row('b', 0, { thru: 0 }), gross: null, net: null }], { ended: false })]);
    expect(rows.find((r) => r.playerId === 'b')).toMatchObject({ thru: 0, gross: null, net: null });
    expect(rows[0].playerId).toBe('a');
  });

  it('returns nothing when no round counts', () => {
    expect(overallStandings([])).toEqual([]);
  });
});
