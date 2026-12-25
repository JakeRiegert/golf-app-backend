import { describe, expect, it } from 'vitest';

import {
  AwardSide,
  cleanAlternateShotConfig,
  cleanCredits,
  cleanScrambleConfig,
  computeAwards,
  driveStatus,
  sideHandicap,
  DEFAULT_ALTERNATE_SHOT,
  DEFAULT_SCRAMBLE,
} from '../src/sideScoreRules';

describe('configs', () => {
  it('fills in the USGA defaults and rejects what is wrong', () => {
    expect(cleanScrambleConfig(undefined)).toEqual(DEFAULT_SCRAMBLE);
    expect(cleanScrambleConfig({ minDrives: 3 })).toMatchObject({ minDrives: 3, credits: true, shares: { '2': [35, 15], '4': [25, 20, 15, 10] } });
    expect(cleanScrambleConfig({ shares: { '2': [40, 10] } })).toMatchObject({ shares: { '2': [40, 10], '3': [30, 20, 10] } });
    expect(cleanScrambleConfig({ shares: { '2': [40] } })).toMatch(/2 whole percentages/);
    expect(cleanScrambleConfig({ shares: { '5': [1, 1, 1, 1, 1] } })).toMatch(/2, 3 or 4/);
    expect(cleanScrambleConfig({ minDrives: 40 })).toMatch(/minDrives/);
    expect(cleanScrambleConfig({ nope: 1 })).toMatch(/not a scramble setting/);
    expect(cleanAlternateShotConfig(undefined)).toEqual(DEFAULT_ALTERNATE_SHOT);
    expect(cleanAlternateShotConfig({ variant: 'double' })).toEqual({ variant: 'double', allowancePercent: 50 });
    expect(cleanAlternateShotConfig({ variant: 'triple' })).toMatch(/variant/);
    expect(cleanAlternateShotConfig({ allowancePercent: 120 })).toMatch(/allowancePercent/);
  });
});

describe('side handicap', () => {
  it('scramble: the lowest handicap takes the biggest share', () => {
    // 2 players: 35% of 6 + 15% of 14 = 2.1 + 2.1 = 4.2 -> 4
    expect(sideHandicap('scramble', DEFAULT_SCRAMBLE, [14, 6])).toBe(4);
    // 3 players: 30% of 4 + 20% of 10 + 10% of 20 = 1.2 + 2 + 2 = 5.2 -> 5
    expect(sideHandicap('scramble', DEFAULT_SCRAMBLE, [20, 4, 10])).toBe(5);
    // 4 players: 25% of 2 + 20% of 8 + 15% of 12 + 10% of 20 = 0.5 + 1.6 + 1.8 + 2 = 5.9 -> 6
    expect(sideHandicap('scramble', DEFAULT_SCRAMBLE, [20, 2, 12, 8])).toBe(6);
  });
  it('alternate shot (and double alternate): half of the two added together', () => {
    expect(sideHandicap('alternateShot', DEFAULT_ALTERNATE_SHOT, [10, 15])).toBe(13); // 12.5 rounds up
    expect(sideHandicap('alternateShot', { variant: 'double', allowancePercent: 50 }, [8, 8])).toBe(8);
    expect(sideHandicap('alternateShot', { variant: 'standard', allowancePercent: 100 }, [10, 15])).toBe(25);
  });
  it('a plus handicap pulls the side down', () => {
    expect(sideHandicap('alternateShot', DEFAULT_ALTERNATE_SHOT, [-2, 6])).toBe(2);
  });
});

describe('credits', () => {
  const members = ['a', 'b', 'c'];
  it('keeps names on the side, drops the drive on a par 3, and credits both when the drive reached the green', () => {
    expect(cleanCredits({ drive: 'a', approach: 'b', putt: 'c' }, { par: 4, members, strokes: 4 })).toEqual({ drive: 'a', approach: 'b', putt: 'c' });
    expect(cleanCredits({ drive: 'a', approach: 'b', putt: 'c' }, { par: 3, members, strokes: 3 })).toEqual({ approach: 'b', putt: 'c' });
    expect(cleanCredits({ drive: 'a', droveGreen: true, putt: 'b' }, { par: 4, members, strokes: 3 })).toEqual({ drive: 'a', approach: 'a', droveGreen: true, putt: 'b' });
    expect(cleanCredits({ droveGreen: true }, { par: 4, members, strokes: 3 })).toBeNull();
    expect(cleanCredits({ drive: 'zz', putt: 'a' }, { par: 4, members, strokes: 4 })).toEqual({ putt: 'a' });
    expect(cleanCredits({ extras: ['a', 'zz', 'b'] }, { par: 5, members, strokes: 6 })).toEqual({ extras: ['a', 'b'] });
    expect(cleanCredits('nope', { par: 4, members, strokes: 4 })).toBeNull();
  });
  it('drops credits that name more shots than strokes were taken', () => {
    expect(cleanCredits({ drive: 'a', approach: 'b', putt: 'c' }, { par: 4, members, strokes: 2 })).toBeNull();
    // A drive that reached the green is one shot: two strokes are enough for it and a putt.
    expect(cleanCredits({ drive: 'a', droveGreen: true, putt: 'b' }, { par: 4, members, strokes: 2 })).toMatchObject({ droveGreen: true });
  });
});

