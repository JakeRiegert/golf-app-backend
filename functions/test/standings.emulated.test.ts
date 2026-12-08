import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setGroups } from '../src/groups';
import { setMyHandicap } from '../src/handicap';
import { joinTournament } from '../src/roster';
import { setRoundPlayers } from '../src/roundPlayers';
import { createRound } from '../src/rounds';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Cards (a player's current score per hole) and the round's gross and net leaderboard.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-standings' }, 'standings-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const T0 = Date.now() - 600_000;

// 18 holes, par 4 everywhere, stroke index 1..18. Blue (men's 72.0/113: course handicap equals the index) and Red
// (women's 68.0/118).
const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = {
  name: 'C',
  holes,
  tees: [
    { id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } },
    { id: 'red', name: 'Red', yards, women: { rating: 68, slope: 118 } },
  ],
};

// org organizes; p1 (index 20), p2 (0), p3 (no handicap) and p4 (10) play; one group of p1 + p2, one of p3 + p4.
async function setup(roundInput: Record<string, unknown> = {}) {
  const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-15' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  await setMyHandicap(db, 'p1', { tournamentId: t.id, handicap: 20 }, u());
  await setMyHandicap(db, 'p2', { tournamentId: t.id, handicap: 0 }, u());
  await setMyHandicap(db, 'p4', { tournamentId: t.id, handicap: 10 }, u());
  const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', course: course as never, ...roundInput }, u());
  const set = await setGroups(
    db,
    'org',
    { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1', 'p2'] }, { playerIds: ['p3', 'p4'] }] as never },
    u(),
  );
  return { tid: t.id, rid: round.id, g1: set.groups[0].id, g2: set.groups[1].id };
}

async function submit(tid: string, rid: string, f: { playerId: string; hole: number; strokes: number; groupId: string; enteredBy?: string; clientTime?: number; kind?: string }) {
  const data = { kind: 'played', clientTime: T0, enteredBy: f.playerId, ...f };
  const id = `${data.playerId}_${data.hole}_${data.clientTime}`;
  await db.collection('tournaments').doc(tid).collection('rounds').doc(rid).collection('submissions').doc(id).set(data);
  return processSubmission(db, tid, rid, id, u());
}

const standings = async (tid: string, rid: string) =>
  (await db.collection('tournaments').doc(tid).collection('rounds').doc(rid).collection('standings').doc('strokePlay').get()).data()!;
const card = async (tid: string, rid: string, playerId: string) =>
  (await db.collection('tournaments').doc(tid).collection('rounds').doc(rid).collection('cards').doc(playerId).get()).data();
const rowOf = (s: FirebaseFirestore.DocumentData, id: string) => s.rows.find((r: { playerId: string }) => r.playerId === id);

describe('cards', () => {
  it('an accepted score writes the player card, and the latest phone time wins on a hole', async () => {
    const { tid, rid, g1 } = await setup();
    await submit(tid, rid, { playerId: 'p1', hole: 1, strokes: 5, groupId: g1, clientTime: T0 });
    expect((await card(tid, rid, 'p1'))!.holes['1']).toMatchObject({ strokes: 5, kind: 'played' });
    await submit(tid, rid, { playerId: 'p1', hole: 1, strokes: 4, groupId: g1, clientTime: T0 + 1000 }); // a correction
    expect((await card(tid, rid, 'p1'))!.holes['1'].strokes).toBe(4);
    await submit(tid, rid, { playerId: 'p1', hole: 1, strokes: 6, groupId: g1, clientTime: T0 - 1000 }); // an older one arriving late
    const c = (await card(tid, rid, 'p1'))!;
    expect(c.holes['1'].strokes).toBe(4);
    expect(c.thru).toBe(1);
  });

  it('a rejected score leaves the card alone', async () => {
    const { tid, rid, g1 } = await setup();
    await submit(tid, rid, { playerId: 'p1', hole: 1, strokes: 5, groupId: g1 });
    await submit(tid, rid, { playerId: 'p1', hole: 2, strokes: 25, groupId: g1 }); // over the maximum
    const c = (await card(tid, rid, 'p1'))!;
    expect(Object.keys(c.holes)).toEqual(['1']);
  });

  it('a pickup is recorded as the maximum and keeps its kind', async () => {
    const { tid, rid, g1 } = await setup();
    await submit(tid, rid, { playerId: 'p1', hole: 1, strokes: 9, groupId: g1, kind: 'pickup' });
    expect((await card(tid, rid, 'p1'))!.holes['1']).toMatchObject({ strokes: 8, kind: 'pickup' }); // double par
  });
});

describe('the leaderboard', () => {
  it('ranks gross and net separately, from each player\'s own handicap', async () => {
    const { tid, rid, g1 } = await setup();
    // p1 (index 20 -> playing 19: two strokes on the hardest hole, one on every other): 5, 5, 5
    for (const hole of [1, 2, 3]) await submit(tid, rid, { playerId: 'p1', hole, strokes: 5, groupId: g1 });
    // p2 (scratch): 4, 4, 4
    for (const hole of [1, 2, 3]) await submit(tid, rid, { playerId: 'p2', hole, strokes: 4, groupId: g1 });
    const result = await recomputeStandings(db, tid, rid, u());
    expect(result.written).toBe(true);
    const s = await standings(tid, rid);
    expect(s).toMatchObject({ formatId: 'strokePlay', ready: true, provisional: true, holesInPlay: 18, allowance: 0.95, hasHandicaps: true, roundStatus: 'live' });
    expect(rowOf(s, 'p1')).toMatchObject({ thru: 3, playingHandicap: 19, ratingMissing: false, assumed: true, teeId: 'blue', table: 'men' });
    // p1 gross 15 (+3, 2nd); net 15 - (2+1+1) = 11 -> -1 (1st). p2 gross 12 (level, 1st); net 12 -> level (2nd).
    expect(rowOf(s, 'p1').gross).toMatchObject({ total: 15, toPar: 3, rank: 2 });
    expect(rowOf(s, 'p1').net).toMatchObject({ total: 11, toPar: -1, rank: 1 });
    expect(rowOf(s, 'p2').gross).toMatchObject({ total: 12, toPar: 0, rank: 1 });
    expect(rowOf(s, 'p2').net).toMatchObject({ total: 12, toPar: 0, rank: 2 });
    expect(s.basisMs).toBeGreaterThan(0);
  });

  it('lists everyone in a group, unranked until they score; a player with no handicap has gross but no net', async () => {
    const { tid, rid, g2 } = await setup();
    await submit(tid, rid, { playerId: 'p3', hole: 1, strokes: 4, groupId: g2 }); // p3 has no handicap
    await recomputeStandings(db, tid, rid, u());
    const s = await standings(tid, rid);
    expect(s.rows.map((r: { playerId: string }) => r.playerId).sort()).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(rowOf(s, 'p3').gross).toMatchObject({ rank: 1 });
    expect(rowOf(s, 'p3').net).toBeNull();
    expect(rowOf(s, 'p3').playingHandicap).toBeNull();
    expect(rowOf(s, 'p4')).toMatchObject({ thru: 0, gross: null, net: null });
    expect(s.hasHandicaps).toBe(true);
  });

  it('a tee or table change after play began rebuilds it (setRoundPlayers does)', async () => {
    const { tid, rid, g1 } = await setup();
    await submit(tid, rid, { playerId: 'p1', hole: 1, strokes: 5, groupId: g1 });
    await recomputeStandings(db, tid, rid, u());
    expect(rowOf(await standings(tid, rid), 'p1').playingHandicap).toBe(19);
    // The organizer moves p1 to the red tees, women's table: 20 x 118/113 + (68 - 72) = 16.88 x 0.95 = 16.04 -> 16.
    await setRoundPlayers(db, 'org', { tournamentId: tid, roundId: rid, players: [{ playerId: 'p1', teeId: 'red', table: 'women' }] }, u());
    const row = rowOf(await standings(tid, rid), 'p1');
    expect(row).toMatchObject({ teeId: 'red', table: 'women', assumed: false, playingHandicap: 16 });
  });

  it('a stale rebuild does not overwrite a newer one', async () => {
    const { tid, rid, g1 } = await setup();
    await submit(tid, rid, { playerId: 'p1', hole: 1, strokes: 5, groupId: g1 });
    await recomputeStandings(db, tid, rid, u());
    const ref = db.collection('tournaments').doc(tid).collection('rounds').doc(rid).collection('standings').doc('strokePlay');
    await ref.update({ basisMs: Date.now() + 3_600_000, marker: 'newer' });
    const again = await recomputeStandings(db, tid, rid, u());
    expect(again).toMatchObject({ written: false, skipped: 'upToDate' });
    expect((await ref.get()).data()!.marker).toBe('newer');
  });

  it('rebuilding twice with nothing new writes nothing the second time', async () => {
    const { tid, rid, g1 } = await setup();
    await submit(tid, rid, { playerId: 'p1', hole: 1, strokes: 5, groupId: g1 });
    expect((await recomputeStandings(db, tid, rid, u())).written).toBe(true);
    expect((await recomputeStandings(db, tid, rid, u())).written).toBe(false);
  });

  it('a nine-hole round on the back nine uses the nine-hole handicap and ranks the holes in play', async () => {
    const { tid, rid, g2 } = await setup({ holesPlanned: 9, firstHole: 10 });
    // p4: index 10 -> nine-hole 5 x 113/113 + (36 - 36) = 5 x 0.95 = 4.75 -> 5 strokes over holes 10..18 (one each on the five hardest)
    for (let hole = 10; hole <= 18; hole++) await submit(tid, rid, { playerId: 'p4', hole, strokes: 5, groupId: g2 });
    await recomputeStandings(db, tid, rid, u());
    const s = await standings(tid, rid);
    expect(s.holesInPlay).toBe(9);
    expect(rowOf(s, 'p4')).toMatchObject({ thru: 9, playingHandicap: 5 });
    expect(rowOf(s, 'p4').gross).toMatchObject({ total: 45, toPar: 9, rank: 1 });
    expect(rowOf(s, 'p4').net).toMatchObject({ total: 40, toPar: 4, rank: 1 });
  });

  it('without a course on the round it still lists totals, unranked', async () => {
    const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-15' }, u());
    await joinTournament(db, 'p1', { inviteCode: t.inviteCode }, u());
    const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14' }, u());
    const set = await setGroups(db, 'org', { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1'] }] as never }, u());
    await submit(t.id, round.id, { playerId: 'p1', hole: 1, strokes: 4, groupId: set.groups[0].id });
    await recomputeStandings(db, t.id, round.id, u());
    const s = await standings(t.id, round.id);
    expect(s).toMatchObject({ ready: false, reason: 'noCourse' });
    expect(rowOf(s, 'p1')).toMatchObject({ thru: 1, grossTotal: 4, gross: null, net: null });
  });

  it('does nothing for a round that does not exist', async () => {
    const { tid } = await setup();
    expect(await recomputeStandings(db, tid, 'nope', u())).toMatchObject({ written: false, skipped: 'noRound' });
  });
});
