import { describe, expect, it } from 'vitest';

import {
  computeSkins,
  lockTimeFor,
  MAX_LOCK_BACKDATE_MS,
  resolveEntrant,
  SkinsAnswer,
  SkinsCompetitor,
  splitEntryPot,
} from '../src/skinsRules';

// Worked examples of the rules in docs/skins-design.md.

// A competitor from gross scores by hole; `net` defaults to gross, a number in `pickups` marks that hole a pickup.
function player(id: string, gross: (number | null)[], opts: { net?: (number | null)[]; pickups?: number[]; stillPlaying?: boolean } = {}): SkinsCompetitor {
  const scores = new Map();
  gross.forEach((g, i) => {
    if (g === null) return;
    scores.set(i + 1, { gross: g, net: opts.net?.[i] ?? g, pickup: opts.pickups?.includes(i + 1) ?? false });
  });
  return { id, scores, stillPlaying: opts.stillPlaying ?? true };
}

const run = (competitors: SkinsCompetitor[], opts: { holes?: number[]; scoring?: 'net' | 'gross'; ended?: boolean } = {}) =>
  computeSkins({ holesInPlay: opts.holes ?? [1, 2, 3], competitors, scoring: opts.scoring ?? 'gross', ended: opts.ended ?? false });

describe('winning a skin', () => {
  it('goes to the lone lowest score; a tie washes out and nobody gets it', () => {
    const out = run([player('alex', [3, 4, 5]), player('sam', [4, 4, 6]), player('jo', [5, 5, 4])]);
    expect(out.holes.map((h) => [h.status, h.winnerId, h.score])).toEqual([
      ['won', 'alex', 3],
      ['tied', null, 4],
      ['won', 'jo', 4],
    ]);
    expect(out.holes[1].leaders).toEqual(['alex', 'sam']);
    expect(out.won).toEqual({ alex: 1, jo: 1 });
    expect(out.totalSkins).toBe(2);
    expect(out.winners).toEqual(['alex', 'jo']);
  });

  it('uses net or gross as the game is set', () => {
    // Alex shoots 4; Sam shoots 5 with a stroke on the hole, so ties net and loses gross.
    const players = [player('alex', [4]), player('sam', [5], { net: [4] })];
    expect(run(players, { holes: [1], scoring: 'gross' }).holes[0]).toMatchObject({ status: 'won', winnerId: 'alex' });
    expect(run(players, { holes: [1], scoring: 'net' }).holes[0]).toMatchObject({ status: 'tied', winnerId: null });
  });

  it('never lets a pickup win or tie', () => {
    const tie = run([player('alex', [4]), player('sam', [4], { pickups: [1] })], { holes: [1] });
    expect(tie.holes[0]).toMatchObject({ status: 'won', winnerId: 'alex' });
    const low = run([player('alex', [6]), player('sam', [3], { pickups: [1] })], { holes: [1] });
    expect(low.holes[0]).toMatchObject({ status: 'won', winnerId: 'alex', score: 6 });
    const all = run([player('alex', [8], { pickups: [1] }), player('sam', [8], { pickups: [1] })], { holes: [1] });
    expect(all.holes[0]).toMatchObject({ status: 'none', winnerId: null, score: null, leaders: [] });
  });

  it('waits until everyone still playing has scored the hole, and shows who leads meanwhile', () => {
    const waiting = run([player('alex', [3]), player('sam', [4]), player('jo', [null])], { holes: [1] });
    expect(waiting.holes[0]).toMatchObject({ status: 'open', winnerId: null, score: 3, leaders: ['alex'], waitingOn: 1 });
    expect(waiting.totalSkins).toBe(0);
    const nobody = run([player('alex', [null]), player('sam', [null])], { holes: [1] });
    expect(nobody.holes[0]).toMatchObject({ status: 'open', score: null, leaders: [], waitingOn: 2 });
  });

  it('stops waiting for someone who has left, who keeps what they already won', () => {
    const out = run([player('alex', [3, null], { stillPlaying: false }), player('sam', [4, 4]), player('jo', [5, 5])], { holes: [1, 2] });
    expect(out.holes.map((h) => h.winnerId)).toEqual(['alex', 'sam']);
  });

  it('settles every hole once the round has ended, and gives nothing where fewer than two scored', () => {
    const out = run([player('alex', [4, 4, null]), player('sam', [5, null, null])], { ended: true });
    expect(out.holes.map((h) => h.status)).toEqual(['won', 'none', 'none']);
    expect(out.holes.map((h) => h.waitingOn)).toEqual([0, 0, 0]);
    expect(out.totalSkins).toBe(1);
  });

  it('gives nobody a hole that part of the field never got to play', () => {
    const scores = (gross: number) => new Map([1, 2].map((h) => [h, { gross, net: gross, pickup: false }]));
    const out = computeSkins({
      holesInPlay: [1, 2],
      competitors: [{ id: 'a', scores: scores(3), stillPlaying: true }, { id: 'b', scores: scores(4), stillPlaying: true }],
      scoring: 'gross',
      ended: true,
      cutShortHoles: new Set([2]),
    });
    expect(out.holes[0]).toMatchObject({ status: 'won', winnerId: 'a' });
    expect(out.holes[1]).toEqual({ hole: 2, status: 'none', winnerId: null, score: null, leaders: [], waitingOn: 0, cutShort: true });
    expect(out).toMatchObject({ totalSkins: 1, won: { a: 1 } });
  });

  it('counts only the holes in play', () => {
    const out = run([player('alex', [3, 3, 3]), player('sam', [4, 4, 4])], { holes: [2, 3] });
    expect(out.holes.map((h) => h.hole)).toEqual([2, 3]);
    expect(out.totalSkins).toBe(2);
  });
});

