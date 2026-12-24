import { describe, expect, it } from 'vitest';

import { teamPot, validPotPlaces } from '../src/teamPotRules';

const team = (teamId: string, points: number, playerIds: string[]) => ({ teamId, points, playerIds });
const base = { entryCents: 2000, places: [100], tie: 'split' as const, tiebreakTeamId: null };
const sum = (n: Record<string, number>) => Object.values(n).reduce((a, b) => a + b, 0);

describe('validPotPlaces', () => {
  it('wants whole percents adding to 100, highest first, 1 to 8 of them', () => {
    expect(validPotPlaces([100])).toBe(true);
    expect(validPotPlaces([70, 30])).toBe(true);
    expect(validPotPlaces([50, 30, 20])).toBe(true);
    expect(validPotPlaces([60, 30])).toBe(false);
    expect(validPotPlaces([30, 70])).toBe(false);
    expect(validPotPlaces([50.5, 49.5])).toBe(false);
    expect(validPotPlaces([])).toBe(false);
    expect(validPotPlaces([12, 12, 12, 12, 12, 12, 12, 8, 8])).toBe(false);
    expect(validPotPlaces('100')).toBe(false);
  });
});

describe('teamPot', () => {
  it('pays the winning team, split among its players', () => {
    const r = teamPot([team('A', 7, ['a1', 'a2']), team('B', 5, ['b1', 'b2'])], base);
    expect(r.potCents).toBe(8000);
    expect(r.nets).toEqual({ a1: 2000, a2: 2000, b1: -2000, b2: -2000 });
    expect(r.teams.map((t) => [t.teamId, t.rank, t.shareCents])).toEqual([['A', 1, 8000], ['B', 2, 0]]);
  });

  it('balances when teams are different sizes', () => {
    const r = teamPot([team('A', 7, ['a1', 'a2', 'a3']), team('B', 5, ['b1'])], base);
    expect(r.potCents).toBe(8000);
    expect(sum(r.nets)).toBe(0);
    expect(r.nets.a1 + r.nets.a2 + r.nets.a3).toBe(2000 * 1);
    expect(r.nets.b1).toBe(-2000);
  });

  it('keeps every cent when a share does not divide', () => {
    const r = teamPot([team('A', 7, ['a1', 'a2', 'a3']), team('B', 5, ['b1'])], { ...base, entryCents: 1000 });
    expect(sum(r.nets)).toBe(0);
    expect(r.teams[0].payouts).toEqual({ a1: 1334, a2: 1333, a3: 1333 });
  });

  it('pays by place for three teams', () => {
    const r = teamPot([team('A', 5, ['a']), team('B', 3, ['b']), team('C', 1, ['c'])], { ...base, entryCents: 1000, places: [70, 30] });
    expect(r.potCents).toBe(3000);
    expect(r.teams.map((t) => t.shareCents)).toEqual([2100, 900, 0]);
    expect(r.nets).toEqual({ a: 1100, b: -100, c: -1000 });
  });

  it('splits a tie for first between the places it spans', () => {
    const r = teamPot([team('A', 5, ['a']), team('B', 5, ['b']), team('C', 1, ['c'])], { ...base, entryCents: 1000, places: [70, 30] });
    expect(r.teams.map((t) => [t.teamId, t.rank, t.tied, t.shareCents])).toEqual([['A', 1, true, 1500], ['B', 1, true, 1500], ['C', 3, false, 0]]);
    expect(sum(r.nets)).toBe(0);
  });

  it('winner takes all with a tie for first splits it in two', () => {
    const r = teamPot([team('A', 5, ['a1', 'a2']), team('B', 5, ['b1', 'b2'])], base);
    expect(r.nets).toEqual({ a1: 0, a2: 0, b1: 0, b2: 0 });
    expect(r.teams.map((t) => t.shareCents)).toEqual([4000, 4000]);
  });

  it('with a tiebreaker, waits for the organizer, then gives first place to the named team', () => {
    const tied = [team('A', 5, ['a1', 'a2']), team('B', 5, ['b1', 'b2'])];
    const waiting = teamPot(tied, { ...base, tie: 'tiebreak' });
    expect(waiting.pending).toBe(true);
    expect(waiting.teams.map((t) => t.shareCents)).toEqual([4000, 4000]);
    const named = teamPot(tied, { ...base, tie: 'tiebreak', tiebreakTeamId: 'B' });
    expect(named.pending).toBe(false);
    expect(named.teams.find((t) => t.teamId === 'B')?.shareCents).toBe(8000);
    expect(named.teams.find((t) => t.teamId === 'A')?.shareCents).toBe(0);
    expect(named.nets).toEqual({ a1: -2000, a2: -2000, b1: 2000, b2: 2000 });
  });

  it('with a tiebreaker and three teams, the other tied team gets second place', () => {
    const r = teamPot([team('A', 5, ['a']), team('B', 5, ['b']), team('C', 1, ['c'])], { ...base, entryCents: 1000, places: [70, 30], tie: 'tiebreak', tiebreakTeamId: 'A' });
    expect(r.teams.map((t) => [t.teamId, t.shareCents])).toEqual([['A', 2100], ['B', 900], ['C', 0]]);
  });

  it('a tiebreaker does not apply to a tie below first place', () => {
    const r = teamPot([team('A', 9, ['a']), team('B', 3, ['b']), team('C', 3, ['c'])], { ...base, entryCents: 1000, places: [50, 30, 20], tie: 'tiebreak' });
    expect(r.pending).toBe(false);
    expect(r.teams.map((t) => t.shareCents)).toEqual([1500, 750, 750]);
  });

  it('returns every entry when nobody has points', () => {
    const r = teamPot([team('A', 0, ['a']), team('B', 0, ['b'])], base);
    expect(r.returned).toBe(true);
    expect(r.nets).toEqual({ a: 0, b: 0 });
  });

  it('leaves a team with nobody in the pot out of it', () => {
    const r = teamPot([team('A', 5, ['a']), team('B', 3, []), team('C', 1, ['c'])], base);
    expect(r.playerCount).toBe(2);
    expect(r.nets).toEqual({ a: 2000, c: -2000 });
  });

  it('is empty with no entry or no players', () => {
    expect(teamPot([team('A', 5, ['a'])], { ...base, entryCents: 0 }).potCents).toBe(0);
    expect(teamPot([], base).potCents).toBe(0);
  });
});
