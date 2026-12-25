import { HttpsError } from 'firebase-functions/v2/https';
import { describe, expect, it } from 'vitest';

import {
  cleanCourse,
  cleanDefaultTee,
  cleanFirstHole,
  cleanFormats,
  cleanGroups,
  cleanHolesPlanned,
  cleanMaxGroupSize,
  cleanRatingTable,
  cleanRoundName,
  cleanScoring,
  cleanSkippedHoles,
  cleanTeeTime,
  cleanTimeZone,
  courseSummary,
  parForTable,
  playRange,
  sameValue,
  stableStringify,
} from '../src/roundRules';

// Pure checks, no emulator.

function invalid(fn: () => unknown, fragment?: string) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HttpsError);
    expect((err as HttpsError).code).toBe('invalid-argument');
    if (fragment) expect((err as HttpsError).message).toContain(fragment);
    return;
  }
  throw new Error('expected invalid-argument');
}

const holes = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ par: 4, strokeIndex: i + 1, yards: 350 + i }));
const course = (count = 18) => ({ name: 'Pebble Beach', tees: 'Blue', rating: 74.9, slope: 144, holes: holes(count) });

// A course in the tee-set shape: two tees, men's and women's rankings, and a hole where the women's par differs.
function multiTee() {
  return {
    name: 'Four Bridges',
    holes: Array.from({ length: 18 }, (_, i) => ({
      par: i === 2 ? 3 : 4,
      parWomen: i === 2 || i === 0 ? 4 : null,
      strokeIndex: i + 1,
      strokeIndexWomen: ((i * 7) % 18) + 1,
    })) as { par: number; parWomen: number | null; strokeIndex: number; strokeIndexWomen?: number }[],
    tees: [
      { name: 'Black', yards: Array.from({ length: 18 }, (_, i) => 333 + i) as (number | null)[], men: null as { rating: number; slope: number } | null, women: null as { rating: number; slope: number } | null },
      {
        id: 'blue',
        name: 'Blue',
        yards: Array(18).fill(330) as (number | null)[],
        men: { rating: 71.2, slope: 128 } as { rating: number; slope: number } | null,
        women: { rating: 76.4, slope: 130 } as { rating: number; slope: number } | null,
      },
    ] as { id?: string; name: string; yards: (number | null)[]; men: { rating: number; slope: number } | null; women: { rating: number; slope: number } | null }[],
  };
}

describe('round name', () => {
  it('trims, and treats empty or missing as no name', () => {
    expect(cleanRoundName('  Friday AM ')).toBe('Friday AM');
    expect(cleanRoundName('')).toBeNull();
    expect(cleanRoundName('   ')).toBeNull();
    expect(cleanRoundName(undefined)).toBeNull();
    expect(cleanRoundName(null)).toBeNull();
  });

  it('allows exactly 40 characters and refuses 41, non-text and control characters', () => {
    expect(cleanRoundName('x'.repeat(40))).toHaveLength(40);
    invalid(() => cleanRoundName('x'.repeat(41)), '40');
    invalid(() => cleanRoundName(5), 'text');
    invalid(() => cleanRoundName('a\tb'), 'control');
  });
});