describe('the entry pot', () => {
  const ten = ['alex', 'sam', 'jo', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];

  it("splits the pot across the skins won (Jake's example: 10 players at $10, 5 skins)", () => {
    const pot = splitEntryPot({ entryCents: 1000, playerIds: ten, winners: ['alex', 'alex', 'sam', 'jo', 'alex'] });
    expect(pot.potCents).toBe(10000);
    expect(pot.perSkinCents).toBe(2000);
    expect(pot.balances.alex).toEqual({ paidIn: 1000, winnings: 6000, net: 5000 });
    expect(pot.balances.sam.net).toBe(1000);
    expect(pot.balances.jo.net).toBe(1000);
    expect(pot.balances.d.net).toBe(-1000);
  });

  it('returns every entry when nobody wins a skin', () => {
    const pot = splitEntryPot({ entryCents: 1000, playerIds: ten, winners: [] });
    expect(pot.perSkinCents).toBe(0);
    expect(Object.values(pot.balances).every((b) => b.net === 0 && b.winnings === 1000)).toBe(true);
  });

  it('gives the spare pennies to whoever won the earliest skin', () => {
    const pot = splitEntryPot({ entryCents: 1000, playerIds: ten, winners: ['sam', 'alex', 'jo'] });
    expect(pot.perSkinCents).toBe(3333);
    expect(pot.balances.sam.winnings).toBe(3334);
    expect(pot.balances.alex.winnings).toBe(3333);
    expect(pot.balances.jo.winnings).toBe(3333);
  });

  it('gives everything back on a cancelled round', () => {
    const pot = splitEntryPot({ entryCents: 1000, playerIds: ['a', 'b'], winners: ['a'], refund: true });
    expect(pot.balances).toEqual({ a: { paidIn: 1000, winnings: 1000, net: 0 }, b: { paidIn: 1000, winnings: 1000, net: 0 } });
  });

  it('always adds up to zero and hands out the whole pot', () => {
    for (let players = 2; players <= 24; players++) {
      const ids = Array.from({ length: players }, (_, i) => `p${i}`);
      for (let skins = 0; skins <= 18; skins++) {
        const winners = Array.from({ length: skins }, (_, i) => ids[(i * 7) % players]);
        for (const entryCents of [1, 500, 999, 2000]) {
          const balances = Object.values(splitEntryPot({ entryCents, playerIds: ids, winners }).balances);
          expect(balances.reduce((s, b) => s + b.net, 0)).toBe(0);
          expect(balances.reduce((s, b) => s + b.winnings, 0)).toBe(entryCents * players);
        }
      }
    }
  });
});

describe('who is in', () => {
  const answer = (isIn: boolean, atMs: number, byAdmin = false): SkinsAnswer => ({ in: isIn, by: 'x', byAdmin, atMs });
  const choose = (answers: SkinsAnswer[], opts: { lockAtMs?: number | null; unanswered?: 'in' | 'out'; inFieldAtStart?: boolean } = {}) =>
    resolveEntrant({
      settings: { participation: 'choose', unanswered: opts.unanswered ?? 'out' },
      answers,
      lockAtMs: opts.lockAtMs === undefined ? 1000 : opts.lockAtMs,
      inFieldAtStart: opts.inFieldAtStart ?? true,
    });

  it('is everyone when skins are mandatory', () => {
    const entrant = resolveEntrant({ settings: { participation: 'everyone', unanswered: 'out' }, answers: [], lockAtMs: 1000, inFieldAtStart: false });
    expect(entrant).toEqual({ in: true, source: 'everyone' });
  });

  it("takes a player's latest answer given by the lock", () => {
    expect(choose([answer(true, 100), answer(false, 200)])).toEqual({ in: false, source: 'player' });
  });

  it('ignores what a player changed after the lock', () => {
    expect(choose([answer(false, 100), answer(true, 2000)])).toEqual({ in: false, source: 'player' });
    expect(choose([answer(true, 2000)])).toEqual({ in: false, source: 'default' });
  });

  it("lets the organizer's answer stand, whenever it was given, over the player's own", () => {
    expect(choose([answer(true, 100), answer(false, 2000, true)])).toEqual({ in: false, source: 'admin' });
    expect(choose([answer(false, 100, true), answer(true, 200)])).toEqual({ in: false, source: 'admin' });
  });

  it('applies the OUT or IN choice to the unanswered only once play starts, and only to those there at the start', () => {
    expect(choose([], { unanswered: 'out' }).in).toBe(false);
    expect(choose([], { unanswered: 'in' }).in).toBe(true);
    expect(choose([], { unanswered: 'in', lockAtMs: null }).in).toBe(false);
    expect(choose([], { unanswered: 'in', inFieldAtStart: false }).in).toBe(false);
  });
});

describe('the lock time', () => {
  const now = 1_800_000_000_000;

  it('is when the score was typed, never later than when it arrived', () => {
    expect(lockTimeFor(now - 60_000, now)).toBe(now - 60_000);
    expect(lockTimeFor(now + 60_000, now)).toBe(now);
  });

  it('is not pulled back further than a round can last, so a badly set phone clock cannot wipe every answer', () => {
    expect(lockTimeFor(0, now)).toBe(now - MAX_LOCK_BACKDATE_MS);
  });
});
