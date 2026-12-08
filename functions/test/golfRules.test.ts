import { describe, expect, it } from 'vitest';

import {
  allocateStrokes,
  buildHoleTable,
  courseHandicapRaw,
  NET_ALLOWANCE,
  playingHandicap,
  resolveTee,
  roundHalfUp,
  strokeIndexForTable,
} from '../src/golfRules';
import { Course } from '../src/roundRules';

// Worked examples for the shared golf rules (docs/rounds-data-model.md, section 4b).

const si18 = Array.from({ length: 18 }, (_, i) => i + 1);

describe('rounding', () => {
  it('rounds half up, the World Handicap System way', () => {
    expect(roundHalfUp(5.5)).toBe(6);
    expect(roundHalfUp(5.49)).toBe(5);
    expect(roundHalfUp(-5.5)).toBe(-5);
    expect(roundHalfUp(-5.51)).toBe(-6);
    expect(roundHalfUp(0.4)).toBe(0);
  });
});

describe('course and playing handicap', () => {
  it('index x slope/113 + (rating - par), then 95%, rounded once', () => {
    // 10.4 x 130/113 = 11.9646, + (71.2 - 72) = 11.1646; x 0.95 = 10.607 -> 11
    expect(courseHandicapRaw(10.4, { rating: 71.2, slope: 130 }, 72, 18)).toBeCloseTo(11.1646, 3);
    expect(playingHandicap(10.4, { rating: 71.2, slope: 130 }, 72, 18)).toBe(11);
  });

  it('a slope of 113 and a rating equal to par leaves the index alone', () => {
    expect(courseHandicapRaw(14, { rating: 72, slope: 113 }, 72, 18)).toBe(14);
    expect(playingHandicap(14, { rating: 72, slope: 113 }, 72, 18)).toBe(13); // 14 x 0.95 = 13.3
  });

  it('an easier course than par lowers it, a plus handicap stays negative', () => {
    expect(courseHandicapRaw(0, { rating: 70, slope: 120 }, 72, 18)).toBe(-2);
    expect(playingHandicap(-2.4, { rating: 72, slope: 113 }, 72, 18)).toBe(-2); // -2.28 -> -2
  });

  it('a nine-hole round uses half the index and half the rating', () => {
    // 18/2 = 9, x 113/113 = 9, + (35 - 36) = 8; x 0.95 = 7.6 -> 8
    expect(courseHandicapRaw(18, { rating: 70, slope: 113 }, 36, 9)).toBe(8);
    expect(playingHandicap(18, { rating: 70, slope: 113 }, 36, 9)).toBe(8);
  });

  it('with no rating and slope for the tee, the index itself (halved for nine) is used', () => {
    expect(courseHandicapRaw(12, null, 72, 18)).toBe(12);
    expect(courseHandicapRaw(12, null, 36, 9)).toBe(6);
  });

  it('the allowance is 95% unless told otherwise', () => {
    expect(NET_ALLOWANCE).toBe(0.95);
    expect(playingHandicap(20, null, 72, 18)).toBe(19);
    expect(playingHandicap(20, null, 72, 18, 1)).toBe(20);
  });
});

describe('handicap strokes on each hole', () => {
  it('gives one stroke on the hardest holes up to the handicap', () => {
    const received = allocateStrokes(5, si18);
    expect(received.filter((r) => r === 1)).toHaveLength(5);
    expect(received.slice(0, 5)).toEqual([1, 1, 1, 1, 1]);
    expect(received.slice(5).every((r) => r === 0)).toBe(true);
  });

  it('wraps past 18: a 20 gets two strokes on the two hardest holes and one on the rest', () => {
    const received = allocateStrokes(20, si18);
    expect(received[0]).toBe(2);
    expect(received[1]).toBe(2);
    expect(received.slice(2).every((r) => r === 1)).toBe(true);
    expect(received.reduce((a, b) => a + b, 0)).toBe(20);
  });

  it('a plus handicap gives strokes back on the easiest holes', () => {
    const received = allocateStrokes(-2, si18);
    expect(received[16]).toBe(-1);
    expect(received[17]).toBe(-1);
    expect(received.reduce((a, b) => a + b, 0)).toBe(-2);
  });

  it('follows the stroke index, not the hole number', () => {
    const shuffled = [7, 1, 13, 4, 10, 16, 2, 18, 5, 11, 8, 14, 3, 17, 6, 12, 9, 15];
    const received = allocateStrokes(3, shuffled);
    expect(received[1]).toBe(1); // SI 1
    expect(received[6]).toBe(1); // SI 2
    expect(received[12]).toBe(1); // SI 3
    expect(received.reduce((a, b) => a + b, 0)).toBe(3);
  });

  it('ranks the holes among those in play, so a nine-hole round still hands out every stroke', () => {
    // The back nine of a course: stroke indexes 2, 4, 6 ... 18 are all there is.
    const back = [2, 4, 6, 8, 10, 12, 14, 16, 18];
    expect(allocateStrokes(3, back)).toEqual([1, 1, 1, 0, 0, 0, 0, 0, 0]);
    expect(allocateStrokes(10, back)).toEqual([2, 1, 1, 1, 1, 1, 1, 1, 1]);
  });

  it('no strokes for a zero handicap or no holes', () => {
    expect(allocateStrokes(0, si18).every((r) => r === 0)).toBe(true);
    expect(allocateStrokes(5, [])).toEqual([]);
  });
});

