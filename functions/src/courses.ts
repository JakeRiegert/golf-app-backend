import { createHash } from 'node:crypto';

import { Firestore, Timestamp, Transaction } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';

import {
  CourseCandidate,
  ImportedCourse,
  normalizeOpenGolfDetail,
  normalizeOpenGolfSearch,
  OPENGOLF_ATTRIBUTION,
  OPENGOLF_PROVIDER,
} from './courseProviders';
import { getDb } from './firestore';
import {
  COURSE_CACHE_DAYS,
  COURSE_LOOKUPS_PER_DAY,
  COURSE_SEARCH_CACHE_HOURS,
  COURSE_SEARCH_LIMIT,
  MAX_COURSE_QUERY_LENGTH,
  MIN_COURSE_QUERY_LENGTH,
} from './limits';
import { cleanCourse, Course, courseFingerprint, playRange } from './roundRules';
import { callable, UsageTracker } from './usage';

// Course lookup (docs/rounds-data-model.md 2.1b): search a free course service from the server, normalize what comes
// back, and keep every answer in our own database so a repeat costs nothing. Only an organizer-facing convenience at
// setup: lookups never happen during a round, and the organizer reviews and can edit everything before saving.
//
//   searchCourses  { query, state? }        -> candidates (name, place, par), cached for a day
//   getCourse      { provider?, courseId }  -> the course in our shape plus gaps, cached for 90 days
//
// Both collections (`courseSearches`, `courses`) and the per-user allowance (`courseLookups`) are written only here;
// the security rules deny all client access to them.

const API_BASE = 'https://api.opengolfapi.org/api/v1';
const REQUEST_TIMEOUT_MS = 8000;
const COURSE_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const SOURCE_PATTERN = /^opengolf:[A-Za-z0-9-]{1,64}$/;

export type Fetcher = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface Clock {
  now(): number;
}

const bad = (message: string): never => {
  throw new HttpsError('invalid-argument', message);
};

export interface SearchCoursesInput {
  query?: unknown;
  state?: unknown;
}

export interface SearchCoursesResult {
  courses: CourseCandidate[];
  total: number;
  attribution: string;
  cached: boolean;
}

export interface GetCourseInput {
  provider?: unknown;
  courseId?: unknown;
}

export interface GetCourseResult {
  // The value for the round's courseSourceRef when the organizer saves this course.
  source: string;
  course: ImportedCourse;
  attribution: string;
  cached: boolean;
}

// Counts one live call against the caller's daily allowance; refuses when it is used up.
async function spendLookup(db: Firestore, uid: string, usage: UsageTracker, clock: Clock): Promise<void> {
  const day = new Date(clock.now()).toISOString().slice(0, 10);
  const ref = db.collection('courseLookups').doc(`${uid}_${day}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    usage.read();
    const used = (snap.data()?.count as number | undefined) ?? 0;
    if (used >= COURSE_LOOKUPS_PER_DAY) {
      throw new HttpsError(
        'resource-exhausted',
        `You have used today's ${COURSE_LOOKUPS_PER_DAY} course lookups. Enter the course by hand, or try again tomorrow.`,
      );
    }
    tx.set(ref, { uid, day, count: used + 1, updatedAt: Timestamp.fromMillis(clock.now()) });
    usage.wrote();
  });
}

async function fetchJson(fetcher: Fetcher, url: string): Promise<unknown> {
  let response;
  try {
    response = await fetcher(url, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { Accept: 'application/json', 'User-Agent': 'golf-live-scoring-app' },
    });
  } catch {
    throw new HttpsError('unavailable', 'The course service is not answering right now. Try again, or enter the course by hand.');
  }
  if (response.status === 404) throw new HttpsError('not-found', 'The course service does not know that course');
  if (!response.ok) {
    throw new HttpsError('unavailable', 'The course service is not answering right now. Try again, or enter the course by hand.');
  }
  try {
    return await response.json();
  } catch {
    throw new HttpsError('unavailable', 'The course service sent something unreadable. Try again, or enter the course by hand.');
  }
}

