import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { normalizeOpenGolfDetail, normalizeOpenGolfSearch } from '../src/courseProviders';
import { cleanCourse, playRange } from '../src/roundRules';

// Recorded responses from the OpenGolfAPI (ODbL; © OpenStreetMap contributors via OpenGolfAPI), trimmed to the fields we read.
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

describe('OpenGolfAPI search', () => {
  it('keeps the candidates with the fields we show', () => {
    const result = normalizeOpenGolfSearch(fixture('opengolf-search.json'));
    expect(result.total).toBe(2);
    expect(result.courses[1]).toEqual({
      provider: 'opengolf',
      id: '40977ee8-33ee-4195-b6a2-99a4ca83c2bc',
      name: 'Pebble Beach Golf Links',
      city: 'Pebble Beach',
      state: 'CA',
      par: 72,
      holes: 18,
    });
  });

  it('skips entries without an id or a name, and survives nonsense', () => {
    const result = normalizeOpenGolfSearch({ courses: [{ id: 'a b' }, { course_name: 'x' }, 7, null, { id: 'ok-1', course_name: 'Fine' }] });
    expect(result.courses.map((c) => c.id)).toEqual(['ok-1']);
    expect(normalizeOpenGolfSearch('boom')).toEqual({ courses: [], total: 0 });
  });
});

describe('OpenGolfAPI course detail', () => {
  const course = normalizeOpenGolfDetail(fixture('opengolf-course-detail.json'));

  it('turns a full record into a complete course', () => {
    expect(course.importable).toBe(true);
    expect(course.name).toBe('Pebble Beach Golf Links');
    expect(course.holes).toHaveLength(18);
    expect(course.holes[0]).toEqual({ par: 4, strokeIndex: 6 });
    expect(course.holes.reduce((sum, hole) => sum + (hole.par ?? 0), 0)).toBe(72);
  });

  it('puts men and women on one tee, with its own yardages', () => {
    const names = course.tees.map((tee) => tee.name);
    expect(names).toEqual(['Blue', 'Gold', 'White', 'Green', 'Red']);
    const white = course.tees.find((tee) => tee.id === 'white')!;
    expect(white.men).toEqual({ rating: 71.7, slope: 135 });
    expect(white.women).toEqual({ rating: 76.2, slope: 139 });
    expect(white.yards[0]).toBe(337);
    const blue = course.tees.find((tee) => tee.id === 'blue')!;
    expect(blue.women).toBeNull();
    expect(blue.yards[0]).toBe(378);
  });

  it('only says what is really missing: here, the single hole ranking', () => {
    expect(course.gaps).toHaveLength(1);
    expect(course.gaps[0]).toMatch(/one hole ranking/);
  });

  it('produces something our own course rules accept', () => {
    const canonical = cleanCourse(
      {
        name: course.name,
        holes: course.holes.map((hole) => ({ par: hole.par, strokeIndex: hole.strokeIndex })),
        tees: course.tees,
      },
      playRange(1, 18),
    );
    expect(canonical?.tees).toHaveLength(5);
  });

  it('leaves a gap, not a guess, when the hole ranking repeats a number', () => {
    const raw = fixture('opengolf-course-detail.json') as { holes_data: { handicap_index: number }[] };
    raw.holes_data[1].handicap_index = raw.holes_data[0].handicap_index;
    const result = normalizeOpenGolfDetail(raw);
    expect(result.holes.every((hole) => hole.strokeIndex === null)).toBe(true);
    expect(result.gaps.join(' ')).toMatch(/stroke index/);
    expect(result.importable).toBe(true);
  });

  it('flags a missing par, a missing rating and missing yardages', () => {
    const raw = fixture('opengolf-course-detail.json') as {
      holes_data: { par: number | null; yardages: Record<string, number> }[];
      tees: { tee_color: string; slope: number | null }[];
    };
    raw.holes_data[4].par = null;
    raw.tees[0].slope = null;
    for (const hole of raw.holes_data) delete hole.yardages.red;
    const result = normalizeOpenGolfDetail(raw);
    expect(result.holes[4].par).toBeNull();
    const text = result.gaps.join(' | ');
    expect(text).toMatch(/Par is missing on hole 5/);
    expect(text).toMatch(/rating or slope is missing/);
    expect(text).toMatch(/No yardages for the Red tees/);
  });

  it('cannot import a record without 9 or 18 holes', () => {
    expect(normalizeOpenGolfDetail({ course_name: 'Nine Mile', holes_data: [] }).importable).toBe(false);
    const sixteen = { course_name: 'x', holes_data: Array.from({ length: 16 }, (_, i) => ({ number: i + 1, par: 4, handicap_index: i + 1 })) };
    const result = normalizeOpenGolfDetail(sixteen);
    expect(result.importable).toBe(false);
    expect(result.gaps[0]).toMatch(/16 holes/);
  });

  it('copes with a course that has no tees at all', () => {
    const raw = fixture('opengolf-course-detail.json') as { tees: unknown[] };
    raw.tees = [];
    const result = normalizeOpenGolfDetail(raw);
    expect(result.tees).toEqual([]);
    expect(result.gaps.join(' ')).toMatch(/no tee information/);
  });
});
