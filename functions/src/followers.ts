import { FieldValue, Firestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';

import { isAdminOf, requireTournamentId } from './authz';
import { getDb } from './firestore';
import { MAX_SPECTATORS, TOURNAMENT_STATUS, VISIBILITY } from './limits';
import { callable, UsageTracker } from './usage';

// Following a public tournament (docs/user-and-admin-guide.md, spectators). A spectator who has the link can watch a
// public tournament without joining its roster; following saves it to their own list so it is one tap away next time,
// and gives the cap on watchers (MAX_SPECTATORS) something to count.
//
//   players/{uid}/following/{tournamentId}   { tournamentId, followedAt }   the person's own list, readable by them only
//   tournaments/{id}.followerCount            how many are following, kept in step in the same transaction
//
// Following is for people who are not on the roster: a member or admin is told they already see it and nothing is
// written. Unfollowing always works, even after the tournament went private or was suspended.

export interface FollowInput {
  tournamentId?: unknown;
  follow?: unknown;
}

export interface FollowResult {
  following: boolean;
  // True when the caller is on the roster or an admin, so there was nothing to follow.
  alreadyMember: boolean;
}

export async function followTournament(db: Firestore, uid: string, input: FollowInput, usage: UsageTracker): Promise<FollowResult> {
  const tournamentId = requireTournamentId(input.tournamentId);
  if (typeof input.follow !== 'boolean') throw new HttpsError('invalid-argument', 'follow must be true or false');
  const follow = input.follow;

  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const followingRef = db.collection('players').doc(uid).collection('following').doc(tournamentId);
  const rosterRef = tournamentRef.collection('players').doc(uid);

  return db.runTransaction(async (tx) => {
    const [tournamentSnap, followingSnap, rosterSnap] = await Promise.all([tx.get(tournamentRef), tx.get(followingRef), tx.get(rosterRef)]);
    usage.read(3);
    const tournament = tournamentSnap.data();

    if (!follow) {
      if (followingSnap.exists) {
        tx.delete(followingRef);
        usage.wrote();
        if (tournament) {
          tx.update(tournamentRef, { followerCount: Math.max(0, ((tournament.followerCount as number | undefined) ?? 0) - 1) });
          usage.wrote();
        }
      }
      return { following: false, alreadyMember: false };
    }

    if (!tournament) throw new HttpsError('not-found', 'Tournament not found');
    if (isAdminOf(tournament, uid) || (rosterSnap.exists && rosterSnap.data()?.withdrawn !== true)) {
      return { following: false, alreadyMember: true };
    }
    if (tournament.status !== TOURNAMENT_STATUS.ACTIVE) throw new HttpsError('failed-precondition', 'This tournament is suspended');
    if (tournament.visibility !== VISIBILITY.PUBLIC) {
      throw new HttpsError('permission-denied', 'This tournament is private. Ask the organizer to make it public or send you an invite code.');
    }
    if (followingSnap.exists) return { following: true, alreadyMember: false };

    const count = (tournament.followerCount as number | undefined) ?? 0;
    if (count >= MAX_SPECTATORS) {
      throw new HttpsError('resource-exhausted', `This tournament already has ${MAX_SPECTATORS} followers, which is its limit.`);
    }
    tx.create(followingRef, { tournamentId, followedAt: FieldValue.serverTimestamp() });
    tx.update(tournamentRef, { followerCount: count + 1 });
    usage.wrote(2);
    return { following: true, alreadyMember: false };
  });
}

export const followTournamentCallable = callable<FollowInput, FollowResult>('followTournament', async (request, usage, uid) =>
  followTournament(getDb(), uid, request.data ?? {}, usage),
);