export async function searchCourses(
  db: Firestore,
  uid: string,
  input: SearchCoursesInput,
  usage: UsageTracker,
  fetcher: Fetcher = fetch as unknown as Fetcher,
  clock: Clock = Date,
): Promise<SearchCoursesResult> {
  const query = typeof input.query === 'string' ? input.query.trim().replace(/\s+/g, ' ') : '';
  if (query.length < MIN_COURSE_QUERY_LENGTH || query.length > MAX_COURSE_QUERY_LENGTH) {
    bad(`query must be ${MIN_COURSE_QUERY_LENGTH} to ${MAX_COURSE_QUERY_LENGTH} characters`);
  }
  let state: string | null = null;
  if (input.state !== undefined && input.state !== null && input.state !== '') {
    if (typeof input.state !== 'string' || !/^[A-Za-z]{2}$/.test(input.state.trim())) bad('state must be a two-letter code, like CA');
    state = (input.state as string).trim().toUpperCase();
  }

  const key = createHash('sha1').update(`${query.toLowerCase()}|${state ?? ''}`).digest('hex').slice(0, 20);
  const ref = db.collection('courseSearches').doc(key);
  const cachedSnap = await ref.get();
  usage.read();
  const cached = cachedSnap.data();
  const fetchedAt = cached?.fetchedAt as Timestamp | undefined;
  if (cached && fetchedAt && clock.now() - fetchedAt.toMillis() < COURSE_SEARCH_CACHE_HOURS * 3_600_000) {
    return { courses: cached.courses as CourseCandidate[], total: cached.total as number, attribution: OPENGOLF_ATTRIBUTION, cached: true };
  }

  await spendLookup(db, uid, usage, clock);
  const params = new URLSearchParams({ q: query, limit: String(COURSE_SEARCH_LIMIT) });
  if (state) params.set('state', state);
  const result = normalizeOpenGolfSearch(await fetchJson(fetcher, `${API_BASE}/courses/search?${params.toString()}`));
  await ref.set({ query, state, ...result, fetchedAt: Timestamp.fromMillis(clock.now()) });
  usage.wrote();
  return { ...result, attribution: OPENGOLF_ATTRIBUTION, cached: false };
}

// The imported course in our own shape, when it is complete enough to be one; null while it still has gaps.
export function canonicalCourse(imported: ImportedCourse): Course | null {
  if (!imported.importable) return null;
  try {
    return cleanCourse(
      {
        name: imported.name,
        holes: imported.holes.map((hole) => ({ par: hole.par, strokeIndex: hole.strokeIndex })),
        tees: imported.tees.map((tee) => ({ id: tee.id, name: tee.name, yards: tee.yards, men: tee.men, women: tee.women })),
      },
      playRange(1, imported.holes.length as 9 | 18),
    );
  } catch {
    return null;
  }
}

export async function getCourse(
  db: Firestore,
  uid: string,
  input: GetCourseInput,
  usage: UsageTracker,
  fetcher: Fetcher = fetch as unknown as Fetcher,
  clock: Clock = Date,
): Promise<GetCourseResult> {
  if (input.provider !== undefined && input.provider !== OPENGOLF_PROVIDER) bad(`provider must be '${OPENGOLF_PROVIDER}'`);
  if (typeof input.courseId !== 'string' || !COURSE_ID_PATTERN.test(input.courseId)) bad('courseId is not valid');
  const courseId = input.courseId as string;
  const source = `${OPENGOLF_PROVIDER}:${courseId}`;
  const ref = db.collection('courses').doc(`${OPENGOLF_PROVIDER}_${courseId}`);

  const snap = await ref.get();
  usage.read();
  const stored = snap.data();
  const fetchedAt = stored?.fetchedAt as Timestamp | undefined;
  if (stored && fetchedAt && clock.now() - fetchedAt.toMillis() < COURSE_CACHE_DAYS * 86_400_000) {
    return { source, course: stored.course as ImportedCourse, attribution: OPENGOLF_ATTRIBUTION, cached: true };
  }

  await spendLookup(db, uid, usage, clock);
  const course = normalizeOpenGolfDetail(await fetchJson(fetcher, `${API_BASE}/courses/${encodeURIComponent(courseId)}`));
  const canonical = canonicalCourse(course);
  await ref.set({
    provider: OPENGOLF_PROVIDER,
    providerId: courseId,
    course,
    // What a round's course must equal for the round to say it is exactly the service's course, unedited.
    fingerprint: canonical ? courseFingerprint(canonical) : null,
    fetchedAt: Timestamp.fromMillis(clock.now()),
  });
  usage.wrote();
  return { source, course, attribution: OPENGOLF_ATTRIBUTION, cached: false };
}

// The round's `courseSource` when an organizer saves a course that came from a lookup: the reference itself when the
// course is exactly what the service gave, `<reference>+edited` when anything was changed, and 'manual' when the
// reference is not one we fetched. A client cannot claim a source we never saw. Reads one document; call it before
// the transaction's first write.
export async function resolveCourseSource(
  tx: Transaction,
  db: Firestore,
  ref: unknown,
  course: Course | null,
  usage: UsageTracker,
): Promise<string | null> {
  if (!course) return null;
  if (ref === undefined || ref === null) return 'manual';
  if (typeof ref !== 'string' || !SOURCE_PATTERN.test(ref)) bad('courseSourceRef is not valid');
  const id = (ref as string).slice(`${OPENGOLF_PROVIDER}:`.length);
  const snap = await tx.get(db.collection('courses').doc(`${OPENGOLF_PROVIDER}_${id}`));
  usage.read();
  if (!snap.exists) return 'manual';
  return snap.data()?.fingerprint === courseFingerprint(course) ? (ref as string) : `${ref}+edited`;
}

export const searchCoursesCallable = callable<SearchCoursesInput, SearchCoursesResult>('searchCourses', async (request, usage, uid) =>
  searchCourses(getDb(), uid, request.data ?? {}, usage),
);

export const getCourseCallable = callable<GetCourseInput, GetCourseResult>('getCourse', async (request, usage, uid) =>
  getCourse(getDb(), uid, request.data ?? {}, usage),
);
