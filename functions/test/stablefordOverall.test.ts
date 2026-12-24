import { describe, expect, it } from 'vitest';

import { stablefordOverall } from '../src/stablefordOverall';

const row = (playerId: string, total: number | null, extra: Record<string, unknown> = {}) => ({ playerId, thru: 18, points: total ?? 0, handicap: 0, total, holesMissing: 0, incomplete: false, ...extra });
const round = (roundId: string, rows: ReturnType<typeof row>[], ended = true) => ({ roundId, number: 1, date: null, status: ended ? 'finalized' : 'live', ended, rows });

describe('stablefordOverall', () => {
  it('adds the rounds up, most points first, ties share a place', () => {
    const rows = stablefordOverall([round('r1', [row('a', 30), row('b', 40), row('c', 30)]), round('r2', [row('a', 35), row('b', 20), row('c', 35)])]);
    expect(rows.map((r) => [r.playerId, r.total, r.rank, r.tied])).toEqual([['a', 65, 1, true], ['c', 65, 1, true], ['b', 60, 3, false]]);
    expect(rows[0].rounds.r1.total).toBe(30);
  });

  it('leaves a player with no position who missed an ended round or has no total', () => {
    const rows = stablefordOverall([round('r1', [row('a', 30), row('b', 40)]), round('r2', [row('a', 35)])]);
    expect(rows.find((r) => r.playerId === 'b')).toMatchObject({ incomplete: true, rank: null });
    expect(rows[0]).toMatchObject({ playerId: 'a', rank: 1, total: 65 });
    const live = stablefordOverall([round('r1', [row('a', 30), row('b', 40)]), round('r2', [row('a', 35)], false)]);
    // r1 ended without issue; r2 is still live, so b is just not in it yet.
    expect(live.find((r) => r.playerId === 'b')).toMatchObject({ rank: 2, total: 40 });
    const noHcp = stablefordOverall([round('r1', [row('a', null, { needsHandicap: true })])]);
    expect(noHcp[0]).toMatchObject({ total: null, rank: null, needsHandicap: true });
  });
});
