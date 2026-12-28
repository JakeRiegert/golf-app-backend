import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setGroups } from '../src/groups';
import { setMyHandicap } from '../src/handicap';
import { joinTournament } from '../src/roster';
import { createRound } from '../src/rounds';
import { startRound } from '../src/roundStart';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Starting a round builds the leaderboard document at once, so each player's playing handicap is there before the first score.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-start-standings' }, 'start-standings-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };

describe('starting a round', () => {
  it('writes the standings with each playing handicap before any score exists', async () => {
    const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-15' }, u());
    for (const p of ['p1', 'p2', 'p3']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
    await setMyHandicap(db, 'p1', { tournamentId: t.id, handicap: 0 }, u());
    await setMyHandicap(db, 'p2', { tournamentId: t.id, handicap: 18 }, u());
    const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 9, course: course as never }, u());
    await setGroups(db, 'org', { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1', 'p2', 'p3'] }] as never }, u());

    const roundRef = db.collection('tournaments').doc(t.id).collection('rounds').doc(round.id);
    expect((await roundRef.collection('standings').doc('strokePlay').get()).exists).toBe(false);

    await startRound(db, 'org', { tournamentId: t.id, roundId: round.id }, u());

    const standings = (await roundRef.collection('standings').doc('strokePlay').get()).data()!;
    const rows = standings.rows as { playerId: string; playingHandicap: number | null; thru: number }[];
    const byId = Object.fromEntries(rows.map((r) => [r.playerId, r]));
    expect(byId.p1).toMatchObject({ playingHandicap: 0, thru: 0 });
    expect(byId.p2).toMatchObject({ playingHandicap: 9, thru: 0 }); // 18 over nine holes, at 95%
    expect(byId.p3.playingHandicap).toBeNull(); // no handicap set
  });
});
