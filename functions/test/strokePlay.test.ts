import { describe, expect, it } from 'vitest';

import { ScoredHole } from '../src/golfRules';
import { countbackSizes, PlayerLine, strokePlayStandings } from '../src/strokePlay';

// Stroke play standings: ranking by score to par over the holes played, the way a live tour leaderboard works.

// A player who scored these gross numbers on holes 1.. of a par-4 course, with an optional handicap received on
// each hole and a list of pickup holes.
function player(
  playerId: string,
  gross: number[],
  opts: { received?: number[]; pickups?: number[]; hasNet?: boolean } = {},
): PlayerLine {
  const holes: ScoredHole[] = gross.map((strokes, i) => {
    const received = opts.received?.[i] ?? 0;
    return {
      hole: i + 1,
      par: 4,
      strokes,
      kind: opts.pickups?.includes(i + 1) ? 'pickup' : 'played',
      received,
      net: strokes - received,
    };
  });
  return { playerId, holes, hasNet: opts.hasNet ?? true };
}

const row = (rows: ReturnType<typeof strokePlayStandings>, id: string) => rows.find((r) => r.playerId === id)!;
const eighteen = (n: number) => Array.from({ length: 18 }, () => n);

describe('ranking by score to par over the holes played', () => {
  it('a player through 9 who is 3 under is ahead of one who finished 1 under', () => {
    const rows = strokePlayStandings(
      [player('early', [3, 4, 3, 4, 3, 4, 4, 4, 4]), player('done', [...eighteen(4).slice(0, 17), 3])],
      { holesInPlay: 18, countback: false },
    );
    expect(row(rows, 'early').gross).toMatchObject({ toPar: -3, rank: 1 });
    expect(row(rows, 'done').gross).toMatchObject({ toPar: -1, rank: 2 });
    expect(row(rows, 'early').thru).toBe(9);
    expect(row(rows, 'done').thru).toBe(18);
  });

  it('players who have not scored are listed with no rank', () => {
    const rows = strokePlayStandings([player('a', [4]), player('b', [])], { holesInPlay: 18, countback: false });
    expect(row(rows, 'b').gross).toBeNull();
    expect(row(rows, 'b').net).toBeNull();
    expect(row(rows, 'b').thru).toBe(0);
  });

  it('equal scores share a rank and are marked tied; the next rank skips', () => {
    const rows = strokePlayStandings(
      [player('a', [3]), player('b', [3]), player('c', [4]), player('d', [5])],
      { holesInPlay: 18, countback: false },
    );
    expect(row(rows, 'a').gross).toMatchObject({ rank: 1, tied: true });
    expect(row(rows, 'b').gross).toMatchObject({ rank: 1, tied: true });
    expect(row(rows, 'c').gross).toMatchObject({ rank: 3, tied: false });
    expect(row(rows, 'd').gross).toMatchObject({ rank: 4, tied: false });
  });
});

describe('gross and net are two leaderboards over the same scores', () => {
  it('the handicap changes the net order but not the gross one', () => {
    // Scratch player shoots 72 (even par). A 10-handicap shoots 80 (eight fives, ten fours) and gets a stroke back on
    // ten holes: net 70, two under. Gross: scratch wins. Net: the 10-handicap wins.
    const received = Array.from({ length: 18 }, (_, i) => (i < 10 ? 1 : 0));
    const rows = strokePlayStandings(
      [player('scratch', eighteen(4)), player('hcp', [...Array(8).fill(5), ...Array(10).fill(4)], { received })],
      { holesInPlay: 18, countback: false },
    );
    expect(row(rows, 'scratch').gross).toMatchObject({ total: 72, toPar: 0, rank: 1 });
    expect(row(rows, 'hcp').gross).toMatchObject({ total: 80, toPar: 8, rank: 2 });
    expect(row(rows, 'hcp').net).toMatchObject({ total: 70, toPar: -2, rank: 1 });
    expect(row(rows, 'scratch').net).toMatchObject({ total: 72, toPar: 0, rank: 2 });
  });

  it('a player with no handicap has a gross rank and no net rank', () => {
    const rows = strokePlayStandings(
      [player('a', [4, 4], { hasNet: false }), player('b', [5, 5], { received: [1, 1] })],
      { holesInPlay: 18, countback: false },
    );
    expect(row(rows, 'a').gross?.rank).toBe(1);
    expect(row(rows, 'a').net).toBeNull();
    expect(row(rows, 'b').net).toMatchObject({ total: 8, toPar: 0, rank: 1 }); // 5 and 5 less a stroke each
  });
});

describe('ties once the round is finished', () => {
  it('the player with fewer pickups ranks higher at equal strokes', () => {
    const rows = strokePlayStandings(
      [player('picker', eighteen(4), { pickups: [5] }), player('real', eighteen(4))],
      { holesInPlay: 18, countback: false },
    );
    expect(row(rows, 'real').gross).toMatchObject({ rank: 1, tied: false });
    expect(row(rows, 'picker').gross).toMatchObject({ rank: 2, tied: false });
  });

  it('the pickup rule does not separate players who are still out on the course', () => {
    const rows = strokePlayStandings(
      [player('picker', [4, 4, 4], { pickups: [2] }), player('real', [4, 4, 4])],
      { holesInPlay: 18, countback: false },
    );
    expect(row(rows, 'picker').gross).toMatchObject({ rank: 1, tied: true });
    expect(row(rows, 'real').gross).toMatchObject({ rank: 1, tied: true });
  });

  it('countback (when on) compares the back half, and stays tied when it cannot decide', () => {
    const front = [4, 4, 4, 4, 4, 4, 4, 4, 4];
    const a = player('a', [...front, 3, 4, 4, 4, 4, 4, 4, 4, 5]); // level at 72 overall
    const b = player('b', [...front, 5, 4, 4, 4, 4, 4, 4, 4, 3]);
    expect(countbackSizes(18)).toEqual([9, 6, 3, 1]);
    const off = strokePlayStandings([a, b], { holesInPlay: 18, countback: false });
    expect(row(off, 'a').gross).toMatchObject({ rank: 1, tied: true });
    // Last 9: a = 3+4*7+5 = 36, b = 5+4*7+3 = 36; last 6 equal (all fours); last 3: a = 4+4+5 = 13 vs b = 4+4+3 = 11 -> b wins
    const on = strokePlayStandings([a, b], { holesInPlay: 18, countback: true });
    expect(row(on, 'b').gross).toMatchObject({ rank: 1, tied: false });
    expect(row(on, 'a').gross).toMatchObject({ rank: 2 });
    const same = strokePlayStandings([player('x', eighteen(4)), player('y', eighteen(4))], { holesInPlay: 18, countback: true });
    expect(row(same, 'x').gross).toMatchObject({ rank: 1, tied: true });
  });

  it('countback sizes for nine holes', () => {
    expect(countbackSizes(9)).toEqual([5, 3, 2, 1]);
  });
});

describe('what a row reports', () => {
  it('thru, pickups and totals', () => {
    const rows = strokePlayStandings([player('a', [4, 5, 6], { pickups: [3] })], { holesInPlay: 9, countback: false });
    expect(row(rows, 'a')).toMatchObject({ thru: 3, pickups: 1, gross: { total: 15, toPar: 3 } });
  });
});
