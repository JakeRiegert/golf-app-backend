import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setGroups } from '../src/groups';
import { setMyHandicap } from '../src/handicap';
import { rebuildRecap, refreshRoundRecap } from '../src/recap';
import { joinTournament } from '../src/roster';
import { correctScore, endRound } from '../src/roundEnd';
import { createRound } from '../src/rounds';
import { processSubmission } from '../src/submissions';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// The round recap: built when the round ends, rebuilt on a correction, stored in the three layers.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-recap' }, 'recap-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const T0 = Date.now() - 600_000;

const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, (_, i) => 300 + i);
const course = { name: 'Recap GC', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };

// Nine holes, par 4 each. p1 (index 20) and p2 (0) play together, p3 (no handicap) and p4 (10) in the other group.
const CARDS: Record<string, number[]> = {
  p1: [4, 5, 4, 3, 4, 6, 4, 4, 5], // 39
  p2: [4, 4, 4, 4, 4, 4, 4, 4, 4], // 36
  p3: [5, 5, 4, 4, 4, 4, 5, 4, 4], // 39
  p4: [4, 4, 3, 4, 4, 4, 4, 5, 4], // 36
};

async function setup() {
  const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-15' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  await setMyHandicap(db, 'p1', { tournamentId: t.id, handicap: 20 }, u());
  await setMyHandicap(db, 'p2', { tournamentId: t.id, handicap: 0 }, u());
  await setMyHandicap(db, 'p4', { tournamentId: t.id, handicap: 10 }, u());
  const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 9, course: course as never, scoring: { tiebreak: null } }, u());
  const set = await setGroups(
    db,
    'org',
    { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1', 'p2'] }, { playerIds: ['p3', 'p4'] }] as never },
    u(),
  );
  return { tid: t.id, rid: round.id, g1: set.groups[0].id, g2: set.groups[1].id };
}

const roundRef = (tid: string, rid: string) => db.collection('tournaments').doc(tid).collection('rounds').doc(rid);
const recapDoc = async (tid: string, rid: string, id: string) => (await roundRef(tid, rid).collection('recap').doc(id).get()).data();
const recapIds = async (tid: string, rid: string) => (await roundRef(tid, rid).collection('recap').listDocuments()).map((d) => d.id).sort();

async function submit(tid: string, rid: string, playerId: string, hole: number, strokes: number, groupId: string) {
  const data = { playerId, hole, strokes, groupId, kind: 'played', clientTime: T0 + hole, enteredBy: playerId };
  const id = `${playerId}_${hole}_${data.clientTime}`;
  await roundRef(tid, rid).collection('submissions').doc(id).set(data);
  await processSubmission(db, tid, rid, id, u());
}

async function playAll(tid: string, rid: string, g1: string, g2: string) {
  for (const [p, strokes] of Object.entries(CARDS)) {
    const group = p === 'p1' || p === 'p2' ? g1 : g2;
    for (let i = 0; i < strokes.length; i++) await submit(tid, rid, p, i + 1, strokes[i], group);
  }
}

async function rejection(promise: Promise<unknown>): Promise<HttpsError> {
  try {
    await promise;
  } catch (err) {
    return err as HttpsError;
  }
  throw new Error('expected the call to be rejected');
}

