import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setGroups } from '../src/groups';
import { setMyHandicap } from '../src/handicap';
import { joinTournament } from '../src/roster';
import { cancelRound, correctScore, endRound, finishCard, markIncomplete, setPlayingHandicap } from '../src/roundEnd';
import { createRound } from '../src/rounds';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Ending a round and fixing it afterwards: finishing a card, marking cards incomplete, ending, corrections, handicap
// overrides, cancelling, and the announcements every change leaves in the feed.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-round-end' }, 'round-end-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const T0 = Date.now() - 600_000;

// A nine-hole round on an 18-hole course (par 4 everywhere, stroke index 1 to 18).
const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };

// org organizes; p1 (index 20), p2 (0), p3 (none) and p4 (10) play, p1 + p2 in one group and p3 + p4 in another.
async function setup(roundInput: Record<string, unknown> = {}) {
  const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-15' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  await setMyHandicap(db, 'p1', { tournamentId: t.id, handicap: 20 }, u());
  await setMyHandicap(db, 'p2', { tournamentId: t.id, handicap: 0 }, u());
  await setMyHandicap(db, 'p4', { tournamentId: t.id, handicap: 10 }, u());
  const round = await createRound(
    db,
    'org',
    { tournamentId: t.id, date: '2026-11-14', holesPlanned: 9, course: course as never, scoring: { maxScore: { mode: 'doublePar' } }, ...roundInput },
    u(),
  );
  const set = await setGroups(
    db,
    'org',
    { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1', 'p2'] }, { playerIds: ['p3', 'p4'] }] as never },
    u(),
  );
  return { tid: t.id, rid: round.id, g1: set.groups[0].id, g2: set.groups[1].id };
}

const roundRef = (tid: string, rid: string) => db.collection('tournaments').doc(tid).collection('rounds').doc(rid);

async function submit(
  tid: string,
  rid: string,
  f: { playerId: string; hole: number; strokes: number; groupId: string; enteredBy?: string; clientTime?: number; kind?: string },
) {
  const data = { kind: 'played', clientTime: T0, enteredBy: f.playerId, ...f };
  const id = `${data.playerId}_${data.hole}_${data.clientTime}`;
  await roundRef(tid, rid).collection('submissions').doc(id).set(data);
  const result = await processSubmission(db, tid, rid, id, u());
  const doc = (await roundRef(tid, rid).collection('submissions').doc(id).get()).data()!;
  return { result, outcome: doc.outcome as string, reasonCode: doc.reasonCode as string | undefined };
}

// Enter holes 1..n (strokes 4 each) for a player.
async function fill(tid: string, rid: string, playerId: string, groupId: string, n = 9, strokes = 4) {
  for (let hole = 1; hole <= n; hole++) await submit(tid, rid, { playerId, hole, strokes, groupId, clientTime: T0 + hole });
}

const roundDoc = async (tid: string, rid: string) => (await roundRef(tid, rid).get()).data()!;
const standings = async (tid: string, rid: string) => (await roundRef(tid, rid).collection('standings').doc('strokePlay').get()).data()!;
const cardOf = async (tid: string, rid: string, id: string) => (await roundRef(tid, rid).collection('cards').doc(id).get()).data();
const rowOf = (s: FirebaseFirestore.DocumentData, id: string) => s.rows.find((r: { playerId: string }) => r.playerId === id);
async function events(tid: string, type: string) {
  const snap = await db.collection('tournaments').doc(tid).collection('activity').where('type', '==', type).get();
  return snap.docs.map((d) => d.data());
}

describe('finishCard', () => {
  it('is silent when every player in the group has every hole', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1);
    await fill(tid, rid, 'p2', g1);
    const result = await finishCard(db, 'p1', { tournamentId: tid, roundId: rid, groupId: g1 }, u());
    expect(result).toEqual({ complete: true, alerted: false, missing: [] });
    expect(await events(tid, 'card_incomplete')).toHaveLength(0);
  });

  it('alerts the admins, and only them, when holes are missing, once per shortfall', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1);
    await fill(tid, rid, 'p2', g1, 5);
    const first = await finishCard(db, 'p1', { tournamentId: tid, roundId: rid, groupId: g1 }, u());
    expect(first).toEqual({ complete: false, alerted: true, missing: [{ playerId: 'p2', holes: [6, 7, 8, 9] }] });
    const [event] = await events(tid, 'card_incomplete');
    expect(event).toMatchObject({ level: 'admins', category: 'scoring', actorId: 'p1' });
    expect(event.data.players).toEqual([{ playerId: 'p2', holes: [6, 7, 8, 9] }]);

    const again = await finishCard(db, 'p2', { tournamentId: tid, roundId: rid, groupId: g1 }, u());
    expect(again.alerted).toBe(false);
    expect(await events(tid, 'card_incomplete')).toHaveLength(1);

    // A different shortfall alerts again.
    await submit(tid, rid, { playerId: 'p2', hole: 6, strokes: 4, groupId: g1 });
    const changed = await finishCard(db, 'p1', { tournamentId: tid, roundId: rid, groupId: g1 }, u());
    expect(changed.alerted).toBe(true);
    expect(await events(tid, 'card_incomplete')).toHaveLength(2);
  });

  it('does not count a card an organizer marked incomplete as missing', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1);
    await fill(tid, rid, 'p2', g1, 3);
    await markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p2' }, u());
    const result = await finishCard(db, 'p1', { tournamentId: tid, roundId: rid, groupId: g1 }, u());
    expect(result.complete).toBe(true);
  });

  it('is refused for someone outside the group, an unstarted round and an ended round; an admin may finish any group', async () => {
    const { tid, rid, g1 } = await setup();
    await expect(finishCard(db, 'p1', { tournamentId: tid, roundId: rid, groupId: g1 }, u())).rejects.toMatchObject({ code: 'failed-precondition' }); // not started
    await fill(tid, rid, 'p1', g1, 2);
    await expect(finishCard(db, 'p3', { tournamentId: tid, roundId: rid, groupId: g1 }, u())).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(finishCard(db, 'org', { tournamentId: tid, roundId: rid, groupId: g1 }, u())).resolves.toMatchObject({ complete: false });
    await markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, allMissing: true }, u());
    await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    await expect(finishCard(db, 'p1', { tournamentId: tid, roundId: rid, groupId: g1 }, u())).rejects.toMatchObject({ code: 'failed-precondition' });
  });
});

