import { describe, expect, it } from 'vitest';

import { ScoredHole } from '../src/golfRules';
import {
  bucketOf,
  buildFieldRecap,
  buildHoleDetail,
  buildHoleRecaps,
  buildPersonalRecap,
  extremeHoles,
  HoleRecap,
  RecapInput,
  RecapPlayerInput,
} from '../src/recapRules';

const hole = (n: number, par: number, strokes: number, kind: 'played' | 'pickup' = 'played', received = 0): ScoredHole => ({
  hole: n,
  par,
  strokes,
  kind,
  received,
  net: strokes - received,
});
const view = (total: number, toPar: number, rank: number, tied = false) => ({ total, toPar, rank, tied });

// Three holes (par 4, 4, 3) and three players. A and C tie for the lead on 0; B has a pickup on hole 2 and no handicap.
const holesInPlay = [
  { hole: 1, par: 4, strokeIndex: 5, yards: 400 },
  { hole: 2, par: 4, strokeIndex: 1, yards: 430 },
  { hole: 3, par: 3, strokeIndex: 9, yards: 160 },
];
const A: RecapPlayerInput = {
  playerId: 'A',
  groupId: 'g1',
  teamId: null,
  holes: [hole(1, 4, 4, 'played', 1), hole(2, 4, 5), hole(3, 3, 2)],
  pickups: 0,
  incomplete: false,
  playingHandicap: 1,
  gross: view(11, 0, 1, true),
  net: view(10, -1, 1),
};
const B: RecapPlayerInput = {
  playerId: 'B',
  groupId: 'g1',
  teamId: null,
  holes: [hole(1, 4, 5), hole(2, 4, 7, 'pickup'), hole(3, 3, 3)],
  pickups: 1,
  incomplete: false,
  playingHandicap: null,
  gross: view(15, 4, 3),
  net: null,
};
const C: RecapPlayerInput = {
  playerId: 'C',
  groupId: 'g2',
  teamId: null,
  holes: [hole(1, 4, 4), hole(2, 4, 4), hole(3, 3, 3)],
  pickups: 0,
  incomplete: false,
  playingHandicap: 0,
  gross: view(11, 0, 1, true),
  net: view(11, 0, 2),
};
const input: RecapInput = { holesInPlay, players: [A, B, C] };

describe('bucketOf', () => {
  it('sorts a score against par into five buckets', () => {
    expect([-3, -2, -1, 0, 1, 2, 5].map(bucketOf)).toEqual(['eagle', 'eagle', 'birdie', 'par', 'bogey', 'double', 'double']);
  });
});

describe('the hole breakdown', () => {
  const holes = buildHoleRecaps(input);

  it('averages each hole against par and ranks the toughest first, pickups included', () => {
    expect(holes.map((h) => h.avgToPar)).toEqual([0.33, 1.33, -0.33]);
    expect(holes.map((h) => h.rank)).toEqual([2, 1, 3]);
    expect(holes[1].avgStrokes).toBe(5.33);
    expect(holes[1].pickups).toBe(1);
  });

  it('counts how the field scored each hole', () => {
    expect(holes[1].dist).toEqual({ eagle: 0, birdie: 0, par: 1, bogey: 1, double: 1 });
    expect(holes[2].dist).toEqual({ eagle: 0, birdie: 1, par: 2, bogey: 0, double: 0 });
    expect(holes[0].scored).toBe(3);
  });

  it('lists who made the best and worst score on each hole', () => {
    expect(holes[0].best).toEqual({ strokes: 4, playerIds: ['A', 'C'], more: 0 });
    expect(holes[1].best).toEqual({ strokes: 4, playerIds: ['C'], more: 0 });
    expect(holes[1].worst).toEqual({ strokes: 7, playerIds: ['B'], more: 0 });
  });

  it('ranks net scores too, from the players who have a handicap only', () => {
    expect(holes[0].netScored).toBe(2);
    expect(holes[0].netAvgToPar).toBe(-0.5);
    expect(holes[1].netRank).toBe(1);
  });

  it('names the toughest and easiest hole, and says nothing when holes cannot be told apart', () => {
    expect(extremeHoles(holes)).toEqual({ toughest: [2], easiest: [3] });
    const level = (hole: number): HoleRecap => ({ ...holes[0], hole, avgToPar: 0.5, rank: 1 });
    expect(extremeHoles([level(1), level(2)])).toEqual({ toughest: [], easiest: [] });
    expect(extremeHoles([holes[0]])).toEqual({ toughest: [], easiest: [] });
    expect(extremeHoles([])).toEqual({ toughest: [], easiest: [] });
  });

  it('names every hole in a tie', () => {
    const tied: HoleRecap[] = [
      { ...holes[0], hole: 1, avgToPar: 1, rank: 1 },
      { ...holes[0], hole: 2, avgToPar: 1, rank: 1 },
      { ...holes[0], hole: 3, avgToPar: 0, rank: 3 },
    ];
    expect(extremeHoles(tied)).toEqual({ toughest: [1, 2], easiest: [3] });
  });

  it('leaves a hole nobody has scored unranked', () => {
    const none = buildHoleRecaps({ holesInPlay, players: [{ ...A, holes: [A.holes[0]] }] });
    expect(none[1]).toMatchObject({ scored: 0, avgToPar: null, rank: null, best: null, worst: null });
  });

  it('lists at most ten players on a hole and counts the rest', () => {
    const many: RecapPlayerInput[] = Array.from({ length: 13 }, (_, i) => ({ ...C, playerId: `P${String(i).padStart(2, '0')}` }));
    const r = buildHoleRecaps({ holesInPlay, players: many });
    expect(r[0].best?.playerIds).toHaveLength(10);
    expect(r[0].best?.more).toBe(3);
  });
});

