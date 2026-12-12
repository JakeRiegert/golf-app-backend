import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { followTournament } from '../src/followers';
import { MAX_SPECTATORS } from '../src/limits';
import { joinTournament } from '../src/roster';
import { createTournament } from '../src/tournaments';
import { updateTournament } from '../src/tournamentAdmin';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-followers' }, 'followers-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
  await db.recursiveDelete(db.collection('players'));
});

const u = () => new UsageTracker();

async function rejection(promise: Promise<unknown>): Promise<HttpsError> {
  try {
    await promise;
  } catch (err) {
    return err as HttpsError;
  }
  throw new Error('expected the call to be rejected');
}

async function publicTournament() {
  const t = await createTournament(db, 'org1', { name: 'Watch Cup', visibility: 'public' }, u());
  return t;
}
const tournament = async (id: string) => (await db.collection('tournaments').doc(id).get()).data()!;
const following = async (uid: string, tid: string) => (await db.collection('players').doc(uid).collection('following').doc(tid).get()).exists;

describe('followTournament', () => {
  it('saves a public tournament to the follower\'s list and counts them', async () => {
    const t = await publicTournament();
    const usage = u();
    expect(await followTournament(db, 'fan1', { tournamentId: t.id, follow: true }, usage)).toEqual({ following: true, alreadyMember: false });
    expect(usage.tournamentId).toBe(t.id);
    expect(await following('fan1', t.id)).toBe(true);
    expect((await tournament(t.id)).followerCount).toBe(1);
    await followTournament(db, 'fan2', { tournamentId: t.id, follow: true }, u());
    expect((await tournament(t.id)).followerCount).toBe(2);
  });

  it('is idempotent: following twice counts once', async () => {
    const t = await publicTournament();
    await followTournament(db, 'fan1', { tournamentId: t.id, follow: true }, u());
    await followTournament(db, 'fan1', { tournamentId: t.id, follow: true }, u());
    expect((await tournament(t.id)).followerCount).toBe(1);
  });

  it('unfollows, and an unfollow with nothing to remove changes nothing', async () => {
    const t = await publicTournament();
    await followTournament(db, 'fan1', { tournamentId: t.id, follow: true }, u());
    await followTournament(db, 'fan2', { tournamentId: t.id, follow: true }, u());
    expect(await followTournament(db, 'fan1', { tournamentId: t.id, follow: false }, u())).toEqual({ following: false, alreadyMember: false });
    expect(await following('fan1', t.id)).toBe(false);
    expect((await tournament(t.id)).followerCount).toBe(1);
    await followTournament(db, 'fan1', { tournamentId: t.id, follow: false }, u());
    expect((await tournament(t.id)).followerCount).toBe(1);
  });

  it('refuses a private tournament, but still lets a follower leave one that went private', async () => {
    const t = await publicTournament();
    await followTournament(db, 'fan1', { tournamentId: t.id, follow: true }, u());
    await updateTournament(db, 'org1', { tournamentId: t.id, visibility: 'private' }, u());
    expect((await rejection(followTournament(db, 'fan2', { tournamentId: t.id, follow: true }, u()))).code).toBe('permission-denied');
    expect(await followTournament(db, 'fan1', { tournamentId: t.id, follow: false }, u())).toMatchObject({ following: false });
    expect(await following('fan1', t.id)).toBe(false);
  });

  it('tells a member or an admin they already see it and writes nothing', async () => {
    const t = await publicTournament();
    await joinTournament(db, 'p1', { inviteCode: t.inviteCode }, u());
    expect(await followTournament(db, 'p1', { tournamentId: t.id, follow: true }, u())).toEqual({ following: false, alreadyMember: true });
    expect(await followTournament(db, 'org1', { tournamentId: t.id, follow: true }, u())).toEqual({ following: false, alreadyMember: true });
    expect(await following('p1', t.id)).toBe(false);
    expect((await tournament(t.id)).followerCount).toBeUndefined();
  });

  it('stops at the watcher limit', async () => {
    const t = await publicTournament();
    await db.collection('tournaments').doc(t.id).update({ followerCount: MAX_SPECTATORS });
    expect((await rejection(followTournament(db, 'fan1', { tournamentId: t.id, follow: true }, u()))).code).toBe('resource-exhausted');
    expect(await following('fan1', t.id)).toBe(false);
  });

  it('refuses a suspended or missing tournament and bad input', async () => {
    const t = await publicTournament();
    await db.collection('tournaments').doc(t.id).update({ status: 'suspended' });
    expect((await rejection(followTournament(db, 'fan1', { tournamentId: t.id, follow: true }, u()))).code).toBe('failed-precondition');
    expect((await rejection(followTournament(db, 'fan1', { tournamentId: 'nope', follow: true }, u()))).code).toBe('not-found');
    expect((await rejection(followTournament(db, 'fan1', { tournamentId: t.id }, u()))).code).toBe('invalid-argument');
    expect((await rejection(followTournament(db, 'fan1', { tournamentId: '../x', follow: true }, u()))).code).toBe('invalid-argument');
    expect((await rejection(followTournament(db, 'fan1', { follow: 'yes', tournamentId: t.id }, u()))).code).toBe('invalid-argument');
  });
});