describe('markIncomplete', () => {
  it('marks a card, announces it, and lists the player with a score but no position', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1);
    await fill(tid, rid, 'p2', g1, 4, 3); // p2 is better but stops at 4 holes
    const result = await markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p2', reason: 'Called in for dark' }, u());
    expect(result).toEqual({ marked: ['p2'], cleared: [] });
    expect((await roundDoc(tid, rid)).incomplete.p2).toMatchObject({ by: 'org', reason: 'Called in for dark' });

    const s = await standings(tid, rid);
    expect(rowOf(s, 'p2')).toMatchObject({ incomplete: true, holesMissing: 5, thru: 4 });
    expect(rowOf(s, 'p2').gross).toMatchObject({ total: 12, toPar: -4, rank: null });
    expect(rowOf(s, 'p1').gross.rank).toBe(1); // ranked as if p2 were absent
    const [event] = await events(tid, 'card_marked_incomplete');
    expect(event).toMatchObject({ level: 'all', category: 'scoring', actorId: 'org' });
    expect(event.data).toMatchObject({ marked: ['p2'], cleared: [], reason: 'Called in for dark', afterEnd: false });
  });

  it('is idempotent, and clearing the mark puts the player back in the ranking', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1);
    await fill(tid, rid, 'p2', g1, 4);
    await markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p2' }, u());
    const again = await markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p2' }, u());
    expect(again).toEqual({ marked: [], cleared: [] });
    expect(await events(tid, 'card_marked_incomplete')).toHaveLength(1);

    const cleared = await markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p2', incomplete: false }, u());
    expect(cleared).toEqual({ marked: [], cleared: ['p2'] });
    expect(rowOf(await standings(tid, rid), 'p2')).toMatchObject({ incomplete: false });
    expect(await events(tid, 'card_marked_incomplete')).toHaveLength(2);
  });

  it('stops counting as incomplete the moment the missing scores are entered', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1);
    await fill(tid, rid, 'p2', g1, 8);
    await markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p2' }, u());
    expect(rowOf(await standings(tid, rid), 'p2').incomplete).toBe(true);
    await submit(tid, rid, { playerId: 'p2', hole: 9, strokes: 4, groupId: g1, clientTime: T0 + 99 });
    await recomputeStandings(db, tid, rid, u()); // the trigger does this after an accepted score
    const row = rowOf(await standings(tid, rid), 'p2');
    expect(row).toMatchObject({ incomplete: false, holesMissing: 0 });
    expect(row.gross.rank).not.toBeNull();
  });

  it('marks everyone outstanding at once, no-shows included, and leaves complete cards alone', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1);
    await fill(tid, rid, 'p2', g1, 5);
    // p3 and p4 never scored at all.
    const result = await markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, allMissing: true }, u());
    expect(result.marked.sort()).toEqual(['p2', 'p3', 'p4']);
    expect(await events(tid, 'card_marked_incomplete')).toHaveLength(1);
    expect((await standings(tid, rid)).outstanding).toBe(0);
  });

  it('refuses a complete card, a stranger, a non-admin, and a bad request', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1);
    await expect(markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p1' }, u())).rejects.toMatchObject({ code: 'failed-precondition' });
    await expect(markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'nobody' }, u())).rejects.toMatchObject({ code: 'failed-precondition' });
    await expect(markIncomplete(db, 'p1', { tournamentId: tid, roundId: rid, playerId: 'p2' }, u())).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(markIncomplete(db, 'org', { tournamentId: tid, roundId: rid }, u())).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p2', allMissing: true }, u())).rejects.toMatchObject({ code: 'invalid-argument' });
  });
});

