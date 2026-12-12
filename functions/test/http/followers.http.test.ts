import { describe, expect, it } from 'vitest';

import { newTrip, ok, readDoc, refused, signUp } from './helpers';

// Following a public tournament over HTTP with real sign-in tokens.

describe('followTournament', { timeout: 60_000 }, () => {
  it('a stranger follows a public tournament, reads their own list, and others cannot', async () => {
    const trip = await newTrip({ visibility: 'public' });
    const fan = await signUp('fan');
    const other = await signUp('other');

    expect(await ok(fan, 'followTournament', { tournamentId: trip.tournamentId, follow: true })).toEqual({ following: true, alreadyMember: false });
    const mine = await readDoc(fan, `players/${fan.uid}/following/${trip.tournamentId}`);
    expect(mine.http).toBe(200);
    const theirs = await readDoc(other, `players/${fan.uid}/following/${trip.tournamentId}`);
    expect(theirs.http).toBeGreaterThanOrEqual(400);

    // The follower can read the public tournament, and the count on it went up.
    const tournament = await readDoc(fan, `tournaments/${trip.tournamentId}`);
    expect(tournament.data?.followerCount).toBe(1);

    expect(await ok(fan, 'followTournament', { tournamentId: trip.tournamentId, follow: false })).toEqual({ following: false, alreadyMember: false });
  });

  it('refuses a private tournament, bad input and an anonymous caller', async () => {
    const trip = await newTrip({ visibility: 'private' });
    const fan = await signUp('fan2');
    await refused(fan, 'followTournament', { tournamentId: trip.tournamentId, follow: true }, 'PERMISSION_DENIED');
    await refused(fan, 'followTournament', { tournamentId: trip.tournamentId }, 'INVALID_ARGUMENT');
    await refused(null, 'followTournament', { tournamentId: trip.tournamentId, follow: true }, 'UNAUTHENTICATED');
  });

  it('tells the organizer they already see their own tournament', async () => {
    const trip = await newTrip({ visibility: 'public' });
    expect(await ok(trip.organizer, 'followTournament', { tournamentId: trip.tournamentId, follow: true })).toEqual({ following: false, alreadyMember: true });
  });
});