describe('the recap of a round', () => {
  it('is not built while the round is live', async () => {
    const { tid, rid, g1, g2 } = await setup();
    await playAll(tid, rid, g1, g2);
    expect(await recapIds(tid, rid)).toEqual([]);
    expect(await refreshRoundRecap(db, tid, rid, u())).toMatchObject({ written: false, skipped: 'notEnded' });
  });

  it('is built when the round ends: a summary, a document per hole and one per player', async () => {
    const { tid, rid, g1, g2 } = await setup();
    await playAll(tid, rid, g1, g2);
    await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    expect(await recapIds(tid, rid)).toEqual([
      'hole_1', 'hole_2', 'hole_3', 'hole_4', 'hole_5', 'hole_6', 'hole_7', 'hole_8', 'hole_9',
      'player_p1', 'player_p2', 'player_p3', 'player_p4', 'summary',
    ]);

    const summary = (await recapDoc(tid, rid, 'summary'))!;
    expect(summary).toMatchObject({ players: 4, finished: 4, holesInPlay: 9, roundId: rid, courseName: 'Recap GC', amendments: 0 });
    expect(summary.winner.gross).toEqual({ playerIds: ['p2', 'p4'], total: 36, toPar: 0, margin: 3 });
    expect(summary.toughest).toEqual([2, 6]);
    expect(summary.easiest).toEqual([3, 4]);
    expect(summary.holes).toHaveLength(9);
    expect(summary.holes[5]).toMatchObject({ hole: 6, par: 4, yards: 305, strokeIndex: 6, scored: 4, avgStrokes: 4.5, avgToPar: 0.5 });
    expect(summary.holes[5].worst).toEqual({ strokes: 6, playerIds: ['p1'], more: 0 });
    expect(summary.highlights.map((h: { playerId: string; hole: number }) => `${h.playerId}${h.hole}`)).toEqual(['p43', 'p14']);
    expect(summary.counts).toEqual({ eagle: 0, birdie: 2, par: 27, bogey: 6, double: 1 });
  });

  it('gives each hole a document with every score on it, best first', async () => {
    const { tid, rid, g1, g2 } = await setup();
    await playAll(tid, rid, g1, g2);
    await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    const hole6 = (await recapDoc(tid, rid, 'hole_6'))!;
    expect(hole6).toMatchObject({ hole: 6, par: 4, roundId: rid });
    expect(hole6.scores.map((s: { playerId: string; strokes: number }) => `${s.playerId}:${s.strokes}`)).toEqual(['p2:4', 'p3:4', 'p4:4', 'p1:6']);
    // A player without a handicap has no net score.
    expect(hole6.scores.find((s: { playerId: string }) => s.playerId === 'p3').net).toBeNull();
  });

  it('gives each player their own recap and their playing group', async () => {
    const { tid, rid, g1, g2 } = await setup();
    await playAll(tid, rid, g1, g2);
    await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    const p1 = (await recapDoc(tid, rid, 'player_p1'))!;
    expect(p1).toMatchObject({ playerId: 'p1', groupId: g1, thru: 9, pickups: 0, incomplete: false });
    expect(p1.worstHole).toMatchObject({ hole: 6, toPar: 2 });
    expect(p1.bestHole).toMatchObject({ hole: 4, toPar: -1 });
    expect(p1.holes).toHaveLength(9);
    expect(p1.group.map((m: { playerId: string }) => m.playerId)).toEqual(['p2', 'p1']);
    const p3 = (await recapDoc(tid, rid, 'player_p3'))!;
    expect(p3.net).toBeNull();
    expect(p3.group.map((m: { playerId: string }) => m.playerId).sort()).toEqual(['p3', 'p4']);
  });

  it('is rebuilt by an admin correction, and the amendment is counted', async () => {
    const { tid, rid, g1, g2 } = await setup();
    await playAll(tid, rid, g1, g2);
    await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    await correctScore(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p1', hole: 6, strokes: 4, reason: 'Misread the card' }, u());
    const summary = (await recapDoc(tid, rid, 'summary'))!;
    expect(summary.amendments).toBe(1);
    expect(summary.holes[5]).toMatchObject({ avgStrokes: 4, avgToPar: 0 });
    expect(summary.toughest).toEqual([2]);
    const hole6 = (await recapDoc(tid, rid, 'hole_6'))!;
    expect(hole6.scores.map((s: { strokes: number }) => s.strokes)).toEqual([4, 4, 4, 4]);
    expect((await recapDoc(tid, rid, 'player_p1'))!.worstHole).toMatchObject({ hole: 9, toPar: 1 });
  });

  it('does nothing when nothing changed, and rebuilds when forced', async () => {
    const { tid, rid, g1, g2 } = await setup();
    await playAll(tid, rid, g1, g2);
    await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    expect(await refreshRoundRecap(db, tid, rid, u())).toMatchObject({ written: false, skipped: 'upToDate' });
    expect(await refreshRoundRecap(db, tid, rid, u(), { force: true })).toMatchObject({ written: true, documents: 14 });
  });

  it('leaves out a player with no scores, and removes a stale document', async () => {
    const { tid, rid, g1, g2 } = await setup();
    await playAll(tid, rid, g1, g2);
    await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    await roundRef(tid, rid).collection('recap').doc('player_ghost').set({ stale: true });
    await refreshRoundRecap(db, tid, rid, u(), { force: true });
    expect(await recapIds(tid, rid)).not.toContain('player_ghost');
  });
});

describe('rebuildRecap', () => {
  it('lets an admin build the recap of a round that ended earlier', async () => {
    const { tid, rid, g1, g2 } = await setup();
    await playAll(tid, rid, g1, g2);
    await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    await roundRef(tid, rid).collection('recap').doc('summary').delete();
    expect(await rebuildRecap(db, 'org', { tournamentId: tid, roundId: rid }, u())).toEqual({ roundId: rid, documents: 14 });
    expect(await recapDoc(tid, rid, 'summary')).toBeDefined();
  });

  it('is refused for a non-admin, for a live round and for a round with no scores', async () => {
    const { tid, rid, g1, g2 } = await setup();
    expect((await rejection(rebuildRecap(db, 'p1', { tournamentId: tid, roundId: rid }, u()))).code).toBe('permission-denied');
    expect((await rejection(rebuildRecap(db, 'org', { tournamentId: tid, roundId: rid }, u()))).code).toBe('failed-precondition');
    await playAll(tid, rid, g1, g2);
    expect((await rejection(rebuildRecap(db, 'org', { tournamentId: tid, roundId: rid }, u()))).code).toBe('failed-precondition');
    expect((await rejection(rebuildRecap(db, 'org', { tournamentId: tid, roundId: 'nope' }, u()))).code).toBe('not-found');
    expect((await rejection(rebuildRecap(db, 'org', { tournamentId: tid }, u()))).code).toBe('invalid-argument');
  });
});