describe('holes in play', () => {
  it('allows 9 or 18 holes only', () => {
    expect(cleanHolesPlanned(18)).toBe(18);
    expect(cleanHolesPlanned(9)).toBe(9);
    for (const value of [0, 12, 27, '18', null, undefined]) invalid(() => cleanHolesPlanned(value));
  });

  it('starts a nine on hole 1 or 10, and an 18 on hole 1', () => {
    expect(cleanFirstHole(1, 9)).toBe(1);
    expect(cleanFirstHole(10, 9)).toBe(10);
    expect(cleanFirstHole(1, 18)).toBe(1);
    invalid(() => cleanFirstHole(10, 18), 'starts at hole 1');
    invalid(() => cleanFirstHole(5, 9));
  });

  it('computes the range a round plays', () => {
    expect(playRange(1, 18)).toEqual({ first: 1, last: 18 });
    expect(playRange(10, 9)).toEqual({ first: 10, last: 18 });
  });

  it('validates group size', () => {
    expect(cleanMaxGroupSize(4)).toBe(4);
    expect(cleanMaxGroupSize(1)).toBe(1);
    expect(cleanMaxGroupSize(8)).toBe(8);
    for (const value of [0, 9, 2.5, '4']) invalid(() => cleanMaxGroupSize(value));
  });

  it('sorts skipped holes, drops repeats, and keeps at least one hole in play', () => {
    expect(cleanSkippedHoles([7, 3, 3], playRange(1, 18))).toEqual([3, 7]);
    expect(cleanSkippedHoles([], playRange(1, 9))).toEqual([]);
    invalid(() => cleanSkippedHoles([19], playRange(1, 18)));
    invalid(() => cleanSkippedHoles([1], playRange(10, 9)), 'from 10 to 18');
    invalid(() => cleanSkippedHoles(Array.from({ length: 9 }, (_, i) => i + 1), playRange(1, 9)), 'stay in play');
    invalid(() => cleanSkippedHoles('3', playRange(1, 18)));
  });
});

describe('time zone and tee times', () => {
  it('accepts real zones and treats empty as none', () => {
    expect(cleanTimeZone('America/Chicago')).toBe('America/Chicago');
    expect(cleanTimeZone('UTC')).toBe('UTC');
    expect(cleanTimeZone(undefined)).toBeNull();
    expect(cleanTimeZone(null)).toBeNull();
    invalid(() => cleanTimeZone('Mars/Olympus'));
    invalid(() => cleanTimeZone(5));
  });

  it('requires an explicit offset so a tee time is an exact instant', () => {
    expect(cleanTeeTime('2026-11-14T13:30:00-06:00')?.toISOString()).toBe('2026-11-14T19:30:00.000Z');
    expect(cleanTeeTime('2026-11-14T19:30:00Z')?.toISOString()).toBe('2026-11-14T19:30:00.000Z');
    expect(cleanTeeTime('2026-11-14T19:30Z')?.toISOString()).toBe('2026-11-14T19:30:00.000Z');
    expect(cleanTeeTime(null)).toBeNull();
    expect(cleanTeeTime(undefined)).toBeNull();
    invalid(() => cleanTeeTime('2026-11-14T13:30:00'), 'time zone');
    invalid(() => cleanTeeTime('2026-11-14'));
    invalid(() => cleanTeeTime('2026-13-14T13:30:00Z'));
    invalid(() => cleanTeeTime(1731600000000));
    invalid(() => cleanTeeTime('1999-01-01T00:00:00Z'));
  });
});

