import { describe, expect, it } from 'vitest';

import {
  addedHandicap,
  CLUB_STABLEFORD,
  cleanStablefordConfig,
  holePoints,
  STABLEFORD_PRESETS,
  StablefordConfig,
  stablefordStandings,
  StablefordPlayer,
} from '../src/stablefordRules';

// A hole: par 4, strokes, strokes received.
const hole = (n: number, strokes: number, received = 0, kind: 'played' | 'pickup' = 'played') => ({ hole: n, par: 4, strokes, kind, received, net: strokes - received });
const player = (playerId: string, holes: ReturnType<typeof hole>[], handicap: number | null = 10, hasNet = handicap !== null): StablefordPlayer => ({ playerId, holes, hasNet, handicap });
const noAdd: StablefordConfig = { ...CLUB_STABLEFORD, addHandicap: false, highHandicap: null };

describe('holePoints', () => {
  it("the club table: 0 for a double bogey or worse, then 2, 3, 5, 8, 11", () => {
    expect([3, 2, 1, 0, -1, -2, -3].map((d) => holePoints(d, CLUB_STABLEFORD.points))).toEqual([0, 0, 2, 3, 5, 8, 11]);
  });
  it('standard 0 1 2 3 4 5 and modified -3 -1 0 2 5 8', () => {
    expect([2, 1, 0, -1, -2, -3].map((d) => holePoints(d, STABLEFORD_PRESETS.standard.points))).toEqual([0, 1, 2, 3, 4, 5]);
    expect([2, 1, 0, -1, -2, -3].map((d) => holePoints(d, STABLEFORD_PRESETS.modified.points))).toEqual([-3, -1, 0, 2, 5, 8]);
  });
});

describe('cleanStablefordConfig', () => {
  it('defaults to the club format', () => {
    expect(cleanStablefordConfig(undefined)).toEqual(CLUB_STABLEFORD);
    expect(cleanStablefordConfig({})).toEqual(CLUB_STABLEFORD);
  });
  it('takes a preset, then overrides on top of it', () => {
    expect(cleanStablefordConfig({ preset: 'standard' })).toEqual(STABLEFORD_PRESETS.standard);
    expect(cleanStablefordConfig({ preset: 'standard', points: { par: 4 } })).toMatchObject({ points: { par: 4, bogey: 1 }, scoring: 'net' });
    expect(cleanStablefordConfig({ highHandicap: null })).toMatchObject({ highHandicap: null });
    expect(cleanStablefordConfig({ highHandicap: { min: 24, doubleBogeyPoints: 2 } })).toMatchObject({ highHandicap: { min: 24, doubleBogeyPoints: 2 } });
  });
  it('rejects what it cannot read', () => {
    for (const bad of [
      'x',
      { preset: 'wolf' },
      { scoring: 'both' },
      { addHandicap: 'yes' },
      { points: { par: 1.5 } },
      { points: { par: 99 } },
      { points: { triple: 1 } },
      { highHandicap: { min: 99, doubleBogeyPoints: 1 } },
      { nonsense: true },
    ]) {
      expect(typeof cleanStablefordConfig(bad)).toBe('string');
    }
  });
});

describe('addedHandicap', () => {
  it('rounds the index half up and is 0 when not added or unknown', () => {
    expect([addedHandicap(CLUB_STABLEFORD, 12.4), addedHandicap(CLUB_STABLEFORD, 12.5), addedHandicap(CLUB_STABLEFORD, null), addedHandicap(noAdd, 12)]).toEqual([12, 13, 0, 0]);
  });
});