const hole = (n: number, par: number, strokes: number, credits: AwardSide['holes'][number]['credits']): AwardSide['holes'][number] => ({
  hole: n,
  par,
  strokes,
  toPar: strokes - par,
  credits,
});

describe('awards', () => {
  const side: AwardSide = {
    sideId: 's1',
    groupId: 'g1',
    playerIds: ['a', 'b', 'c', 'd'],
    holes: [
      hole(1, 4, 3, { drive: 'a', approach: 'b', putt: 'b' }), // birdie
      hole(2, 4, 4, { drive: 'a', approach: 'b', putt: 'c' }),
      hole(3, 3, 3, { approach: 'b', putt: 'c' }),
      hole(4, 5, 4, { drive: 'a', approach: 'a', droveGreen: true, putt: 'c', extras: ['b'] }), // birdie
      hole(5, 4, 4, null), // not tracked
      hole(6, 4, 4, { drive: 'c', approach: 'b', putt: 'b' }),
    ],
  };
  const awards = computeAwards([side], 6);
  it('hands out the position awards', () => {
    const set = awards.bySide.s1;
    expect(set.bigStick).toEqual({ playerIds: ['a'], count: 3 });
    expect(set.seedPlanter).toEqual({ playerIds: ['b'], count: 4 });
    expect(set.putter).toEqual({ playerIds: ['c'], count: 3 });
    // Shots used: a 4 (3 drives + the approach at hole 4), b 7 (4 approaches, 2 putts, an extra), c 4, d 0.
    expect(set.mvp).toEqual({ playerIds: ['b'], count: 7 });
    expect(set.vibes).toEqual({ playerIds: ['d'], count: 0 });
    expect(awards.tracked.s1).toBe(5);
  });
  it('counts shots used on birdie holes, the longest stretch without a shot, and tells the story of each birdie', () => {
    const set = awards.bySide.s1;
    // Birdie holes 1 and 4: a drive 1, b approach+putt 1, a drive+approach (4), c putt (4), b extra (4).
    expect(set.birdieMaker).toEqual({ playerIds: ['a', 'b'], count: 3 });
    // d never plays a shot: blank on holes 1-4, then the untracked hole 5 breaks it, then hole 6: 4 and 1.
    expect(set.witnessProtection).toEqual({ playerIds: ['d'], count: 4 });
    expect(awards.stories.map((s) => s.hole)).toEqual([1, 4]);
    expect(awards.stories[0]).toMatchObject({ sideId: 's1', toPar: -1 });
  });
  it('has no vibes guy when everyone is level, and nothing without credits', () => {
    const level: AwardSide = { sideId: 's2', groupId: 'g', playerIds: ['x', 'y'], holes: [hole(1, 4, 4, { drive: 'x', putt: 'y' })] };
    expect(computeAwards([level], 1).bySide.s2.vibes).toBeNull();
    const none: AwardSide = { sideId: 's3', groupId: 'g', playerIds: ['x', 'y'], holes: [hole(1, 4, 4, null)] };
    const out = computeAwards([none], 1);
    expect(out.bySide.s3.mvp).toBeNull();
    expect(out.field).toBeNull();
  });
  it('even steven: the side whose shots were spread most evenly, across sides that tracked half the round', () => {
    const even: AwardSide = { sideId: 'e', groupId: 'g', playerIds: ['p', 'q'], holes: [hole(1, 4, 4, { drive: 'p', putt: 'q' }), hole(2, 4, 4, { drive: 'q', putt: 'p' })] };
    const lopsided: AwardSide = { sideId: 'l', groupId: 'g', playerIds: ['r', 's'], holes: [hole(1, 4, 4, { drive: 'r', putt: 'r' }), hole(2, 4, 4, { drive: 'r', putt: 'r' })] };
    const out = computeAwards([even, lopsided], 2);
    expect(out.evenSteven).toEqual({ sideIds: ['e'], gap: 0 });
    expect(out.field?.mvp).toEqual({ playerIds: ['r'], count: 4 });
  });
});

describe('minimum drives', () => {
  it('counts the drives used and the holes left, and says when it is tight or out of reach', () => {
    const holes = [1, 2, 3, 4, 5, 6].map((h) => ({ hole: h, par: h === 3 ? 3 : 4 }));
    const side: AwardSide = {
      sideId: 's',
      groupId: 'g',
      playerIds: ['a', 'b'],
      holes: [hole(1, 4, 4, { drive: 'a' }), hole(2, 4, 4, { drive: 'a' }), hole(3, 3, 3, null), hole(4, 4, 4, { drive: 'a' })],
    };
    // Holes 5 and 6 are left (both drivable). Minimum 3: a has 3 (fine), b has 0 and needs 3 with 2 holes left: short.
    const status = driveStatus(side, holes, 3);
    expect(status.find((s) => s.playerId === 'a')).toMatchObject({ used: 3, needed: 0, state: 'ok' });
    expect(status.find((s) => s.playerId === 'b')).toMatchObject({ used: 0, needed: 3, remaining: 2, state: 'short' });
    // Minimum 2: b needs 2 with exactly 2 holes left: tight.
    expect(driveStatus(side, holes, 2).find((s) => s.playerId === 'b')?.state).toBe('tight');
    expect(driveStatus(side, holes, 0)).toEqual([]);
  });
});
