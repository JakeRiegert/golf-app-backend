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

const run = (
  competitors: SkinsCompetitor[],
  opts: { holes?: number[]; scoring?: 'net' | 'gross'; ended?: boolean; grossBreaksTie?: boolean; carryOver?: boolean; cutShortHoles?: Set<number> } = {},
) =>
  computeSkins({
    holesInPlay: opts.holes ?? [1, 2, 3],
    competitors,
    scoring: opts.scoring ?? 'gross',
    ended: opts.ended ?? false,
    grossBreaksTie: opts.grossBreaksTie,
    carryOver: opts.carryOver,
    cutShortHoles: opts.cutShortHoles,
  });

describe('the two tie switches', () => {
  // Alex shoots 4 with no stroke; Sam shoots 5 with a stroke: both net 4. Jo shoots 6 net 6.
  const netTie = () => [player('alex', [4, 4]), player('sam', [5, 5], { net: [4, 4] }), player('jo', [6, 6])];

  it('wash a tied hole when both are off', () => {
    const out = run(netTie(), { holes: [1], scoring: 'net' });
    expect(out.holes[0]).toMatchObject({ status: 'tied', winnerId: null, leaders: ['alex', 'sam'] });
    expect(out.holes[0].carries).toBeUndefined();
    expect(out.carryOut).toBe(0);
  });

  it('let the lowest gross break a net tie', () => {
    const out = run(netTie(), { holes: [1], scoring: 'net', grossBreaksTie: true });
    expect(out.holes[0]).toMatchObject({ status: 'won', winnerId: 'alex', score: 4, skins: 1, grossBreak: true });
    expect(out.winners).toEqual(['alex']);
  });

  it('stay tied when the gross scores tie too', () => {
    const players = [player('alex', [5]), player('sam', [5], { net: [4] }), player('jo', [5], { net: [4] })];
    // Alex net 5 loses; Sam and Jo tie net 4 and tie gross 5.
    const out = run(players, { holes: [1], scoring: 'net', grossBreaksTie: true });
    expect(out.holes[0]).toMatchObject({ status: 'tied', winnerId: null, leaders: ['jo', 'sam'] });
  });

  it('ignore low gross in a gross game, where a tie on the score is a tie on the gross', () => {
    const out = run([player('alex', [4]), player('sam', [4])], { holes: [1], scoring: 'gross', grossBreaksTie: true });
    expect(out.holes[0]).toMatchObject({ status: 'tied' });
  });

  it('only break the tie among the players who tied, and a pickup cannot take it', () => {
    // Sam picks up on gross 3 with net 3 (a pickup is never a winner or a tie), so Alex and Jo tie on net 4.
    const players = [player('alex', [4]), player('jo', [5], { net: [4] }), player('sam', [3], { pickups: [1] })];
    const out = run(players, { holes: [1], scoring: 'net', grossBreaksTie: true });
    expect(out.holes[0]).toMatchObject({ status: 'won', winnerId: 'alex', grossBreak: true });
  });

  it('carry a tied hole into the next, and the winner takes every skin that piled up', () => {
    const players = [player('alex', [4, 5, 3]), player('sam', [4, 5, 4]), player('jo', [5, 6, 5])];
    const out = run(players, { carryOver: true });
    expect(out.holes.map((h) => [h.status, h.winnerId, h.skins, h.carries])).toEqual([
      ['tied', null, undefined, true],
      ['tied', null, undefined, true],
      ['won', 'alex', 3, undefined],
    ]);
    expect(out.winners).toEqual(['alex', 'alex', 'alex']);
    expect(out.won).toEqual({ alex: 3 });
    expect(out.totalSkins).toBe(3);
    expect(out.carryOut).toBe(0);
  });

  it('let a carry die after the last hole', () => {
    const players = [player('alex', [3, 4, 4]), player('sam', [4, 4, 4])];
    const out = run(players, { carryOver: true, ended: true });
    expect(out.totalSkins).toBe(1);
    expect(out.carryOut).toBe(2);
  });

  it('wash as before when carry over is off', () => {
    const players = [player('alex', [4, 3]), player('sam', [4, 5])];
    const out = run(players, { holes: [1, 2] });
    expect(out.holes[1]).toMatchObject({ status: 'won', winnerId: 'alex', skins: 1 });
    expect(out.totalSkins).toBe(1);
  });

  it('make a later hole wait for an earlier one that is still open', () => {
    // Hole 1 still waits for Jo; hole 2 is fully scored with a lone low, but cannot be settled until hole 1 is.
    const waiting = run([player('alex', [4, 3]), player('sam', [4, 4]), player('jo', [null, 5])], { holes: [1, 2], carryOver: true });
    expect(waiting.holes[0]).toMatchObject({ status: 'open', waitingOn: 1 });
    expect(waiting.holes[1]).toMatchObject({ status: 'open', winnerId: null, waitingOn: 0, waitingForEarlier: true });
    expect(waiting.totalSkins).toBe(0);
    // Once Jo has scored hole 1 (a tie at 4, which carries), hole 2 is worth two.
    const settled = run([player('alex', [4, 3]), player('sam', [4, 4]), player('jo', [4, 5])], { holes: [1, 2], carryOver: true });
    expect(settled.holes[1]).toMatchObject({ status: 'won', winnerId: 'alex', skins: 2 });
    expect(settled.winners).toEqual(['alex', 'alex']);
  });

  it('do not make holes wait on each other when carry over is off', () => {
    const out = run([player('alex', [4, 3]), player('sam', [4, 4]), player('jo', [null, 5])], { holes: [1, 2] });
    expect(out.holes[1]).toMatchObject({ status: 'won', winnerId: 'alex' });
  });

  it('pass a carry over a hole the whole field never played, and over a hole nobody scored', () => {
    const players = [player('alex', [4, 4, 3, null, 3]), player('sam', [4, 4, 5, null, 4])];
    const out = run(players, { holes: [1, 2, 3, 4, 5], carryOver: true, ended: true, cutShortHoles: new Set([2]) });
    expect(out.holes[1]).toMatchObject({ status: 'none', cutShort: true });
    expect(out.holes[2]).toMatchObject({ status: 'won', winnerId: 'alex', skins: 2 });
    // Hole 4 was never played by anyone: no skin of its own, so hole 5 is worth one.
    expect(out.holes[3]).toMatchObject({ status: 'none' });
    expect(out.holes[3].carries).toBeUndefined();
    expect(out.holes[4]).toMatchObject({ status: 'won', winnerId: 'alex', skins: 1 });
  });

  it('carry a hole nobody could win (everyone picked up)', () => {
    const players = [player('alex', [8, 3], { pickups: [1] }), player('sam', [8, 4], { pickups: [1] })];
    const out = run(players, { holes: [1, 2], carryOver: true });
    expect(out.holes[0]).toMatchObject({ status: 'none', carries: true });
    expect(out.holes[1]).toMatchObject({ status: 'won', winnerId: 'alex', skins: 2 });
  });

  it('use both together: low gross first, then carry what is still tied', () => {
    const players = [player('alex', [4, 4, 4]), player('sam', [5, 4, 5], { net: [4, 4, 4] }), player('jo', [6, 6, 6])];
    const out = run(players, { scoring: 'net', grossBreaksTie: true, carryOver: true });
    // Hole 1: Alex and Sam tie net, Alex has the lower gross. Hole 2: tie on both, so it carries. Hole 3: Alex again, worth 2.
    expect(out.holes.map((h) => [h.status, h.winnerId, h.skins ?? null])).toEqual([
      ['won', 'alex', 1],
      ['tied', null, null],
      ['won', 'alex', 2],
    ]);
    expect(out.holes[0].grossBreak).toBe(true);
    expect(out.winners).toEqual(['alex', 'alex', 'alex']);
  });
});

describe('the pot with carried skins', () => {
  it('pays a two-skin hole as two skins, with the spare penny to the first skin', () => {
    const pot = splitEntryPot({ entryCents: 1000, playerIds: ['alex', 'sam', 'jo', 'dee'], winners: ['alex', 'alex', 'sam'] });
    expect(pot).toMatchObject({ potCents: 4000, perSkinCents: 1333 });
    expect(pot.balances.alex).toMatchObject({ winnings: 2667, net: 1667 });
    expect(pot.balances.sam).toMatchObject({ winnings: 1333, net: 333 });
    expect(Object.values(pot.balances).reduce((sum, b) => sum + b.net, 0)).toBe(0);
  });
});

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
