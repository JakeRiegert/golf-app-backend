import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setGroups } from '../src/groups';
import { joinTournament } from '../src/roster';
import { cancelRound, correctScore, endRound, markIncomplete } from '../src/roundEnd';
import { createRound } from '../src/rounds';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { createTournament } from '../src/tournaments';
import { recomputeTournamentStandings } from '../src/tournamentStandings';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// The tournament leaderboard: two rounds added up, kept in step with round changes, corrections and cancellations.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-overall' }, 'overall-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const T0 = Date.now() - 600_000;

const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };

// org organizes; p1 and p2 play two nine-hole rounds (one group each time). No handicaps, so gross only.
async function setup() {
  const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-15' }, u());
  for (const p of ['p1', 'p2']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  const rounds: { rid: string; gid: string }[] = [];
  for (const date of ['2026-11-13', '2026-11-14']) {
    const round = await createRound(db, 'org', { tournamentId: t.id, date, holesPlanned: 9, course: course as never }, u());
    const set = await setGroups(db, 'org', { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1', 'p2'] }] as never }, u());
    rounds.push({ rid: round.id, gid: set.groups[0].id });
  }
  return { tid: t.id, r1: rounds[0], r2: rounds[1] };
}

const roundRef = (tid: string, rid: string) => db.collection('tournaments').doc(tid).collection('rounds').doc(rid);
const overall = async (tid: string) => (await db.collection('tournaments').doc(tid).collection('standings').doc('strokePlay').get()).data();
const rowOf = (s: FirebaseFirestore.DocumentData | undefined, id: string) => s?.rows.find((r: { playerId: string }) => r.playerId === id);

// Enter holes 1..n for a player, then rebuild the leaderboards the way the inbox trigger does.
async function enter(tid: string, rid: string, gid: string, playerId: string, strokes: number, n = 9) {
  for (let hole = 1; hole <= n; hole++) {
    const data = { playerId, hole, strokes, kind: 'played', groupId: gid, enteredBy: playerId, clientTime: T0 + hole };
    const id = `${playerId}_${hole}_${data.clientTime}`;
    await roundRef(tid, rid).collection('submissions').doc(id).set(data);
    await processSubmission(db, tid, rid, id, u());
  }
  await recomputeStandings(db, tid, rid, u());
}

describe('tournament leaderboard', () => {
  it('adds the rounds up and ranks the players, live', async () => {
    const { tid, r1, r2 } = await setup();
    await enter(tid, r1.rid, r1.gid, 'p1', 4); // even par
    await enter(tid, r1.rid, r1.gid, 'p2', 5); // +9
    let board = (await overall(tid))!;
    expect(board).toMatchObject({ ready: true, roundsCounted: 1, provisional: true, ended: false });
    expect(rowOf(board, 'p1').gross).toMatchObject({ toPar: 0, total: 36, rank: 1, tied: false });

    await enter(tid, r2.rid, r2.gid, 'p1', 5); // +9 in round two
    await enter(tid, r2.rid, r2.gid, 'p2', 4); // even
    board = (await overall(tid))!;
    expect(board.roundsCounted).toBe(2);
    expect(board.rounds.map((r: { id: string }) => r.id)).toEqual([r1.rid, r2.rid]);
    // Both are +9 over the two rounds: tied for first.
    expect(rowOf(board, 'p1')).toMatchObject({ thru: 18, roundsPlayed: 2, gross: { toPar: 9, total: 81, rank: 1, tied: true } });
    expect(rowOf(board, 'p2').gross).toMatchObject({ toPar: 9, rank: 1, tied: true });
    expect(Object.keys(rowOf(board, 'p1').rounds)).toEqual([r1.rid, r2.rid]);
    expect(rowOf(board, 'p1').net).toBeNull(); // no handicaps
  });

  it('turns final only when every counted round has ended, and counts amendments', async () => {
    const { tid, r1, r2 } = await setup();
    for (const r of [r1, r2]) {
      await enter(tid, r.rid, r.gid, 'p1', 4);
      await enter(tid, r.rid, r.gid, 'p2', 5);
    }
    await endRound(db, 'org', { tournamentId: tid, roundId: r1.rid }, u());
    let board = (await overall(tid))!;
    expect(board).toMatchObject({ provisional: true, ended: false, roundsEnded: 1 });

    await endRound(db, 'org', { tournamentId: tid, roundId: r2.rid }, u());
    board = (await overall(tid))!;
    expect(board).toMatchObject({ provisional: false, ended: true, roundsEnded: 2, amendments: 0 });

    // An admin corrects p2's hole 3 in round two from 5 to 4: the total drops from 90 to 89 and the amendment is counted.
    await correctScore(db, 'org', { tournamentId: tid, roundId: r2.rid, playerId: 'p2', hole: 3, strokes: 4, reason: 'Misread' }, u());
    board = (await overall(tid))!;
    expect(rowOf(board, 'p2').gross).toMatchObject({ total: 89, toPar: 17 });
    expect(board.amendments).toBe(1);
    expect(board.ended).toBe(true);
  });

  it('stops counting a round that is cancelled', async () => {
    const { tid, r1, r2 } = await setup();
    await enter(tid, r1.rid, r1.gid, 'p1', 4);
    await enter(tid, r1.rid, r1.gid, 'p2', 5);
    await enter(tid, r2.rid, r2.gid, 'p1', 6);
    expect((await overall(tid))!.roundsCounted).toBe(2);
    await cancelRound(db, 'org', { tournamentId: tid, roundId: r2.rid, reason: 'Rain' }, u());
    const board = (await overall(tid))!;
    expect(board.roundsCounted).toBe(1);
    expect(board.rounds.map((r: { id: string }) => r.id)).toEqual([r1.rid]);
    expect(rowOf(board, 'p1')).toMatchObject({ thru: 9, roundsPlayed: 1, gross: { toPar: 0, rank: 1 } });
  });

  it('lists a player marked incomplete in a round with their scores and no place', async () => {
    const { tid, r1, r2 } = await setup();
    await enter(tid, r1.rid, r1.gid, 'p1', 4);
    await enter(tid, r1.rid, r1.gid, 'p2', 5);
    await enter(tid, r2.rid, r2.gid, 'p1', 4);
    await enter(tid, r2.rid, r2.gid, 'p2', 4, 3); // left after three holes
    await markIncomplete(db, 'org', { tournamentId: tid, roundId: r2.rid, playerId: 'p2', reason: 'Went home' }, u());
    let board = (await overall(tid))!;
    expect(rowOf(board, 'p2')).toMatchObject({ incomplete: true, gross: { rank: null } });
    expect(rowOf(board, 'p1').gross).toMatchObject({ rank: 1, tied: false });

    // Entering the missing holes later clears the mark by itself, and p2 is placed again.
    for (let hole = 4; hole <= 9; hole++) {
      const data = { playerId: 'p2', hole, strokes: 4, kind: 'played', groupId: r2.gid, enteredBy: 'p2', clientTime: T0 + hole };
      const id = `p2_${hole}_${data.clientTime}`;
      await roundRef(tid, r2.rid).collection('submissions').doc(id).set(data);
      await processSubmission(db, tid, r2.rid, id, u());
    }
    await recomputeStandings(db, tid, r2.rid, u());
    board = (await overall(tid))!;
    expect(rowOf(board, 'p2')).toMatchObject({ incomplete: false, gross: { rank: 2 } });
  });

  it('rebuilding is idempotent and a rebuild with nothing new writes nothing', async () => {
    const { tid, r1 } = await setup();
    await enter(tid, r1.rid, r1.gid, 'p1', 4);
    const first = await recomputeTournamentStandings(db, tid, u());
    expect(first).toMatchObject({ written: false, skipped: 'upToDate' });
    const board = (await overall(tid))!;
    expect(board.rows).toHaveLength(2);
  });

  it('writes no leaderboard for a tournament with no scored round', async () => {
    const { tid } = await setup();
    const result = await recomputeTournamentStandings(db, tid, u());
    expect(result.rounds).toBe(0);
    expect((await overall(tid))).toMatchObject({ ready: false, roundsCounted: 0, rows: [] });
  });
});
