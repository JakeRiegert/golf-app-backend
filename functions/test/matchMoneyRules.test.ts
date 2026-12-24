import { describe, expect, it } from 'vitest';

import { matchMoney } from '../src/matchMoneyRules';

const side = (...ids: string[]) => ({ playerIds: ids });

describe('matchMoney', () => {
  it('moves the stake from the loser to the winner of a one-point match', () => {
    const r = matchMoney([{ sides: [side('a'), side('b')], segments: [{ points: [1, 0] }] }], 500);
    expect(r.nets).toEqual({ a: 500, b: -500 });
    expect(r.settledParts).toBe(1);
  });

  it('a halved part moves nothing, and an unsettled part is not counted', () => {
    const r = matchMoney([{ sides: [side('a'), side('b')], segments: [{ points: [0.5, 0.5] }, { points: null }] }], 500);
    expect(r.nets).toEqual({ a: 0, b: 0 });
    expect(r.settledParts).toBe(1);
  });

  it('pays every player of a best ball side, and a part worth two points is worth twice the stake', () => {
    const r = matchMoney([{ sides: [side('a', 'b'), side('c', 'd')], segments: [{ points: [0, 2] }] }], 1000);
    expect(r.nets).toEqual({ a: -2000, b: -2000, c: 2000, d: 2000 });
  });

  it('adds up the three parts of a match and several matches, and the total is zero', () => {
    const r = matchMoney(
      [
        { sides: [side('a'), side('b')], segments: [{ points: [1, 0] }, { points: [0, 1] }, { points: [1, 0] }] },
        { sides: [side('a'), side('c')], segments: [{ points: [0, 1] }] },
      ],
      500,
    );
    expect(r.nets).toEqual({ a: 0, b: -500, c: 500 });
    expect(Object.values(r.nets).reduce((x, y) => x + y, 0)).toBe(0);
  });

  it('keeps both sides equal when half a point of an odd stake does not divide', () => {
    const r = matchMoney([{ sides: [side('a'), side('b')], segments: [{ points: [0.75, 0.25] }] }], 101);
    expect(r.nets.a).toBe(-r.nets.b);
  });

  it('lists players in a match that has nothing settled yet at zero', () => {
    expect(matchMoney([{ sides: [side('a'), side('b')], segments: [{ points: null }] }], 500).nets).toEqual({ a: 0, b: 0 });
  });
});