describe('course snapshot', () => {
  it('accepts a full 18-hole course and normalizes it', () => {
    const cleaned = cleanCourse({ ...course(), name: '  Pebble Beach ' }, playRange(1, 18));
    expect(cleaned?.name).toBe('Pebble Beach');
    expect(cleaned?.holes).toHaveLength(18);
    // The older single-tee spelling becomes one tee set.
    expect(cleaned?.tees).toHaveLength(1);
    expect(cleaned?.tees[0]).toMatchObject({ id: 't1', name: 'Blue', men: { rating: 74.9, slope: 144 }, women: null });
    expect(cleaned?.tees[0].yards[0]).toBe(350);
  });

  it('lets rating, slope, tees and yards be missing', () => {
    const cleaned = cleanCourse({ name: 'Muni', holes: holes(18).map(({ par, strokeIndex }) => ({ par, strokeIndex })) }, playRange(1, 18));
    expect(cleaned).toMatchObject({ tees: [] });
    expect(cleaned?.holes[0]).toEqual({ par: 4, parWomen: null, strokeIndex: 1, strokeIndexWomen: null });
  });

  it('stores tee sets with their own yards, and ratings for men and for women', () => {
    const cleaned = cleanCourse(multiTee(), playRange(1, 18));
    expect(cleaned?.tees.map((tee) => tee.name)).toEqual(['Black', 'Blue']);
    expect(cleaned?.tees.map((tee) => tee.id)).toEqual(['t1', 'blue']);
    expect(cleaned?.tees[0].yards[17]).toBe(350);
    expect(cleaned?.tees[1]).toMatchObject({ men: { rating: 71.2, slope: 128 }, women: { rating: 76.4, slope: 130 } });
    expect(cleaned?.holes[2]).toMatchObject({ par: 3, parWomen: 4, strokeIndex: 3, strokeIndexWomen: 15 });
  });

  it('refuses a women hole ranking that is partial or repeats a number', () => {
    const partial = multiTee();
    delete (partial.holes[5] as { strokeIndexWomen?: number }).strokeIndexWomen;
    invalid(() => cleanCourse(partial, playRange(1, 18)), 'every hole or for none');
    const repeated = multiTee();
    repeated.holes[0].strokeIndexWomen = 2;
    invalid(() => cleanCourse(repeated, playRange(1, 18)), 'strokeIndexWomen');
  });

  it('checks tee sets: names, ids, yards length, ratings, count, and mixing the two spellings', () => {
    const dup = multiTee();
    dup.tees[1].name = 'black';
    invalid(() => cleanCourse(dup, playRange(1, 18)), 'already named');
    const sameId = multiTee();
    sameId.tees[1].id = 't1';
    invalid(() => cleanCourse(sameId, playRange(1, 18)), 'used twice');
    const short = multiTee();
    short.tees[0].yards = short.tees[0].yards.slice(0, 17);
    invalid(() => cleanCourse(short, playRange(1, 18)), 'must list 18 holes');
    const badYards = multiTee();
    badYards.tees[0].yards[3] = 5000;
    invalid(() => cleanCourse(badYards, playRange(1, 18)), 'hole 4: yards');
    const badRating = multiTee();
    badRating.tees[1].women = { rating: 20, slope: 130 };
    invalid(() => cleanCourse(badRating, playRange(1, 18)), 'rating');
    const badSlope = multiTee();
    badSlope.tees[1].men = { rating: 71, slope: 300 };
    invalid(() => cleanCourse(badSlope, playRange(1, 18)), 'slope');
    const tooMany = multiTee();
    tooMany.tees = Array.from({ length: 9 }, (_, i) => ({ id: `x${i}`, name: `T${i}`, yards: Array(18).fill(300), men: null, women: null }));
    invalid(() => cleanCourse(tooMany, playRange(1, 18)), 'at most 8');
    invalid(() => cleanCourse({ ...multiTee(), rating: 71 }, playRange(1, 18)), 'inside each tee set');
    invalid(() => cleanCourse({ ...multiTee(), tees: 5 }, playRange(1, 18)), 'course.tees');
    invalid(() => cleanCourse({ ...multiTee(), tees: [{ name: 'A', colour: 'x' }] }, playRange(1, 18)), 'colour');
  });

  it('gives each hole the par for the table a player plays', () => {
    const cleaned = cleanCourse(multiTee(), playRange(1, 18))!;
    expect(parForTable(cleaned, 3, 'men')).toBe(3);
    expect(parForTable(cleaned, 3, 'women')).toBe(4);
    expect(parForTable(cleaned, 1, 'women')).toBe(4);
    expect(parForTable(cleaned, 19, 'men')).toBeNull();
    expect(cleanRatingTable('women')).toBe('women');
    invalid(() => cleanRatingTable('both'), 'men');
  });

  it('picks the default tee: explicit must exist, otherwise falls back to the first', () => {
    const cleaned = cleanCourse(multiTee(), playRange(1, 18))!;
    expect(cleanDefaultTee('blue', cleaned, true)).toBe('blue');
    expect(cleanDefaultTee(undefined, cleaned, false)).toBe('t1');
    expect(cleanDefaultTee('gone', cleaned, false)).toBe('t1');
    invalid(() => cleanDefaultTee('gone', cleaned, true), 'not one of');
    expect(cleanDefaultTee(undefined, null, false)).toBeNull();
    invalid(() => cleanDefaultTee('blue', null, true), 'no tee sets');
  });

  it('null clears the course', () => {
    expect(cleanCourse(null, playRange(1, 18))).toBeNull();
  });

  it('requires 9 or 18 holes and enough of them for the holes played', () => {
    invalid(() => cleanCourse({ ...course(), holes: holes(12) }, playRange(1, 9)), '9 or 18');
    invalid(() => cleanCourse(course(9), playRange(10, 9)), 'plays hole 18');
    expect(cleanCourse(course(9), playRange(1, 9))?.holes).toHaveLength(9);
    expect(cleanCourse(course(18), playRange(10, 9))?.holes).toHaveLength(18);
  });

  it('rejects a repeated or out-of-range stroke index, bad par, and unknown keys', () => {
    const repeated = holes(18);
    repeated[3].strokeIndex = 1;
    invalid(() => cleanCourse({ ...course(), holes: repeated }, playRange(1, 18)), 'used twice');
    const tooBig = holes(9);
    tooBig[0].strokeIndex = 10;
    invalid(() => cleanCourse({ ...course(9), holes: tooBig }, playRange(1, 9)), 'from 1 to 9');
    const badPar = holes(18);
    badPar[0].par = 7;
    invalid(() => cleanCourse({ ...course(), holes: badPar }, playRange(1, 18)), 'par');
    invalid(() => cleanCourse({ ...course(), color: 'green' }, playRange(1, 18)), 'course.color');
    invalid(() => cleanCourse({ ...course(), name: '' }, playRange(1, 18)));
    invalid(() => cleanCourse({ ...course(), rating: 12 }, playRange(1, 18)), 'rating');
    invalid(() => cleanCourse({ ...course(), slope: 200 }, playRange(1, 18)), 'slope');
    invalid(() => cleanCourse('Pebble', playRange(1, 18)));
  });

  it('summarizes a course so a change shows even when only hole data moved', () => {
    const a = cleanCourse(course(), playRange(1, 18));
    const edited = course();
    edited.holes[4].par = 3;
    const b = cleanCourse(edited, playRange(1, 18));
    expect(courseSummary(a)).toMatchObject({ name: 'Pebble Beach', par: 72 });
    expect(courseSummary(b)).toMatchObject({ par: 71 });
    expect(sameValue(courseSummary(a), courseSummary(b))).toBe(false);
    expect(sameValue(courseSummary(a), courseSummary(cleanCourse(course(), playRange(1, 18))))).toBe(true);
    expect(courseSummary(null)).toBeNull();
  });
});

