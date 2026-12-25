import { describe, expect, it } from 'vitest';

import { bestBallStandings, cleanBestBallConfig, SideLine, SideMember } from '../src/bestBallRules';
import { ScoredHole } from '../src/golfRules';
import { strokePlayStandings } from '../src/strokePlay';

// Best ball between sides: a hole counts once every active player on the side has scored it, the best N balls are
// added up, ties are broken on the hardest holes or by a countback.

function member(playerId: string, gross: (number | null)[], opts: { received?: number[]; active?: boolean; pickups?: number[] } = {}): SideMember {
  const holes: ScoredHole[] = [];
  gross.forEach((strokes, i) => {
    if (strokes === null) return;
    const received = opts.received?.[i] ?? 0;
    holes.push({ hole: i + 1, par: 4, strokes, kind: opts.pickups?.includes(i + 1) ? 'pickup' : 'played', received, net: strokes - received });
  });
  return { playerId, active: opts.active ?? true, holes, hasNet: true };
}
const side = (sideId: string, ...members: SideMember[]): SideLine => ({ sideId, groupId: 'g', members });
const holesOf = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const row = (rows: ReturnType<typeof bestBallStandings>, id: string) => rows.find((r) => r.sideId === id)!;

describe('best ball sides', () => {
  it('takes the better ball on every hole', () => {
    const rows = bestBallStandings(
      [side('A', member('a1', [4, 5, 3]), member('a2', [5, 4, 4])), side('B', member('b1', [4, 4, 4]), member('b2', [4, 4, 4]))],
      { holesInPlay: holesOf(3), count: 1, countback: false },
    );
    // A: 4, 4, 3 = 11 (-1). B: 4, 4, 4 = 12 (E).
    expect(row(rows, 'A').gross).toMatchObject({ total: 11, toPar: -1, rank: 1 });
    expect(row(rows, 'B').gross).toMatchObject({ total: 12, toPar: 0, rank: 2 });
    expect(row(rows, 'A').thru).toBe(3);
  });

  it('adds the best two balls of a four player side', () => {
    const rows = bestBallStandings(
      [side('A', member('a1', [4, 5]), member('a2', [5, 4]), member('a3', [6, 6]), member('a4', [4, 7]))],
      { holesInPlay: holesOf(2), count: 2, countback: false },
    );
    // hole 1: 4 + 4 = 8, hole 2: 4 + 5 = 9
    expect(row(rows, 'A').gross).toMatchObject({ total: 17, toPar: 1 });
  });

  it('waits for a partner who has not scored the hole yet, but not for one who withdrew', () => {
    const waiting = bestBallStandings([side('A', member('a1', [4, 4]), member('a2', [5, null]))], { holesInPlay: holesOf(2), count: 1, countback: false });
    expect(row(waiting, 'A').thru).toBe(1);
    const withdrawn = bestBallStandings([side('A', member('a1', [4, 4]), member('a2', [5, null], { active: false }))], { holesInPlay: holesOf(2), count: 1, countback: false });
    expect(row(withdrawn, 'A').thru).toBe(2);
    expect(row(withdrawn, 'A').gross).toMatchObject({ total: 8 });
  });

  it('net uses each player\'s own strokes', () => {
    const rows = bestBallStandings(
      [side('A', member('a1', [5, 5], { received: [1, 1] }), member('a2', [6, 4]))],
      { holesInPlay: holesOf(2), count: 1, countback: false },
    );
    // net balls: hole 1 min(4, 6) = 4, hole 2 min(4, 4) = 4
    expect(row(rows, 'A').net).toMatchObject({ total: 8, toPar: 0 });
    expect(row(rows, 'A').gross).toMatchObject({ total: 9, toPar: 1 });
  });

  it('breaks a tie on the hardest hole, then the next hardest', () => {
    const a = side('A', member('a1', [4, 4, 5]), member('a2', [5, 5, 5]));
    const b = side('B', member('b1', [5, 4, 4]), member('b2', [5, 5, 5]));
    // Both total 13. Hole 3 is the hardest, then hole 1, then hole 2.
    const rows = bestBallStandings([a, b], { holesInPlay: holesOf(3), count: 1, countback: false, hardestOrder: [3, 1, 2] });
    expect(row(rows, 'B').gross).toMatchObject({ rank: 1, tied: false });
    expect(row(rows, 'A').gross).toMatchObject({ rank: 2 });
    // Level on hole 3 too: the next hardest decides.
    const c = side('C', member('c1', [4, 4, 4]));
    const d = side('D', member('d1', [5, 3, 4]));
    const level = bestBallStandings([c, d], { holesInPlay: holesOf(3), count: 1, countback: false, hardestOrder: [3, 1, 2] });
    expect(row(level, 'C').gross).toMatchObject({ rank: 1 });
  });

  it('leaves a tie standing without a tie-break, and does not use pickups', () => {
    const rows = bestBallStandings(
      [side('A', member('a1', [4, 4], { pickups: [2] })), side('B', member('b1', [4, 4]))],
      { holesInPlay: holesOf(2), count: 1, countback: false },
    );
    expect(row(rows, 'A').gross).toMatchObject({ rank: 1, tied: true });
    expect(row(rows, 'B').gross).toMatchObject({ rank: 1, tied: true });
  });

  it('breaks a tie with a countback on the last holes when asked', () => {
    const rows = bestBallStandings(
      [side('A', member('a1', [3, 5, 4, 4])), side('B', member('b1', [4, 4, 4, 4]))],
      { holesInPlay: holesOf(4), count: 1, countback: true },
    );
    // both 16; last 2 holes: A 8, B 8; last 1 (hole 4... sizes 2,1): tie stays? A last2 = 4+4 = 8, B 8; last1 4 v 4.
    expect(row(rows, 'A').gross?.tied).toBe(true);
    const rows2 = bestBallStandings(
      [side('A', member('a1', [5, 3, 4, 4])), side('B', member('b1', [4, 4, 4, 4]))],
      { holesInPlay: holesOf(4), count: 1, countback: true },
    );
    expect(row(rows2, 'A').gross).toMatchObject({ rank: 1 });
  });
});

describe('the hardest holes tie-break in stroke play', () => {
  const player = (playerId: string, gross: number[]) => ({
    playerId,
    hasNet: true,
    holes: gross.map((strokes, i): ScoredHole => ({ hole: i + 1, par: 4, strokes, kind: 'played', received: 0, net: strokes })),
  });
  it('goes to the better score on the hardest hole', () => {
    const rows = strokePlayStandings([player('x', [4, 5, 4]), player('y', [5, 4, 4])], { holesInPlay: 3, countback: false, hardestOrder: [2, 1, 3] });
    expect(rows.find((r) => r.playerId === 'y')!.gross).toMatchObject({ rank: 1 });
    expect(rows.find((r) => r.playerId === 'x')!.gross).toMatchObject({ rank: 2 });
  });
});

describe('best ball settings', () => {
  it('fills in the defaults and rejects what does not fit', () => {
    expect(cleanBestBallConfig(undefined)).toEqual({ count: 1, allowancePercent: 85 });
    expect(cleanBestBallConfig({ count: 2, allowancePercent: 90 })).toEqual({ count: 2, allowancePercent: 90 });
    expect(typeof cleanBestBallConfig({ count: 4 })).toBe('string');
    expect(typeof cleanBestBallConfig({ allowancePercent: 120 })).toBe('string');
    expect(typeof cleanBestBallConfig({ weird: 1 })).toBe('string');
  });
});