describe('endRound', () => {
  it('is refused while any card is unaccounted for, and says who', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1);
    await fill(tid, rid, 'p2', g1, 5);
    const error = await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u()).catch((e) => e);
    expect(error.code).toBe('failed-precondition');
    expect(error.message).toContain('not finished');
    const listed = (error.details.outstanding as { playerId: string; missing: number[] }[]).map((o) => o.playerId).sort();
    expect(listed).toEqual(['p2', 'p3', 'p4']); // p3 and p4 never scored: a no-show cannot slip past
    expect((await roundDoc(tid, rid)).status).toBe('live');
  });

  it('ends once every card is complete or marked incomplete: players are locked out and the leaderboard is final', async () => {
    const { tid, rid, g1, g2 } = await setup();
    await fill(tid, rid, 'p1', g1);
    await fill(tid, rid, 'p2', g1);
    await fill(tid, rid, 'p3', g2, 6);
    await markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, allMissing: true }, u()); // p3 (6 holes) and p4 (none)
    const ended = await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    expect(ended).toMatchObject({ roundId: rid, alreadyEnded: false, incompleteCards: 2 });

    const round = await roundDoc(tid, rid);
    expect(round).toMatchObject({ status: 'finalized', amendments: 0 });
    expect(round.endedAt).toBeDefined();
    const s = await standings(tid, rid);
    expect(s).toMatchObject({ roundStatus: 'finalized', provisional: false, ended: true, amendments: 0, outstanding: 0 });
    expect(rowOf(s, 'p3')).toMatchObject({ incomplete: true });
    expect(rowOf(s, 'p3').gross.rank).toBeNull();
    const [event] = await events(tid, 'round_ended');
    expect(event).toMatchObject({ level: 'all', actorId: 'org' });
    expect(event.data.incompleteCards).toBe(2);

    // Ending again changes nothing and says so.
    expect(await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u())).toMatchObject({ alreadyEnded: true });
    expect(await events(tid, 'round_ended')).toHaveLength(1);
  });

  it('locks players out after the end, but keeps a score typed before it, flags it and announces it once per person', async () => {
    const { tid, rid, g1, g2 } = await setup();
    await fill(tid, rid, 'p1', g1);
    await fill(tid, rid, 'p2', g1);
    await fill(tid, rid, 'p3', g2, 5);
    await markIncomplete(db, 'org', { tournamentId: tid, roundId: rid, allMissing: true }, u());
    await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());

    // Typed after the end: refused with a plain message.
    const refused = await submit(tid, rid, { playerId: 'p1', hole: 1, strokes: 3, groupId: g1, clientTime: Date.now() + 1000 });
    expect(refused).toMatchObject({ outcome: 'rejected', reasonCode: 'finalized' });

    // Typed before the end, delivered after it (an offline phone): kept, flagged, and announced as one notice.
    const lateA = await submit(tid, rid, { playerId: 'p3', hole: 6, strokes: 5, groupId: g2, enteredBy: 'p4', clientTime: T0 + 50 });
    const lateB = await submit(tid, rid, { playerId: 'p3', hole: 7, strokes: 4, groupId: g2, enteredBy: 'p4', clientTime: T0 + 51 });
    expect(lateA.outcome).toBe('accepted_late');
    expect(lateB.outcome).toBe('accepted_late');
    expect((await cardOf(tid, rid, 'p3'))!.holes['6'].strokes).toBe(5);
    const notices = await events(tid, 'late_score_added');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ level: 'all', category: 'scoring', actorId: 'p4' });
    expect(notices[0].data.count).toBe(2);
    expect(notices[0].data.entries.sort()).toEqual(['p3:6', 'p3:7']);
  });

  it('is refused for a non-admin, a round that has not started, and a cancelled round', async () => {
    const { tid, rid, g1 } = await setup();
    await expect(endRound(db, 'org', { tournamentId: tid, roundId: rid }, u())).rejects.toMatchObject({ code: 'failed-precondition' });
    await fill(tid, rid, 'p1', g1, 1);
    await expect(endRound(db, 'p1', { tournamentId: tid, roundId: rid }, u())).rejects.toMatchObject({ code: 'permission-denied' });
    await cancelRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    await expect(endRound(db, 'org', { tournamentId: tid, roundId: rid }, u())).rejects.toMatchObject({ code: 'failed-precondition' });
  });

  it('ignores a withdrawn player who never scored', async () => {
    const { tid, rid, g1, g2 } = await setup();
    await fill(tid, rid, 'p1', g1);
    await fill(tid, rid, 'p2', g1);
    await fill(tid, rid, 'p3', g2);
    // p4 leaves the tournament after the round started.
    await db.collection('tournaments').doc(tid).collection('players').doc('p4').update({ withdrawn: true });
    await expect(endRound(db, 'org', { tournamentId: tid, roundId: rid }, u())).resolves.toMatchObject({ alreadyEnded: false });
  });
});