const course: Course = {
  name: 'C',
  holes: si18.map((n) => ({ par: n === 3 ? 5 : 4, parWomen: n === 3 ? 4 : null, strokeIndex: n, strokeIndexWomen: n <= 2 ? 19 - n : n })),
  tees: [
    { id: 't1', name: 'Blue', yards: [], men: { rating: 71, slope: 130 }, women: null },
    { id: 't2', name: 'Red', yards: [], men: null, women: { rating: 68, slope: 118 } },
  ],
};

describe('which tee and table a player plays', () => {
  it('uses their own pick when both are set', () => {
    const r = resolveTee(course, { teeId: 't2', table: 'women' }, 't1');
    expect(r.tee?.id).toBe('t2');
    expect(r.table).toBe('women');
    expect(r.pair).toEqual({ rating: 68, slope: 118 });
    expect(r.assumed).toBe(false);
  });

  it('falls back to the round default tee and the table that tee has, and says it assumed', () => {
    const r = resolveTee(course, null, 't2');
    expect(r.tee?.id).toBe('t2');
    expect(r.table).toBe('women');
    expect(r.assumed).toBe(true);
    const blue = resolveTee(course, { teeId: null, table: null }, 't1');
    expect(blue.table).toBe('men');
    expect(blue.assumed).toBe(true);
  });

  it('with neither a pick nor a default, the first tee; with no tees, nothing', () => {
    expect(resolveTee(course, null, null).tee?.id).toBe('t1');
    const bare: Course = { ...course, tees: [] };
    const r = resolveTee(bare, null, null);
    expect(r.tee).toBeNull();
    expect(r.pair).toBeNull();
  });

  it("a player on the women's table gets the women's par and hole ranking where the course gives them", () => {
    expect(strokeIndexForTable(course, 1, 'women')).toBe(18);
    expect(strokeIndexForTable(course, 1, 'men')).toBe(1);
    expect(strokeIndexForTable(course, 5, 'women')).toBe(5);
  });
});

describe('a player\'s hole table', () => {
  const scores = new Map([
    [1, { strokes: 5, kind: 'played' as const }],
    [3, { strokes: 7, kind: 'pickup' as const }],
  ]);

  it('lists only scored holes, in play order, with par, strokes received and the net score', () => {
    const rows = buildHoleTable(course, 'men', 18, si18, scores);
    expect(rows.map((r) => r.hole)).toEqual([1, 3]);
    expect(rows[0]).toEqual({ hole: 1, par: 4, strokes: 5, kind: 'played', received: 1, net: 4 });
    expect(rows[1]).toEqual({ hole: 3, par: 5, strokes: 7, kind: 'pickup', received: 1, net: 6 });
  });

  it("uses the women's par on a hole where it differs", () => {
    const rows = buildHoleTable(course, 'women', 0, si18, scores);
    expect(rows[1].par).toBe(4);
  });

  it('without a handicap there are no strokes received', () => {
    const rows = buildHoleTable(course, 'men', null, si18, scores);
    expect(rows.every((r) => r.received === 0 && r.net === r.strokes)).toBe(true);
  });

  it('skipped holes are simply not in play', () => {
    const rows = buildHoleTable(course, 'men', 0, si18.filter((h) => h !== 3), scores);
    expect(rows.map((r) => r.hole)).toEqual([1]);
  });
});
