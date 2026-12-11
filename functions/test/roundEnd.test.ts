import { describe, expect, it } from 'vitest';

import { cardStatuses, countedHoles, missingHoles, outstandingOf } from '../src/roundEnd';
import { strokePlayStandings } from '../src/strokePlay';

// Pure checks, no emulator: which holes a round counts, who still has holes missing, and that an "incomplete" player
// is listed with their score but given no position.

const card = (...holes: number[]) => ({ holes: Object.fromEntries(holes.map((h) => [String(h), { strokes: 4, kind: 'played' }])) });

describe('countedHoles', () => {
  it('lists the holes in play, back nine and skipped holes included', () => {
    expect(countedHoles({ firstHole: 1, holesPlanned: 9 })).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(countedHoles({ firstHole: 10, holesPlanned: 9 })).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18]);
    expect(countedHoles({ firstHole: 1, holesPlanned: 9, skippedHoles: [3, 4] })).toEqual([1, 2, 5, 6, 7, 8, 9]);
  });
});

describe('missingHoles', () => {
  const counted = [1, 2, 3, 4];
  it('is every hole for a player with no card, and only the unscored ones otherwise', () => {
    expect(missingHoles(counted, undefined)).toEqual([1, 2, 3, 4]);
    expect(missingHoles(counted, card(1, 2))).toEqual([3, 4]);
    expect(missingHoles(counted, card(1, 2, 3, 4))).toEqual([]);
  });

  it('ignores a hole the round does not count', () => {
    expect(missingHoles(counted, card(1, 2, 3, 4, 9))).toEqual([]);
  });
});

describe('cardStatuses and outstandingOf', () => {
  const groups = [
    { id: 'g1', playerIds: ['a', 'b'] },
    { id: 'g2', playerIds: ['c', 'd'] },
  ];
  const cards = new Map([
    ['a', card(1, 2, 3, 4)],
    ['b', card(1, 2)],
    ['c', card(1)],
    // d has no card at all (a no-show).
  ]);
  const base = { counted: [1, 2, 3, 4], groups, cards, incomplete: {}, withdrawn: new Set<string>() };

  it('puts everyone in a group in the field, a no-show included', () => {
    const statuses = cardStatuses(base);
    expect(statuses.map((s) => s.playerId)).toEqual(['a', 'b', 'c', 'd']);
    expect(statuses.find((s) => s.playerId === 'd')).toMatchObject({ groupId: 'g2', missing: [1, 2, 3, 4], marked: false });
  });

  it('counts only unmarked cards with holes missing as outstanding', () => {
    expect(outstandingOf(cardStatuses(base)).map((s) => s.playerId)).toEqual(['b', 'c', 'd']);
    const marked = cardStatuses({ ...base, incomplete: { b: {}, d: {} } });
    expect(outstandingOf(marked).map((s) => s.playerId)).toEqual(['c']);
  });

  it('leaves out a withdrawn player, and includes a card holder who is no longer in a group', () => {
    expect(cardStatuses({ ...base, withdrawn: new Set(['d']) }).map((s) => s.playerId)).toEqual(['a', 'b', 'c']);
    const extra = cardStatuses({ ...base, cards: new Map([...cards, ['z', card(1)]]) });
    expect(extra.find((s) => s.playerId === 'z')).toMatchObject({ groupId: null, missing: [2, 3, 4] });
  });
});

describe('strokePlayStandings with unranked players', () => {
  const hole = (n: number, strokes: number) => ({ hole: n, par: 4, strokes, net: strokes, kind: 'played' as const, received: 0 });
  const players = [
    { playerId: 'a', holes: [hole(1, 4), hole(2, 4)], hasNet: true },
    { playerId: 'b', holes: [hole(1, 3), hole(2, 3)], hasNet: true }, // best score, but marked incomplete
    { playerId: 'c', holes: [hole(1, 5), hole(2, 5)], hasNet: true },
  ];

  it('lists an unranked player with their score and no position, and ranks the rest as if they were absent', () => {
    const rows = strokePlayStandings(players, { holesInPlay: 4, countback: false, unranked: new Set(['b']) });
    const byId = Object.fromEntries(rows.map((r) => [r.playerId, r]));
    expect(byId.b.gross).toMatchObject({ total: 6, toPar: -2, rank: null, tied: false });
    expect(byId.b.net).toMatchObject({ rank: null });
    expect(byId.a.gross?.rank).toBe(1);
    expect(byId.c.gross?.rank).toBe(2);
  });
});