describe('correctScore', () => {
  it('changes a live score, the card and the leaderboard, and announces old and new to everyone', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1, 3);
    const result = await correctScore(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p1', hole: 2, strokes: 6, reason: 'Misread the card' }, u());
    expect(result).toMatchObject({ changed: true, strokes: 6, kind: 'played', previous: { strokes: 4, kind: 'played' } });
    expect((await cardOf(tid, rid, 'p1'))!.holes['2']).toMatchObject({ strokes: 6, kind: 'played' });
    expect(rowOf(await standings(tid, rid), 'p1').gross).toMatchObject({ total: 14, toPar: 2 });

    const [event] = await events(tid, 'score_corrected');
    expect(event).toMatchObject({ level: 'all', category: 'scoring', actorId: 'org', targetPlayerId: 'p1' });
    expect(event.changes).toEqual({ hole2: { from: 4, to: 6 } });
    expect(event.data).toMatchObject({ hole: 2, reason: 'Misread the card', afterEnd: false });

    const scores = await roundRef(tid, rid).collection('scores').where('correction', '==', true).get();
    expect(scores.docs[0].data()).toMatchObject({ playerId: 'p1', hole: 2, strokes: 6, enteredBy: 'org', status: 'correction' });
  });

  it('can add a missing hole, record a pickup as the maximum, and does nothing when the score is already that', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1, 2);
    const added = await correctScore(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p1', hole: 3, strokes: 5 }, u());
    expect(added).toMatchObject({ changed: true, previous: null });
    const pickup = await correctScore(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p1', hole: 4, strokes: 9, kind: 'pickup' }, u());
    expect(pickup).toMatchObject({ changed: true, strokes: 8, kind: 'pickup' }); // double par
    const same = await correctScore(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p1', hole: 3, strokes: 5 }, u());
    expect(same.changed).toBe(false);
    expect(await events(tid, 'score_corrected')).toHaveLength(2);
  });

  it('beats a phone whose clock runs ahead, and an older entry arriving later cannot undo it', async () => {
    const { tid, rid, g1 } = await setup();
    const ahead = Date.now() + 120_000; // two minutes ahead: inside the skew allowance, so kept as is
    await submit(tid, rid, { playerId: 'p1', hole: 1, strokes: 5, groupId: g1, clientTime: ahead });
    await correctScore(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p1', hole: 1, strokes: 3 }, u());
    expect((await cardOf(tid, rid, 'p1'))!.holes['1'].strokes).toBe(3);
    await submit(tid, rid, { playerId: 'p1', hole: 1, strokes: 7, groupId: g1, clientTime: T0 }); // older, arrives late
    expect((await cardOf(tid, rid, 'p1'))!.holes['1'].strokes).toBe(3);
  });

  it('is refused for a non-admin, a bad hole, an over-maximum score and a player in no group', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1, 2);
    const base = { tournamentId: tid, roundId: rid, playerId: 'p1', hole: 1, strokes: 3 };
    await expect(correctScore(db, 'p1', base, u())).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(correctScore(db, 'org', { ...base, hole: 12 }, u())).rejects.toMatchObject({ code: 'invalid-argument' }); // a nine-hole round
    await expect(correctScore(db, 'org', { ...base, strokes: 25 }, u())).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(correctScore(db, 'org', { ...base, strokes: 0 }, u())).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(correctScore(db, 'org', { ...base, playerId: 'org', reason: 'Checking' }, u())).rejects.toMatchObject({ code: 'failed-precondition' });
  });

  it('works on an ended round with a reason, counts the amendment, and says so in the leaderboard', async () => {
    const { tid, rid, g1, g2 } = await setup();
    for (const [p, g] of [['p1', g1], ['p2', g1], ['p3', g2], ['p4', g2]] as const) await fill(tid, rid, p, g);
    await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());

    const input = { tournamentId: tid, roundId: rid, playerId: 'p2', hole: 5, strokes: 3 };
    await expect(correctScore(db, 'org', input, u())).rejects.toMatchObject({ code: 'invalid-argument' }); // a reason is required
    await expect(correctScore(db, 'p2', { ...input, reason: 'I want a birdie' }, u())).rejects.toMatchObject({ code: 'permission-denied' });

    await correctScore(db, 'org', { ...input, reason: 'Scorecard photo shows a 3' }, u());
    expect((await roundDoc(tid, rid)).amendments).toBe(1);
    const s = await standings(tid, rid);
    expect(s).toMatchObject({ ended: true, provisional: false, amendments: 1 });
    expect(rowOf(s, 'p2').gross.toPar).toBe(-1);
    const [event] = await events(tid, 'score_corrected');
    expect(event.data).toMatchObject({ afterEnd: true, reason: 'Scorecard photo shows a 3' });
  });
});