describe('stablefordStandings', () => {
  const opts = (config: StablefordConfig, extra = {}) => ({ holesInPlay: 3, config, countback: false, ...extra });

  it('club format: gross points, no stroke holes, plus the handicap, ranked by the total', () => {
    const a = player('a', [hole(1, 4), hole(2, 3), hole(3, 6)], 8); // 3 + 5 + 0 = 8, +8 = 16
    const b = player('b', [hole(1, 5, 1), hole(2, 5, 1), hole(3, 4)], 14); // received strokes are ignored: 2 + 2 + 3 = 7, +14 = 21
    const rows = stablefordStandings([a, b], opts(CLUB_STABLEFORD));
    expect(rows.find((r) => r.playerId === 'a')).toMatchObject({ points: 8, handicap: 8, total: 16, rank: 2 });
    expect(rows.find((r) => r.playerId === 'b')).toMatchObject({ points: 7, handicap: 14, total: 21, rank: 1 });
  });

  it('net: the strokes a player receives count', () => {
    const cfg = STABLEFORD_PRESETS.standard;
    const rows = stablefordStandings([player('b', [hole(1, 5, 1), hole(2, 5, 1), hole(3, 4)], 14)], opts(cfg));
    expect(rows[0]).toMatchObject({ points: 6, handicap: 0, total: 6, rank: 1 });
  });

  it('the high-handicap rule: a holed-out double bogey is worth a point, a pickup is not', () => {
    const doubles = [hole(1, 6), hole(2, 6), hole(3, 8, 0, 'pickup')];
    const low = stablefordStandings([player('low', doubles, 10)], opts(CLUB_STABLEFORD))[0];
    const high = stablefordStandings([player('high', doubles, 19)], opts(CLUB_STABLEFORD))[0];
    expect(low.points).toBe(0);
    expect(high.points).toBe(2);
    expect(high.handicap).toBe(19);
    // The rule is about a double bogey only: a triple is still 0.
    expect(stablefordStandings([player('h', [hole(1, 7)], 20)], opts(CLUB_STABLEFORD, { holesInPlay: 1 }))[0].points).toBe(0);
  });

  it('a pickup scores the "worse" points of the table', () => {
    expect(stablefordStandings([player('a', [hole(1, 8, 0, 'pickup'), hole(2, 4)])], opts(noAdd, { holesInPlay: 2 }))[0]).toMatchObject({ points: 3, pickups: 1 });
    const mod = { ...STABLEFORD_PRESETS.modified, scoring: 'gross' as const };
    expect(stablefordStandings([player('a', [hole(1, 8, 0, 'pickup')])], opts(mod, { holesInPlay: 1 }))[0].points).toBe(-3);
  });

  it('a player with no handicap cannot be ranked when the format adds it or scores net', () => {
    const rows = stablefordStandings([player('a', [hole(1, 4)], null), player('b', [hole(1, 4)], 5)], opts(CLUB_STABLEFORD));
    expect(rows.find((r) => r.playerId === 'a')).toMatchObject({ needsHandicap: true, total: null, rank: null });
    expect(rows.find((r) => r.playerId === 'b')).toMatchObject({ needsHandicap: false, total: 8, rank: 1 });
    // Gross with no handicap added needs none.
    expect(stablefordStandings([player('a', [hole(1, 4)], null)], opts(noAdd))[0]).toMatchObject({ needsHandicap: false, total: 3, rank: 1 });
  });

  it('shares a rank for an equal total, and breaks a tie of finished rounds by fewer pickups, then countback', () => {
    const a = player('a', [hole(1, 4), hole(2, 5), hole(3, 3)], 0); // 3 + 2 + 5 = 10, last hole 5
    const b = player('b', [hole(1, 3), hole(2, 4), hole(3, 5)], 0); // 5 + 3 + 2 = 10, last hole 2
    expect(stablefordStandings([a, b], opts(noAdd)).map((r) => [r.rank, r.tied])).toEqual([[1, true], [1, true]]);
    const counted = stablefordStandings([a, b], opts(noAdd, { countback: true }));
    expect(counted.find((r) => r.playerId === 'a')).toMatchObject({ rank: 1, tied: false });
    expect(counted.find((r) => r.playerId === 'b')).toMatchObject({ rank: 2 });
  });

  it('lists but does not rank a player marked incomplete, or one with nothing scored', () => {
    const rows = stablefordStandings([player('a', [hole(1, 4)]), player('b', [])], opts(noAdd, { unranked: new Set(['a']) }));
    expect(rows.find((r) => r.playerId === 'a')).toMatchObject({ points: 3, rank: null });
    expect(rows.find((r) => r.playerId === 'b')).toMatchObject({ total: null, rank: null });
  });
});