describe('formats and scoring', () => {
  it('knows stroke play and rejects unknown or repeated formats', () => {
    expect(cleanFormats([{ formatId: 'strokePlay' }])).toEqual([{ formatId: 'strokePlay', config: {} }]);
    invalid(() => cleanFormats([{ formatId: 'wolf' }]), 'formatId');
    invalid(() => cleanFormats([{ formatId: 'strokePlay' }, { formatId: 'strokePlay' }]), 'more than once');
    invalid(() => cleanFormats([]));
    invalid(() => cleanFormats('strokePlay'));
  });

  it('fills scoring defaults and checks the maximum score', () => {
    expect(cleanScoring({})).toEqual({
      handicapMode: 'net',
      maxScore: { mode: 'netDoubleBogey', value: null },
      tiebreak: 'hardestHoles',
    });
    expect(cleanScoring({ maxScore: { mode: 'doublePar' } }).maxScore).toEqual({ mode: 'doublePar', value: null });
    expect(cleanScoring({ handicapMode: 'gross', maxScore: { mode: 'fixed', value: 8 }, tiebreak: 'countback' })).toEqual({
      handicapMode: 'gross',
      maxScore: { mode: 'fixed', value: 8 },
      tiebreak: 'countback',
    });
    invalid(() => cleanScoring({ handicapMode: 'stableford' }));
    invalid(() => cleanScoring({ maxScore: { mode: 'fixed' } }), 'fixed');
    invalid(() => cleanScoring({ maxScore: { mode: 'doublePar', value: 8 } }), 'only used');
    invalid(() => cleanScoring({ tiebreak: 'coinflip' }));
    expect(cleanScoring({ tiebreak: 'hardestHoles' }).tiebreak).toBe('hardestHoles');
    invalid(() => cleanScoring({ mulligans: true }), 'scoring.mulligans');
  });

  it("'none' records every real stroke with no maximum, and takes no value", () => {
    expect(cleanScoring({ maxScore: { mode: 'none' } })).toEqual({
      handicapMode: 'net',
      maxScore: { mode: 'none', value: null },
      tiebreak: 'hardestHoles',
    });
    invalid(() => cleanScoring({ maxScore: { mode: 'none', value: 8 } }), 'only used');
  });

  it('settings left out keep their current value instead of snapping back to the defaults', () => {
    const current = { handicapMode: 'net' as const, maxScore: { mode: 'none' as const, value: null }, tiebreak: 'countback' as const };
    // Changing only the handicap mode must not bring the maximum back.
    expect(cleanScoring({ handicapMode: 'gross' }, current)).toEqual({ ...current, handicapMode: 'gross' });
    expect(cleanScoring({}, current)).toEqual(current);
    // Naming a new maximum replaces just that part.
    expect(cleanScoring({ maxScore: { mode: 'fixed', value: 9 } }, current)).toEqual({ ...current, maxScore: { mode: 'fixed', value: 9 } });
    expect(cleanScoring({ tiebreak: null }, current).tiebreak).toBeNull();
  });

  it('a fixed maximum can be up to the app-wide stroke limit (30)', () => {
    expect(cleanScoring({ maxScore: { mode: 'fixed', value: 30 } }).maxScore.value).toBe(30);
    invalid(() => cleanScoring({ maxScore: { mode: 'fixed', value: 31 } }), '30');
  });
});