describe('setPlayingHandicap', () => {
  it('overrides a handicap for this round only, rebuilds the net numbers and announces it', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1, 3);
    await recomputeStandings(db, tid, rid, u()); // the trigger does this after an accepted score
    expect(rowOf(await standings(tid, rid), 'p1').playingHandicap).toBe(10); // index 20, halved for nine holes
    const result = await setPlayingHandicap(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p1', handicap: 10, reason: 'Wrong index on the roster' }, u());
    expect(result).toEqual({ changed: true, handicap: 10, previous: 20 });
    expect(rowOf(await standings(tid, rid), 'p1').playingHandicap).toBe(5); // index 10, halved
    // The roster is untouched.
    expect((await db.collection('tournaments').doc(tid).collection('players').doc('p1').get()).data()!.handicap).toBe(20);
    const [event] = await events(tid, 'playing_handicap_changed');
    expect(event).toMatchObject({ level: 'all', targetPlayerId: 'p1' });
    expect(event.changes).toEqual({ handicap: { from: 20, to: 10 } });
    expect(event.data.reason).toBe('Wrong index on the roster');
  });

  it('removes a handicap with null (the player is then gross only) and does nothing for the same value', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1, 3);
    const same = await setPlayingHandicap(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p1', handicap: 20, reason: 'Checking' }, u());
    expect(same.changed).toBe(false);
    await setPlayingHandicap(db, 'org', { tournamentId: tid, roundId: rid, playerId: 'p1', handicap: null, reason: 'No official handicap' }, u());
    const row = rowOf(await standings(tid, rid), 'p1');
    expect(row.playingHandicap).toBeNull();
    expect(row.net).toBeNull();
    expect(row.gross.total).toBe(12);
  });

  it('works after the end with a reason, and is refused before the round starts, for non-admins and for strangers', async () => {
    const { tid, rid, g1, g2 } = await setup();
    const base = { tournamentId: tid, roundId: rid, playerId: 'p1', handicap: 12 };
    await expect(setPlayingHandicap(db, 'org', base, u())).rejects.toMatchObject({ code: 'failed-precondition' }); // not started
    for (const [p, g] of [['p1', g1], ['p2', g1], ['p3', g2], ['p4', g2]] as const) await fill(tid, rid, p, g);
    await expect(setPlayingHandicap(db, 'p1', base, u())).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(setPlayingHandicap(db, 'org', { ...base, playerId: 'nobody', reason: 'Checking' }, u())).rejects.toMatchObject({ code: 'not-found' });
    await expect(setPlayingHandicap(db, 'org', { ...base, handicap: 99 }, u())).rejects.toMatchObject({ code: 'invalid-argument' });
    await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    await expect(setPlayingHandicap(db, 'org', base, u())).rejects.toMatchObject({ code: 'invalid-argument' }); // reason required
    await setPlayingHandicap(db, 'org', { ...base, reason: 'Index was out of date' }, u());
    expect((await roundDoc(tid, rid)).amendments).toBe(1);
    expect((await standings(tid, rid)).amendments).toBe(1);
  });
});

