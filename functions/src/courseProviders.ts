import { MAX_COURSE_NAME_LENGTH, MAX_TEE_SETS, MAX_TEES_LENGTH } from './limits';
import type { RatingPair } from './roundRules';

// Course data providers, behind one normalized shape (docs/rounds-data-model.md 2.1b). Only OpenGolfAPI for now;
// a second provider is another pair of functions that return the same two shapes. Everything here is pure: it takes
// the JSON a provider returned and gives back ours, so it is tested against recorded responses, never the live service.
//
// Missing pieces are reported as gaps and left empty, never filled in silently: a course with no stroke index comes back
// with blank stroke indexes and a message, and the organizer completes it on the Course page before saving.

export const OPENGOLF_PROVIDER = 'opengolf';
// ODbL asks for this credit wherever the data is shown. Returned with every result so the app can display it.
export const OPENGOLF_ATTRIBUTION = '© OpenStreetMap contributors (ODbL 1.0) via OpenGolfAPI';

export interface CourseCandidate {
  provider: typeof OPENGOLF_PROVIDER;
  id: string;
  name: string;
  city: string | null;
  state: string | null;
  par: number | null;
  holes: number | null;
}

// A hole as the provider gave it: null where the provider had nothing usable.
export interface ImportedHole {
  par: number | null;
  strokeIndex: number | null;
}

export interface ImportedTee {
  id: string;
  name: string;
  yards: (number | null)[];
  men: RatingPair | null;
  women: RatingPair | null;
}

export interface ImportedCourse {
  name: string;
  holes: ImportedHole[];
  tees: ImportedTee[];
  // Plain sentences about what the provider did not give us (or gave inconsistently).
  gaps: string[];
  // False when the course cannot be turned into a round's course at all (not 9 or 18 holes).
  importable: boolean;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim().slice(0, max) : null;
const wholeNumber = (value: unknown, min: number, max: number): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;

export function normalizeOpenGolfSearch(json: unknown): { courses: CourseCandidate[]; total: number } {
  const list = isObject(json) && Array.isArray(json.courses) ? json.courses : [];
  const courses: CourseCandidate[] = [];
  for (const raw of list) {
    if (!isObject(raw)) continue;
    const id = text(raw.id, 64);
    const name = text(raw.course_name ?? raw.name, MAX_COURSE_NAME_LENGTH);
    if (!id || !name || !/^[A-Za-z0-9-]{1,64}$/.test(id)) continue;
    courses.push({
      provider: OPENGOLF_PROVIDER,
      id,
      name,
      city: text(raw.city, 60),
      state: text(raw.state, 20),
      par: wholeNumber(raw.par, 20, 100),
      holes: wholeNumber(raw.holes, 1, 36),
    });
  }
  const total = isObject(json) && typeof (json as Json).total === 'number' ? ((json as Json).total as number) : courses.length;
  return { courses, total };
}

function slug(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 32) || 'tee';
}

export function normalizeOpenGolfDetail(json: unknown): ImportedCourse {
  const gaps: string[] = [];
  const detail = isObject(json) ? json : {};
  const name = text(detail.course_name, MAX_COURSE_NAME_LENGTH) ?? text(detail.club_name, MAX_COURSE_NAME_LENGTH) ?? 'Unnamed course';

  const rawHoles = (Array.isArray(detail.holes_data) ? detail.holes_data : []).filter(isObject);
  rawHoles.sort((a, b) => ((a.number as number) ?? 0) - ((b.number as number) ?? 0));
  if (rawHoles.length !== 9 && rawHoles.length !== 18) {
    return {
      name,
      holes: [],
      tees: [],
      importable: false,
      gaps: [
        rawHoles.length === 0
          ? 'The course service has no hole-by-hole data for this course. Enter it by hand.'
          : `The course service lists ${rawHoles.length} holes; a round needs 9 or 18. Enter it by hand.`,
      ],
    };
  }
  const count = rawHoles.length;

  const holes: ImportedHole[] = rawHoles.map((hole) => ({
    par: wholeNumber(hole.par, 3, 6),
    strokeIndex: wholeNumber(hole.handicap_index, 1, count),
  }));
  const missingPars = holes.flatMap((hole, i) => (hole.par === null ? [i + 1] : []));
  if (missingPars.length > 0) gaps.push(`Par is missing on hole${missingPars.length > 1 ? 's' : ''} ${missingPars.join(', ')}.`);

  // The stroke index must use 1..N exactly once. If the service's ranking does not, none of it is trusted.
  const indexes = holes.map((hole) => hole.strokeIndex);
  const distinct = new Set(indexes.filter((value) => value !== null));
  if (indexes.some((value) => value === null) || distinct.size !== count) {
    for (const hole of holes) hole.strokeIndex = null;
    gaps.push('The hole ranking (stroke index) is missing or inconsistent, so it was left blank. Fill it in from the scorecard.');
  } else {
    gaps.push("Only one hole ranking is given, so it is used for men and women alike. Check the women's ranking on the scorecard if it differs.");
  }

  // Tee sets: the service lists one entry per tee colour and gender; ours holds both genders on one tee.
  const detailTees = (Array.isArray(detail.tees) ? detail.tees : []).filter(isObject);
  const byKey = new Map<string, ImportedTee & { color: string }>();
  for (const tee of detailTees) {
    const teeName = text(tee.tee_name, MAX_TEES_LENGTH);
    if (!teeName) continue;
    const color = (text(tee.tee_color, MAX_TEES_LENGTH) ?? teeName).toLowerCase();
    const key = slug(color);
    let entry = byKey.get(key);
    if (!entry) {
      entry = { id: key, name: teeName, yards: [], men: null, women: null, color };
      byKey.set(key, entry);
    }
    const rating = typeof tee.course_rating === 'number' && tee.course_rating >= 50 && tee.course_rating <= 90 ? tee.course_rating : null;
    const slope = wholeNumber(tee.slope, 55, 155);
    const pair = rating !== null && slope !== null ? { rating: Math.round(rating * 10) / 10, slope } : null;
    const gender = typeof tee.gender === 'string' ? tee.gender.toLowerCase() : '';
    if (gender === 'female') entry.women = pair;
    else entry.men = pair;
    if (!pair) gaps.push(`${teeName} tees (${gender === 'female' ? "women's" : "men's"}): rating or slope is missing.`);
  }
  let tees = [...byKey.values()];
  if (tees.length > MAX_TEE_SETS) {
    gaps.push(`The service lists ${tees.length} tee sets; the first ${MAX_TEE_SETS} were kept.`);
    tees = tees.slice(0, MAX_TEE_SETS);
  }
  if (tees.length === 0) gaps.push('The course service has no tee information for this course. Add a tee by hand.');

  const withoutYards: string[] = [];
  const result: ImportedTee[] = tees.map((tee) => {
    const yards = rawHoles.map((hole) => {
      const yardages = isObject(hole.yardages) ? hole.yardages : {};
      return wholeNumber(yardages[tee.color], 1, 1000);
    });
    if (yards.every((value) => value === null)) withoutYards.push(tee.name);
    return { id: tee.id, name: tee.name, yards, men: tee.men, women: tee.women };
  });
  if (withoutYards.length > 0) gaps.push(`No yardages for the ${withoutYards.join(', ')} tees.`);

  return { name, holes, tees: result, gaps, importable: true };
}
