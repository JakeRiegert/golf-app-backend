import { describe, expect, it } from 'vitest';

import { buildStablefordRecap, RecapPlayer } from '../src/stablefordRecap';
import { CLUB_STABLEFORD, STABLEFORD_PRESETS } from '../src/stablefordRules';

const holes = Array.from({ length: 18 }, (_, i) => ({ hole: i + 1, par: 4 }));
// strokes for each of the 18 holes; par 4 everywhere.
const card = (strokes: number[], kinds: Record<number, 'pickup'> = {}) =>
  strokes.map((s, i) => ({ hole: i + 1, par: 4, strokes: s, kind: kinds[i + 1] ?? ('played' as const), received: 0, net: s }));
const player = (playerId: string, strokes: number[], over: Partial<RecapPlayer> = {}): RecapPlayer => ({
  playerId, rank: null, tied: false, total: null, points: 0, handicap: 0, highRule: false, incomplete: false, holes: card(strokes), ...over,
});
const pars = Array(18).fill(4);

describe('buildStablefordRecap', () => {
  it('lists the board, the winner and the margin, the nines and the counts', () => {
    const a = player('a', [...Array(9).fill(3), ...Array(9).fill(5)], { rank: 1, total: 100, points: 90, handicap: 10 }); // front 45 birdies, back 18 bogeys
    const b = player('b', pars, { rank: 2, total: 90, points: 54, handicap: 36 });
    const { field } = buildStablefordRecap(CLUB_STABLEFORD, holes, [b, a]);
    expect(field.standings.map((r) => r.playerId)).toEqual(['a', 'b']);
    expect(field.winners).toEqual(['a']);
    expect(field.margin).toBe(10);
    expect(field.standings[0]).toMatchObject({ front: 45, back: 18, birdies: 9, bogeys: 9, pars: 0, doubles: 0 });
    expect(field.standings[1]).toMatchObject({ front: 27, back: 27, pars: 18 });
    expect(field.bestNine).toEqual({ nine: 'front', points: 45, playerIds: ['a'] });
    expect(field.mostBirdies).toEqual({ count: 9, playerIds: ['a'] });
  });

  it('tied winners share, nobody behind means no margin', () => {
    const a = player('a', pars, { rank: 1, tied: true, total: 50 });
    const b = player('b', pars, { rank: 1, tied: true, total: 50 });
    const both = buildStablefordRecap(CLUB_STABLEFORD, holes, [a, b]).field;
    expect(both.winners).toEqual(['a', 'b']);
    expect(both.margin).toBeNull();
    expect(both.mostBirdies).toBeNull();
  });

  it('points hole by hole, and the hole that gave the field the most and fewest points', () => {
    const a = player('a', [...pars.slice(0, 17), 6], { rank: 1, total: 1 }); // hole 18 double bogey: 0
    const b = player('b', [...pars.slice(0, 17), 3], { rank: 2, total: 1 }); // hole 18 birdie: 5
    const { field, perHole } = buildStablefordRecap(CLUB_STABLEFORD, holes, [a, b]);
    expect(perHole.a['1']).toBe(3);
    expect(perHole.a['18']).toBe(0);
    expect(perHole.b['18']).toBe(5);
    expect(field.holes[17]).toMatchObject({ hole: 18, avgPoints: 2.5, scored: 2 });
    // holes 1 to 17 all gave 3 points (the first of them is named), hole 18 gave the fewest.
    expect(field.easiestHole).toEqual({ hole: 1, avgPoints: 3 });
    expect(field.hardestHole).toEqual({ hole: 18, avgPoints: 2.5 });
  });

  it('a pickup counts as a double bogey or worse, an incomplete player has no nine and is listed', () => {
    const a = player('a', pars, { rank: 1, total: 10, holes: card(pars, { 3: 'pickup' }) });
    const partial = player('p', pars.slice(0, 5), { incomplete: true });
    const { field } = buildStablefordRecap(STABLEFORD_PRESETS.standard, holes, [a, partial]);
    expect(field.standings.find((r) => r.playerId === 'a')).toMatchObject({ doubles: 1, pickups: 1, pars: 17 });
    expect(field.standings.find((r) => r.playerId === 'p')).toMatchObject({ front: null, back: null, thru: 5, incomplete: true });
    expect(field.bestNine?.playerIds).toEqual(['a']);
  });

  it('a nine-hole round has no nines', () => {
    const nine = holes.slice(0, 9);
    const a = player('a', pars.slice(0, 9), { rank: 1, total: 1, holes: card(pars).slice(0, 9) });
    const { field } = buildStablefordRecap(CLUB_STABLEFORD, nine, [a]);
    expect(field.bestNine).toBeNull();
    expect(field.standings[0].front).toBeNull();
  });
});