describe('cancelRound', () => {
  it('cancels a round that has not started, refuses its scores, and announces it as essential', async () => {
    const { tid, rid, g1 } = await setup();
    const result = await cancelRound(db, 'org', { tournamentId: tid, roundId: rid, reason: 'Course closed' }, u());
    expect(result).toEqual({ roundId: rid, alreadyCancelled: false });
    expect(await roundDoc(tid, rid)).toMatchObject({ status: 'cancelled', cancelReason: 'Course closed' });
    const [event] = await events(tid, 'round_cancelled');
    expect(event).toMatchObject({ level: 'all', category: 'essentials' });
    expect(event.data).toMatchObject({ reason: 'Course closed', wasStarted: false });
    expect(await submit(tid, rid, { playerId: 'p1', hole: 1, strokes: 4, groupId: g1 })).toMatchObject({ outcome: 'rejected', reasonCode: 'cancelled' });
    // Again: nothing new.
    expect(await cancelRound(db, 'org', { tournamentId: tid, roundId: rid }, u())).toMatchObject({ alreadyCancelled: true });
    expect(await events(tid, 'round_cancelled')).toHaveLength(1);
  });

  it('cancels a live round, keeping its scores, and marks the leaderboard cancelled', async () => {
    const { tid, rid, g1 } = await setup();
    await fill(tid, rid, 'p1', g1, 3);
    await cancelRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    expect((await cardOf(tid, rid, 'p1'))!.thru).toBe(3);
    expect((await standings(tid, rid)).roundStatus).toBe('cancelled');
  });

  it('is refused for a non-admin and for a round that has ended', async () => {
    const { tid, rid, g1, g2 } = await setup();
    await expect(cancelRound(db, 'p1', { tournamentId: tid, roundId: rid }, u())).rejects.toMatchObject({ code: 'permission-denied' });
    for (const [p, g] of [['p1', g1], ['p2', g1], ['p3', g2], ['p4', g2]] as const) await fill(tid, rid, p, g);
    await endRound(db, 'org', { tournamentId: tid, roundId: rid }, u());
    await expect(cancelRound(db, 'org', { tournamentId: tid, roundId: rid }, u())).rejects.toMatchObject({ code: 'failed-precondition' });
  });
});
