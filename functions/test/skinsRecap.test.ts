import { describe, expect, it } from 'vitest';

import { buildSkinsMoneyRecap, buildSkinsRecap } from '../src/skinsRecap';

// Pure: the skins recap is built from the results document the skins engine wrote.
const hole = (n: number, over: Record<string, unknown>) => ({ hole: n, status: 'none', winnerId: null, score: null, leaders: [], waitingOn: 0, ...over });

const field = {
  scoring: 'net',
  grossBreaksTie: true,
  carryOver: true,
  carryOut: 1,
  totalSkins: 4,
  won: { b: 3, a: 1, c: 0 },
  holes: [
    hole(2, { status: 'tied', score: 4, leaders: ['a', 'b'], carries: true }),
    hole(1, { status: 'won', winnerId: 'a', score: 3, skins: 1, grossBreak: true }),
    hole(3, { status: 'won', winnerId: 'b', score: 4, skins: 3 }),
    hole(4, { status: 'tied', score: 5, leaders: ['a', 'b'] }),
    hole(5, { status: 'none', cutShort: true }),
    hole(6, { status: 'none' }),
    hole(7, { status: 'tied', score: 4, leaders: ['a', 'b'], carries: true }),
  ],
};

describe('the skins recap', () => {
  it('lists the winners, most skins first, and the holes in order', () => {
    const recap = buildSkinsRecap(field);
    expect(recap.standings).toEqual([
      { playerId: 'b', skins: 3 },
      { playerId: 'a', skins: 1 },
    ]);
    expect(recap.wins).toEqual([
      { hole: 1, playerId: 'a', skins: 1, score: 3, grossBreak: true },
      { hole: 3, playerId: 'b', skins: 3, score: 4, grossBreak: false },
    ]);
    expect(recap).toMatchObject({ scoring: 'net', grossBreaksTie: true, carryOver: true, totalSkins: 4, deadCarry: 1, holesInPlay: 7 });
  });

  it('names the biggest skin only when a carry landed on it', () => {
    expect(buildSkinsRecap(field).biggest).toMatchObject({ hole: 3, playerId: 'b', skins: 3 });
    expect(buildSkinsRecap({ ...field, holes: [field.holes[1]], won: { a: 1 }, totalSkins: 1 }).biggest).toBeNull();
  });

  it('counts the holes that gave nobody a skin by why', () => {
    expect(buildSkinsRecap(field)).toMatchObject({ washedHoles: 1, carriedHoles: 2, voidHoles: 1, emptyHoles: 1 });
  });

  it('breaks equal skins by player id and copes with a round that has none', () => {
    expect(buildSkinsRecap({ ...field, won: { z: 1, m: 1 } }).standings.map((s) => s.playerId)).toEqual(['m', 'z']);
    expect(buildSkinsRecap({ scoring: 'gross', holes: [], won: {}, totalSkins: 0 })).toMatchObject({ standings: [], wins: [], biggest: null, totalSkins: 0, deadCarry: 0 });
  });
});

describe('the skins money recap', () => {
  it('has each player\'s skins, what they put in, won and are up or down, best first', () => {
    const money = buildSkinsMoneyRecap(field, {
      entryCents: 1000,
      potCents: 4000,
      perSkinCents: 1000,
      balances: {
        a: { paidIn: 1000, winnings: 1000, net: 0 },
        b: { paidIn: 1000, winnings: 3000, net: 2000 },
        c: { paidIn: 1000, winnings: 0, net: -1000 },
        d: { paidIn: 1000, winnings: 0, net: -1000 },
      },
    });
    expect(money).toMatchObject({ entryCents: 1000, potCents: 4000, perSkinCents: 1000 });
    expect(money.players).toEqual([
      { playerId: 'b', skins: 3, paidInCents: 1000, winningsCents: 3000, netCents: 2000 },
      { playerId: 'a', skins: 1, paidInCents: 1000, winningsCents: 1000, netCents: 0 },
      { playerId: 'c', skins: 0, paidInCents: 1000, winningsCents: 0, netCents: -1000 },
      { playerId: 'd', skins: 0, paidInCents: 1000, winningsCents: 0, netCents: -1000 },
    ]);
  });
});