describe('groups', () => {
  const opts = { maxGroupSize: 4, firstHole: 1, range: playRange(1, 18), skippedHoles: [] as number[], maxGroups: 100 };

  it('accepts groups of different sizes and defaults the starting hole', () => {
    const groups = cleanGroups([{ playerIds: ['a', 'b', 'c', 'd'] }, { playerIds: ['e', 'f', 'g'] }, { playerIds: ['h'] }], opts);
    expect(groups.map((g) => g.playerIds.length)).toEqual([4, 3, 1]);
    expect(groups.every((g) => g.teeHole === 1 && g.teeTime === null && g.matches === null && g.id === null)).toBe(true);
  });

  it('starts a back-nine round on hole 10 by default', () => {
    const [group] = cleanGroups([{ playerIds: ['a'] }], { ...opts, firstHole: 10, range: playRange(10, 9) });
    expect(group.teeHole).toBe(10);
  });

  it('accepts a shotgun starting hole and a tee time', () => {
    const [group] = cleanGroups([{ playerIds: ['a'], teeHole: 5, teeTime: '2026-11-14T13:30:00-06:00' }], opts);
    expect(group.teeHole).toBe(5);
    expect(group.teeTime?.toISOString()).toBe('2026-11-14T19:30:00.000Z');
  });

  it('rejects too many players, repeats, empty groups and bad ids', () => {
    invalid(() => cleanGroups([{ playerIds: ['a', 'b', 'c', 'd', 'e'] }], opts), 'limit is 4');
    invalid(() => cleanGroups([{ playerIds: ['a'] }, { playerIds: ['a'] }], opts), 'more than one group');
    invalid(() => cleanGroups([{ playerIds: ['a', 'a'] }], opts), 'more than one group');
    invalid(() => cleanGroups([{ playerIds: [] }], opts), 'at least one player');
    invalid(() => cleanGroups([{ playerIds: ['a/b'] }], opts), 'not valid');
    invalid(() => cleanGroups([{ id: 'x', playerIds: ['a'] }, { id: 'x', playerIds: ['b'] }], opts), 'twice');
    invalid(() => cleanGroups('nope', opts));
    invalid(() => cleanGroups([{ playerIds: ['a'], color: 'red' } as never], opts), 'group 1.color');
  });

  it('rejects a starting hole that is out of range or out of play', () => {
    invalid(() => cleanGroups([{ playerIds: ['a'], teeHole: 19 }], opts), 'from 1 to 18');
    invalid(() => cleanGroups([{ playerIds: ['a'], teeHole: 5 }], { ...opts, skippedHoles: [5] }), 'out of play');
    invalid(() => cleanGroups([{ playerIds: ['a'], teeHole: 1 }], { ...opts, firstHole: 10, range: playRange(10, 9) }), 'from 10 to 18');
  });

  it('checks the matches: two same-size sides of the group\'s own players, no player in two matches', () => {
    const side = (...playerIds: string[]) => ({ playerIds });
    const four = ['a', 'b', 'c', 'd'];
    const best = cleanGroups([{ playerIds: four, matches: [{ sides: [side('a', 'b'), side('c', 'd')] }] }], opts);
    expect(best[0].matches).toEqual([{ id: null, sides: [side('a', 'b'), side('c', 'd')] }]);
    // Two singles matches inside one foursome, one of them keeping an id it already had.
    const singles = cleanGroups([{ playerIds: four, matches: [{ id: 'm1', sides: [side('a'), side('b')] }, { sides: [side('c'), side('d')] }] }], opts);
    expect(singles[0].matches!.map((m) => m.id)).toEqual(['m1', null]);
    expect(cleanGroups([{ playerIds: four }], opts)[0].matches).toBeNull();
    expect(cleanGroups([{ playerIds: four, matches: [] }], opts)[0].matches).toEqual([]);
    // The old `sides` field is accepted and ignored.
    expect(cleanGroups([{ playerIds: four, sides: null }], opts)[0].matches).toBeNull();
    invalid(() => cleanGroups([{ playerIds: ['a', 'b'], matches: [{ sides: [side('a'), side('x')] }] }], opts), 'not in the group');
    invalid(() => cleanGroups([{ playerIds: ['a', 'b'], matches: [{ sides: [side('a'), side('a')] }] }], opts), 'more than one match');
    invalid(() => cleanGroups([{ playerIds: four, matches: [{ sides: [side('a'), side('b')] }, { sides: [side('a'), side('c')] }] }], opts), 'more than one match');
    invalid(() => cleanGroups([{ playerIds: ['a', 'b'], matches: [{ sides: [side('a'), side()] }] }], opts), 'each side');
    invalid(() => cleanGroups([{ playerIds: ['a', 'b'], matches: [{ sides: [side('a')] }] }], opts), 'two sides');
    invalid(() => cleanGroups([{ playerIds: ['a', 'b', 'c'], matches: [{ sides: [side('a', 'b'), side('c')] }] }], opts), 'same size');
    invalid(() => cleanGroups([{ playerIds: ['a', 'b'], matches: [{ sides: [['a'], ['b']] as never }] }], opts), 'each side must be an object');
    invalid(() => cleanGroups([{ playerIds: four, matches: [{ id: 'x', sides: [side('a'), side('b')] }, { id: 'x', sides: [side('c'), side('d')] }] }], opts), 'appears twice');
  });

  it('limits the number of groups', () => {
    const many = Array.from({ length: 3 }, (_, i) => ({ playerIds: [`p${i}`] }));
    invalid(() => cleanGroups(many, { ...opts, maxGroups: 2 }), 'at most 2 groups');
  });
});

describe('stable comparison', () => {
  it('ignores key order', () => {
    expect(stableStringify({ b: 1, a: [2, { d: 4, c: 3 }] })).toBe(stableStringify({ a: [2, { c: 3, d: 4 }], b: 1 }));
    expect(sameValue({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameValue([1, 2], [2, 1])).toBe(false);
  });
});
