import { readFileSync } from 'node:fs';

import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { Fetcher, getCourse, searchCourses } from '../src/courses';
import { COURSE_LOOKUPS_PER_DAY } from '../src/limits';
import { joinTournament } from '../src/roster';
import { createRound, updateRound } from '../src/rounds';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Course lookup: the outside service is replaced by recorded responses (test/fixtures), never the live one.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-courses' }, 'courses-test'));
});

beforeEach(async () => {
  for (const name of ['courses', 'courseSearches', 'courseLookups', 'tournaments', 'inviteCodes']) {
    await db.recursiveDelete(db.collection(name));
  }
});

const u = () => new UsageTracker();
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const PEBBLE = '40977ee8-33ee-4195-b6a2-99a4ca83c2bc';

async function rejection(promise: Promise<unknown>): Promise<HttpsError> {
  try {
    await promise;
  } catch (err) {
    return err as HttpsError;
  }
  throw new Error('expected the call to be rejected');
}

// A stand-in for the course service that records what was asked of it.
function fakeService(overrides: { status?: number; throws?: boolean; body?: unknown } = {}) {
  const urls: string[] = [];
  const fetcher: Fetcher = async (url) => {
    urls.push(url);
    if (overrides.throws) throw new Error('network down');
    const status = overrides.status ?? 200;
    const body = overrides.body ?? (url.includes('/search') ? fixture('opengolf-search.json') : fixture('opengolf-course-detail.json'));
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { fetcher, urls };
}

describe('searchCourses', () => {
  it('asks the service once, then answers repeats from our own copy', async () => {
    const service = fakeService();
    const first = await searchCourses(db, 'u1', { query: 'Pebble', state: 'ca' }, u(), service.fetcher);
    expect(first.cached).toBe(false);
    expect(first.courses.map((c) => c.name)).toEqual(['Cimarron Golf Club Pebble Par 3 Course', 'Pebble Beach Golf Links']);
    expect(first.attribution).toMatch(/OpenStreetMap/);
    expect(service.urls[0]).toContain('q=Pebble');
    expect(service.urls[0]).toContain('state=CA');

    // Another user, different capitalization and spacing: same search.
    const second = await searchCourses(db, 'u2', { query: '  pebble ', state: 'CA' }, u(), service.fetcher);
    expect(second.cached).toBe(true);
    expect(second.courses).toEqual(first.courses);
    expect(service.urls).toHaveLength(1);
  });

  it('asks again once the saved list is a day old', async () => {
    const service = fakeService();
    let now = Date.parse('2026-12-12T10:00:00Z');
    const clock = { now: () => now };
    await searchCourses(db, 'u1', { query: 'pebble' }, u(), service.fetcher, clock);
    now += 23 * 3_600_000;
    await searchCourses(db, 'u1', { query: 'pebble' }, u(), service.fetcher, clock);
    expect(service.urls).toHaveLength(1);
    now += 2 * 3_600_000;
    await searchCourses(db, 'u1', { query: 'pebble' }, u(), service.fetcher, clock);
    expect(service.urls).toHaveLength(2);
  });

  it('refuses a query that is too short, too long or has a bad state', async () => {
    const service = fakeService();
    expect((await rejection(searchCourses(db, 'u1', { query: 'a' }, u(), service.fetcher))).code).toBe('invalid-argument');
    expect((await rejection(searchCourses(db, 'u1', { query: 'x'.repeat(61) }, u(), service.fetcher))).code).toBe('invalid-argument');
    expect((await rejection(searchCourses(db, 'u1', { query: 'pebble', state: 'California' }, u(), service.fetcher))).code).toBe('invalid-argument');
    expect((await rejection(searchCourses(db, 'u1', { query: 42 }, u(), service.fetcher))).code).toBe('invalid-argument');
    expect(service.urls).toHaveLength(0);
  });

  it('stops a user after a day of live lookups but still serves cached answers', async () => {
    const service = fakeService();
    const clock = { now: () => Date.parse('2026-12-12T10:00:00Z') };
    await db.collection('courseLookups').doc('u1_2026-12-12').set({ uid: 'u1', day: '2026-12-12', count: COURSE_LOOKUPS_PER_DAY });
    const refused = await rejection(searchCourses(db, 'u1', { query: 'augusta' }, u(), service.fetcher, clock));
    expect(refused.code).toBe('resource-exhausted');
    expect(service.urls).toHaveLength(0);

    await searchCourses(db, 'u2', { query: 'pebble' }, u(), service.fetcher, clock);
    const cached = await searchCourses(db, 'u1', { query: 'pebble' }, u(), service.fetcher, clock);
    expect(cached.cached).toBe(true);
  });

  it('turns a service outage into a plain message and does not cache the failure', async () => {
    const down = fakeService({ throws: true });
    expect((await rejection(searchCourses(db, 'u1', { query: 'pebble' }, u(), down.fetcher))).code).toBe('unavailable');
    const broken = fakeService({ status: 503 });
    const err = await rejection(searchCourses(db, 'u1', { query: 'pebble' }, u(), broken.fetcher));
    expect(err.code).toBe('unavailable');
    expect(err.message).toMatch(/enter the course by hand/i);
    expect((await db.collection('courseSearches').get()).size).toBe(0);
  });
});

describe('getCourse', () => {
  it('fetches and normalizes a course, then keeps it', async () => {
    const service = fakeService();
    const first = await getCourse(db, 'u1', { courseId: PEBBLE }, u(), service.fetcher);
    expect(first.cached).toBe(false);
    expect(first.source).toBe(`opengolf:${PEBBLE}`);
    expect(first.course.tees.map((t) => t.name)).toContain('White');
    const second = await getCourse(db, 'u2', { courseId: PEBBLE }, u(), service.fetcher);
    expect(second.cached).toBe(true);
    expect(second.course).toEqual(first.course);
    expect(service.urls).toHaveLength(1);
    const stored = (await db.collection('courses').doc(`opengolf_${PEBBLE}`).get()).data()!;
    expect(stored.fingerprint).toMatch(/^[0-9a-f]{8}$/);
  });

  it('refreshes a copy older than 90 days', async () => {
    const service = fakeService();
    let now = Date.parse('2026-12-12T10:00:00Z');
    const clock = { now: () => now };
    await getCourse(db, 'u1', { courseId: PEBBLE }, u(), service.fetcher, clock);
    now += 89 * 86_400_000;
    await getCourse(db, 'u1', { courseId: PEBBLE }, u(), service.fetcher, clock);
    expect(service.urls).toHaveLength(1);
    now += 2 * 86_400_000;
    await getCourse(db, 'u1', { courseId: PEBBLE }, u(), service.fetcher, clock);
    expect(service.urls).toHaveLength(2);
  });

  it('refuses a bad id or provider, and reports an unknown course', async () => {
    const service = fakeService();
    expect((await rejection(getCourse(db, 'u1', { courseId: '../etc' }, u(), service.fetcher))).code).toBe('invalid-argument');
    expect((await rejection(getCourse(db, 'u1', {}, u(), service.fetcher))).code).toBe('invalid-argument');
    expect((await rejection(getCourse(db, 'u1', { courseId: PEBBLE, provider: 'other' }, u(), service.fetcher))).code).toBe('invalid-argument');
    expect(service.urls).toHaveLength(0);
    const missing = fakeService({ status: 404 });
    expect((await rejection(getCourse(db, 'u1', { courseId: 'nope-1' }, u(), missing.fetcher))).code).toBe('not-found');
  });

  it('keeps a course with gaps and says what is missing', async () => {
    const raw = fixture('opengolf-course-detail.json') as { holes_data: { handicap_index: number }[] };
    raw.holes_data[3].handicap_index = raw.holes_data[2].handicap_index;
    const service = fakeService({ body: raw });
    const result = await getCourse(db, 'u1', { courseId: PEBBLE }, u(), service.fetcher);
    expect(result.course.holes.every((h) => h.strokeIndex === null)).toBe(true);
    expect((await db.collection('courses').doc(`opengolf_${PEBBLE}`).get()).data()!.fingerprint).toBeNull();
  });
});

describe('a round saved with a looked-up course', () => {
  async function setup() {
    const t = await createTournament(db, 'org1', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-15' }, u());
    await joinTournament(db, 'p1', { inviteCode: t.inviteCode }, u());
    return t.id;
  }
  const savedRound = async (tid: string, rid: string) => (await db.collection('tournaments').doc(tid).collection('rounds').doc(rid).get()).data()!;

  // The course as the Course page would send it after a lookup.
  async function lookedUpCourse() {
    const service = fakeService();
    const { course } = await getCourse(db, 'org1', { courseId: PEBBLE }, u(), service.fetcher);
    return {
      name: course.name,
      holes: course.holes.map((h) => ({ par: h.par, strokeIndex: h.strokeIndex })),
      tees: course.tees,
    };
  }

  it('records the source when the course is exactly what the service gave', async () => {
    const tid = await setup();
    const course = await lookedUpCourse();
    const round = await createRound(db, 'org1', { tournamentId: tid, date: '2026-11-14', course, courseSourceRef: `opengolf:${PEBBLE}` }, u());
    expect(round.courseSource).toBe(`opengolf:${PEBBLE}`);
  });

  it('marks it edited when the organizer changed anything', async () => {
    const tid = await setup();
    const course = await lookedUpCourse();
    course.holes[0].par = 5;
    const round = await createRound(db, 'org1', { tournamentId: tid, date: '2026-11-14', course, courseSourceRef: `opengolf:${PEBBLE}` }, u());
    expect(round.courseSource).toBe(`opengolf:${PEBBLE}+edited`);
  });

  it('says manual for a source we never fetched, and for a course typed by hand', async () => {
    const tid = await setup();
    const course = await lookedUpCourse();
    const claimed = await createRound(db, 'org1', { tournamentId: tid, date: '2026-11-14', course, courseSourceRef: 'opengolf:made-up-id' }, u());
    expect(claimed.courseSource).toBe('manual');
    const typed = await createRound(db, 'org1', { tournamentId: tid, date: '2026-11-14', course }, u());
    expect(typed.courseSource).toBe('manual');
  });

  it('refuses a malformed reference', async () => {
    const tid = await setup();
    const course = await lookedUpCourse();
    const err = await rejection(createRound(db, 'org1', { tournamentId: tid, date: '2026-11-14', course, courseSourceRef: 'whatever' }, u()));
    expect(err.code).toBe('invalid-argument');
  });

  it('sets the source when a round gets its course later, and a hand edit afterwards makes it edited', async () => {
    const tid = await setup();
    const empty = await createRound(db, 'org1', { tournamentId: tid, date: '2026-11-14' }, u());
    const course = await lookedUpCourse();
    await updateRound(db, 'org1', { tournamentId: tid, roundId: empty.id, course, courseSourceRef: `opengolf:${PEBBLE}` }, u());
    expect((await savedRound(tid, empty.id)).courseSource).toBe(`opengolf:${PEBBLE}`);

    const tweaked = { ...course, holes: course.holes.map((h, i) => (i === 3 ? { ...h, par: 3 } : h)) };
    await updateRound(db, 'org1', { tournamentId: tid, roundId: empty.id, course: tweaked, courseSourceRef: `opengolf:${PEBBLE}` }, u());
    expect((await savedRound(tid, empty.id)).courseSource).toBe(`opengolf:${PEBBLE}+edited`);

    // A ref alone changes nothing.
    const err = await rejection(updateRound(db, 'org1', { tournamentId: tid, roundId: empty.id, courseSourceRef: `opengolf:${PEBBLE}` }, u()));
    expect(err.code).toBe('invalid-argument');
  });
});
