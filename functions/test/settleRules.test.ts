import { describe, expect, it } from 'vitest';

import { buildBoard, planTransfers, settlesEverything } from '../src/settleRules';

describe('planTransfers', () => {
  it('pays three people back in three payments, and nobody with a zero balance appears', () => {
    const plan = planTransfers({ a: 3000, b: -1000, c: -1000, d: -1000, e: 0 });
    expect(plan).toHaveLength(3);
    expect(plan.every((t) => t.toId === 'a')).toBe(true);
    expect(settlesEverything({ a: 3000, b: -1000, c: -1000, d: -1000, e: 0 }, plan)).toBe(true);
  });

  it('finds the true minimum: two separate pairs are two payments, not three', () => {
    const balances = { a: 500, b: 700, c: -500, d: -700 };
    const plan = planTransfers(balances);
    expect(plan).toHaveLength(2);
    expect(settlesEverything(balances, plan)).toBe(true);
  });

  it('settles a group that owes each other in one fewer payment than it has people', () => {
    const balances = { a: 1000, b: 300, c: -800, d: -500 };
    const plan = planTransfers(balances);
    expect(plan).toHaveLength(3);
    expect(settlesEverything(balances, plan)).toBe(true);
  });

  it('gives the same answer every time', () => {
    const balances = { a: 700, b: 300, c: -400, d: -400, e: -200 };
    expect(planTransfers(balances)).toEqual(planTransfers({ ...balances }));
  });

  it('settles a big crowd, close to the minimum', () => {
    const balances: Record<string, number> = {};
    let total = 0;
    for (let i = 0; i < 24; i++) {
      const cents = ((i * 7919) % 41) * 100 - 2000;
      balances[`p${String(i).padStart(2, '0')}`] = cents;
      total += cents;
    }
    balances.p00 -= total;
    const plan = planTransfers(balances);
    expect(settlesEverything(balances, plan)).toBe(true);
    expect(plan.length).toBeLessThanOrEqual(23);
  });

  it('has nothing to settle when nobody owes anything', () => {
    expect(planTransfers({})).toEqual([]);
    expect(planTransfers({ a: 0, b: 0 })).toEqual([]);
  });
});

describe('buildBoard', () => {
  const round = (over: Record<string, unknown>) => ({
    roundId: 'r1',
    number: 1,
    date: null,
    status: 'finalized',
    entryCents: 1000,
    potCents: 2000,
    nets: { a: 1000, b: -1000 },
    settled: true,
    ...over,
  });

  it('is not final while a round is still being played, or has nothing yet', () => {
    expect(buildBoard({ rounds: [round({ status: 'live', settled: false })], payments: [] }).final).toBe(false);
    expect(buildBoard({ rounds: [round({ status: 'finalized', settled: false })], payments: [] }).final).toBe(false);
    expect(buildBoard({ rounds: [], payments: [] }).final).toBe(false);
    expect(buildBoard({ rounds: [round({})], payments: [] }).final).toBe(true);
  });

  it('ignores a cancelled round and takes payments off what is owed', () => {
    const board = buildBoard({
      rounds: [round({}), round({ roundId: 'r2', status: 'cancelled', nets: { a: 5000, b: -5000 } })],
      payments: [{ id: 'x', fromId: 'b', toId: 'a', cents: 400 }],
    });
    expect(board.final).toBe(true);
    expect(board.transfers).toEqual([{ fromId: 'b', toId: 'a', cents: 600 }]);
    expect(board.players.a).toMatchObject({ net: 1000, received: 400, balance: 600 });
  });

  it('keeps the earlier list when it still settles everything', () => {
    const rounds = [round({ nets: { a: 1000, b: -500, c: -500 } })];
    const previous = [
      { fromId: 'b', toId: 'a', cents: 500 },
      { fromId: 'c', toId: 'a', cents: 500 },
    ];
    expect(buildBoard({ rounds, payments: [], previous }).transfers).toEqual(previous);
    const moved = [round({ nets: { a: 2000, b: -1000, c: -1000 } })];
    expect(buildBoard({ rounds: moved, payments: [], previous }).transfers).toEqual([
      { fromId: 'b', toId: 'a', cents: 1000 },
      { fromId: 'c', toId: 'a', cents: 1000 },
    ]);
  });
});