describe('the field recap', () => {
  const holes = buildHoleRecaps(input);
  const field = buildFieldRecap(input, holes);

  it('names the winners and the margin, gross and net', () => {
    expect(field.winner.gross).toEqual({ playerIds: ['A', 'C'], total: 11, toPar: 0, margin: 4 });
    expect(field.winner.net).toEqual({ playerIds: ['A'], total: 10, toPar: -1, margin: 1 });
  });

  it('counts players, finishers, scores and pickups', () => {
    expect(field.players).toBe(3);
    expect(field.finished).toBe(3);
    expect(field.counts).toEqual({ eagle: 0, birdie: 1, par: 5, bogey: 2, double: 1 });
    expect(field.pickups).toBe(1);
  });

  it('lists the birdies and compares the front with the back', () => {
    expect(field.highlights).toEqual([{ playerId: 'A', hole: 3, strokes: 2, par: 3, bucket: 'birdie' }]);
    expect(field.front).toBe(1.66);
    expect(field.back).toBe(-0.33);
    expect(field.toughest).toEqual([2]);
  });

  it('has no winner when nobody has a ranked score yet', () => {
    const empty = buildFieldRecap({ holesInPlay, players: [{ ...A, holes: [], gross: null, net: null }] }, buildHoleRecaps({ holesInPlay, players: [] }));
    expect(empty.winner).toEqual({ gross: null, net: null });
    expect(empty.players).toBe(0);
  });

  it('puts eagles before birdies in the highlights', () => {
    const eagle: RecapPlayerInput = { ...C, playerId: 'E', holes: [hole(1, 4, 2), hole(2, 4, 3)] };
    const f = buildFieldRecap({ holesInPlay, players: [A, eagle] }, buildHoleRecaps({ holesInPlay, players: [A, eagle] }));
    expect(f.highlights.map((h) => `${h.playerId}${h.hole}${h.bucket}`)).toEqual(['E1eagle', 'E2birdie', 'A3birdie']);
  });
});

describe('the hole detail', () => {
  it('lists every score on a hole, best first', () => {
    const d = buildHoleDetail(input, holesInPlay[1]);
    expect(d.scores.map((s) => `${s.playerId}:${s.strokes}`)).toEqual(['C:4', 'A:5', 'B:7']);
    expect(d.scores[2]).toMatchObject({ kind: 'pickup', net: null, toPar: 3, groupId: 'g1' });
    expect(d).toMatchObject({ hole: 2, par: 4, strokeIndex: 1, yards: 430 });
  });
});

describe('the personal and group recap', () => {
  const mine = buildPersonalRecap(input, A);

  it('shows each hole next to what everyone else scored on it', () => {
    expect(mine.holes.map((h) => h.vsField)).toEqual([-0.5, -0.5, -1]);
    expect(mine.holes[0]).toMatchObject({ hole: 1, strokes: 4, net: 3, received: 1, toPar: 0, kind: 'played' });
  });

  it('finds the best and worst hole, and splits front and back', () => {
    expect(mine.bestHole).toEqual({ hole: 3, toPar: -1, vsField: -1 });
    expect(mine.worstHole).toEqual({ hole: 2, toPar: 1, vsField: -0.5 });
    expect(mine.front).toEqual({ holes: 2, strokes: 9, toPar: 1 });
    expect(mine.back).toEqual({ holes: 1, strokes: 2, toPar: -1 });
    expect(mine.counts).toEqual({ eagle: 0, birdie: 1, par: 1, bogey: 1, double: 0 });
  });

  it('lists the people they played with, best score first', () => {
    expect(mine.group.map((m) => m.playerId)).toEqual(['A', 'B']);
    expect(mine.group[0]).toMatchObject({ grossTotal: 11, grossToPar: 0, grossRank: 1, grossTied: true, netTotal: 10, thru: 3 });
    expect(mine.group[1]).toMatchObject({ playerId: 'B', netTotal: null, netRank: null });
  });

  it('hides net from a player with no handicap', () => {
    const b = buildPersonalRecap(input, B);
    expect(b.net).toBeNull();
    expect(b.holes.every((h) => h.net === null)).toBe(true);
    expect(b.pickups).toBe(1);
    expect(b.worstHole).toMatchObject({ hole: 2, toPar: 3 });
  });

  it('has no field comparison when the player is alone, and still lists themselves in their group', () => {
    const solo = buildPersonalRecap({ holesInPlay, players: [{ ...A, groupId: null }] }, { ...A, groupId: null });
    expect(solo.holes.every((h) => h.vsField === null)).toBe(true);
    expect(solo.group.map((m) => m.playerId)).toEqual(['A']);
  });

  it('copes with a player who has scored nothing', () => {
    const none = buildPersonalRecap(input, { ...A, holes: [], gross: null, net: null });
    expect(none).toMatchObject({ thru: 0, holes: [], front: null, back: null, bestHole: null, worstHole: null });
  });
});
