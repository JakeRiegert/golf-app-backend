import { describe, expect, it } from 'vitest';

import { strokesReceivedOn } from '../src/holeStrokes';

const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards: holes.map(() => 350), men: { rating: 72, slope: 113 } }] } as never;
const round = { course, holesPlanned: 18, firstHole: 1, status: 'live', skippedHoles: [], defaultTeeId: 'blue', playingHandicaps: { a: 20, b: 5 } };

describe('strokesReceivedOn', () => {
  it('hands out the strokes by stroke index', () => {
    // index 20 on a par 72 / slope 113 course: 19 after the 95% allowance, so strokes on the 1 hardest hole twice... holes 1 gets 2
    expect(strokesReceivedOn(round, 'a', 0, null, 1)).toBe(2);
    expect(strokesReceivedOn(round, 'a', 0, null, 2)).toBe(1);
    expect(strokesReceivedOn(round, 'b', 0, null, 1)).toBe(1);
    expect(strokesReceivedOn(round, 'b', 0, null, 18)).toBe(0);
  });
  it('uses the roster handicap before the round starts, and none with no handicap or no course', () => {
    const scheduled = { ...round, status: 'scheduled', playingHandicaps: null };
    expect(strokesReceivedOn(scheduled, 'a', 5, null, 1)).toBe(1);
    expect(strokesReceivedOn(scheduled, 'a', null, null, 1)).toBeNull();
    expect(strokesReceivedOn({ ...round, course: null }, 'a', 5, null, 1)).toBeNull();
    expect(strokesReceivedOn(round, 'zz', 5, null, 1)).toBeNull();
  });
  it('is null for a hole that is not played', () => {
    expect(strokesReceivedOn({ ...round, skippedHoles: [3] }, 'a', 0, null, 3)).toBeNull();
  });
});
