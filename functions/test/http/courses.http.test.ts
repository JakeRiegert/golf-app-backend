import { describe, expect, it } from 'vitest';

import { newTrip, ok, refused, signUp } from './helpers';

// Course lookup over HTTP with real sign-in tokens. These tests never reach the outside course service: they check
// the refusals (which happen before any lookup) and that a round accepts a course source reference.

describe('course lookup', { timeout: 60_000 }, () => {
  it('searchCourses refuses short queries and bad states for a signed-in user', async () => {
    const user = await signUp('searcher');
    await refused(user, 'searchCourses', { query: 'a' }, 'INVALID_ARGUMENT');
    await refused(user, 'searchCourses', { query: 'pebble', state: 'Cali' }, 'INVALID_ARGUMENT');
    await refused(user, 'searchCourses', {}, 'INVALID_ARGUMENT');
    await refused(null, 'searchCourses', { query: 'pebble' }, 'UNAUTHENTICATED');
  });

  it('getCourse refuses a missing or malformed course id and an unknown provider', async () => {
    const user = await signUp('fetcher');
    await refused(user, 'getCourse', {}, 'INVALID_ARGUMENT');
    await refused(user, 'getCourse', { courseId: '../../x' }, 'INVALID_ARGUMENT');
    await refused(user, 'getCourse', { courseId: 'abc-1', provider: 'golfnow' }, 'INVALID_ARGUMENT');
    await refused(null, 'getCourse', { courseId: 'abc-1' }, 'UNAUTHENTICATED');
  });

  it('a round takes a course source reference, and refuses a malformed one', async () => {
    const trip = await newTrip({ startDate: '2026-11-13', endDate: '2026-11-15' });
    const course = {
      name: 'Hand Entered',
      holes: Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 })),
    };
    const claimed = await ok(trip.organizer, 'createRound', {
      tournamentId: trip.tournamentId,
      date: '2026-11-14',
      course,
      courseSourceRef: 'opengolf:never-fetched',
    });
    expect(claimed.courseSource).toBe('manual');
    await refused(
      trip.organizer,
      'createRound',
      { tournamentId: trip.tournamentId, date: '2026-11-14', course, courseSourceRef: 'bogus' },
      'INVALID_ARGUMENT',
    );
  });
});
