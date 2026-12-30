import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { fixGroupSkinsLineup, refreshGroupSkins, setGroupSkins, setGroupSkinsEntry } from '../src/groupSkins';
import { setGroups } from '../src/groups';
import { joinTournament } from '../src/roster';
import { correctScore, endRound, markIncomplete } from '../src/roundEnd';
import { startRound } from '../src/roundStart';
import { createRound } from '../src/rounds';
import { setRoundSkins } from '../src/skins';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Group skins: a side game inside one playing group (groupSkins.ts).

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-group-skins' }, 'group-skins-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };

// Four players in two groups: A = p1, p2 and B = p3, p4.
async function setup() {
  const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 9, course: course as never }, u());
  await setGroups(db, 'org', { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1', 'p2'] }, { playerIds: ['p3', 'p4'] }] as never }, u());
  const groups = await db.collection('tournaments').doc(t.id).collection('rounds').doc(round.id).collection('groups').get();
  const idOf = (p: string) => groups.docs.find((g) => (g.data().playerIds as string[]).includes(p))!.id;
  return { tid: t.id, rid: round.id, a: idOf('p1'), b: idOf('p3'), inviteCode: t.inviteCode };
}

type Ctx = Awaited<ReturnType<typeof setup>>;
const roundRef = (c: Ctx) => db.collection('tournaments').doc(c.tid).collection('rounds').doc(c.rid);
const gameRef = (c: Ctx, gid: string) => roundRef(c).collection('groupSkins').doc(gid);
const game = async (c: Ctx, gid: string) => (await gameRef(c, gid).get()).data();
const result = async (c: Ctx, gid: string) => (await roundRef(c).collection('groupSkinsResults').doc(gid).get()).data();
const answers = async (c: Ctx, gid: string) => Object.fromEntries((await gameRef(c, gid).collection('entries').get()).docs.map((d) => [d.id, d.data().in]));

const set = (c: Ctx, uid: string, over: Record<string, unknown> = {}) =>
  setGroupSkins(db, uid, { tournamentId: c.tid, roundId: c.rid, enabled: true, scoring: 'gross', entry: 5, ...over }, u());
const answer = (c: Ctx, uid: string, isIn: boolean, over: Record<string, unknown> = {}, nowMs?: () => number) =>
  setGroupSkinsEntry(db, uid, { tournamentId: c.tid, roundId: c.rid, in: isIn, ...over }, u(), nowMs);

let clock = 0;
async function score(c: Ctx, playerId: string, hole: number, strokes: number, clientTime = Date.now() + ++clock) {
  const id = `${playerId}_${hole}_${clientTime}`;
  const groups = await roundRef(c).collection('groups').get();
  const groupId = groups.docs.find((g) => (g.data().playerIds as string[]).includes(playerId))!.id;
  await roundRef(c).collection('submissions').doc(id).set({ playerId, hole, strokes, kind: 'played', groupId, enteredBy: playerId, clientTime });
  await processSubmission(db, c.tid, c.rid, id, u());
  await recomputeStandings(db, c.tid, c.rid, u());
}

describe('setting up a group game', () => {
  it('lets a member set the terms, puts them in, and keeps it apart from other groups', async () => {
    const c = await setup();
    const view = await set(c, 'p1', { scoring: 'net', carryOver: true, grossBreaksTie: true, entry: 7.5 });
    expect(view).toMatchObject({ groupId: c.a, enabled: true, scoring: 'net', grossBreaksTie: true, carryOver: true, entry: 7.5, answersCleared: 0 });
    expect(await game(c, c.a)).toMatchObject({ scoring: 'net', grossBreaksTie: true, carryOver: true, entryCents: 750, lockAtMs: null, members: null, setBy: 'p1' });
    expect(await answers(c, c.a)).toEqual({ p1: true });
    expect(await game(c, c.b)).toBeUndefined();
    expect((await roundRef(c).get()).data()!.hasGroupSkins).toBe(true);
  });

  it('refuses someone outside the group, a missing entry and a bad value', async () => {
    const c = await setup();
    await expect(set(c, 'p3', { groupId: c.a })).rejects.toThrow(/Only players in this group/);
    await expect(set(c, 'stranger')).rejects.toThrow();
    await expect(set(c, 'p1', { entry: undefined })).rejects.toThrow(/entry/);
    await expect(set(c, 'p1', { entry: 0 })).rejects.toThrow(/entry/);
    await expect(set(c, 'p1', { scoring: 'stableford' })).rejects.toThrow(/scoring/);
    await expect(setGroupSkins(db, 'p1', { tournamentId: c.tid, roundId: c.rid, enabled: 'yes' }, u())).rejects.toThrow(/enabled/);
    expect(await game(c, c.a)).toBeUndefined();
  });

  it('starts from the field terms when there are any', async () => {
    const c = await setup();
    await setRoundSkins(db, 'org', { tournamentId: c.tid, roundId: c.rid, enabled: true, participation: 'everyone', scoring: 'net', grossBreaksTie: true, carryOver: true, entry: 10 }, u());
    const view = await setGroupSkins(db, 'p1', { tournamentId: c.tid, roundId: c.rid, enabled: true, entry: 5 }, u());
    expect(view).toMatchObject({ scoring: 'net', grossBreaksTie: true, carryOver: true, entry: 5 });
  });

  it('works on a round that has no field skins, and in a gross game low gross is off', async () => {
    const c = await setup();
    const view = await set(c, 'p1', { scoring: 'gross', grossBreaksTie: true });
    expect(view.grossBreaksTie).toBe(false);
  });

  it('clears everyone\'s answer when the terms change, and not when they do not', async () => {
    const c = await setup();
    await set(c, 'p1');
    await answer(c, 'p2', true);
    expect(await answers(c, c.a)).toEqual({ p1: true, p2: true });
    // Setting the same terms again changes nothing.
    expect(await set(c, 'p1')).toMatchObject({ answersCleared: 0 });
    expect(await answers(c, c.a)).toEqual({ p1: true, p2: true });
    // A different entry clears both; the one who changed it is in again.
    expect(await set(c, 'p1', { entry: 6 })).toMatchObject({ answersCleared: 2 });
    expect(await answers(c, c.a)).toEqual({ p1: true });
    await answer(c, 'p2', true);
    expect(await set(c, 'p2', { carryOver: true })).toMatchObject({ answersCleared: 2 });
    expect(await answers(c, c.a)).toEqual({ p2: true });
  });

  it('tells each player whose answer was cleared, but not the one who changed the terms', async () => {
    const c = await setup();
    const cleared = async () =>
      (await db.collection('tournaments').doc(c.tid).collection('activity').where('type', '==', 'group_skins_answers_cleared').get()).docs.map((d) => d.data());
    await set(c, 'p1');
    await answer(c, 'p2', true);
    // Same terms again: nothing cleared, nobody told.
    await set(c, 'p1');
    expect(await cleared()).toHaveLength(0);
    // p1 changes the entry: p2 is told, p1 (who did it) is not.
    await set(c, 'p1', { entry: 6 });
    const notes = await cleared();
    expect(notes.map((n) => n.targetPlayerId)).toEqual(['p2']);
    expect(notes[0]).toMatchObject({ level: 'affected', actorId: 'p1', data: { groupId: c.a, off: false, scoring: 'gross', entry: 6 } });
    // An organizer outside the group changes it: both players are told.
    await answer(c, 'p2', true);
    await set(c, 'org', { groupId: c.a, entry: 7 });
    expect((await cleared()).filter((n) => n.data.entry === 7).map((n) => n.targetPlayerId).sort()).toEqual(['p1', 'p2']);
  });

  it('tells the others when the game is turned off', async () => {
    const c = await setup();
    await set(c, 'p1');
    await answer(c, 'p2', true);
    await setGroupSkins(db, 'p1', { tournamentId: c.tid, roundId: c.rid, enabled: false }, u());
    const notes = (await db.collection('tournaments').doc(c.tid).collection('activity').where('type', '==', 'group_skins_answers_cleared').get()).docs.map((d) => d.data());
    expect(notes.map((n) => n.targetPlayerId)).toEqual(['p2']);
    expect(notes[0].data).toMatchObject({ off: true, groupId: c.a });
  });

  it('turns off, and removes the answers', async () => {
    const c = await setup();
    await set(c, 'p1');
    await answer(c, 'p2', true);
    const view = await setGroupSkins(db, 'p2', { tournamentId: c.tid, roundId: c.rid, enabled: false }, u());
    expect(view).toMatchObject({ enabled: false, answersCleared: 2 });
    expect(await game(c, c.a)).toBeUndefined();
    expect(await answers(c, c.a)).toEqual({});
  });

  it('lets the organizer set a group\'s terms and answer for a player, and that answer is final', async () => {
    const c = await setup();
    await expect(setGroupSkins(db, 'org', { tournamentId: c.tid, roundId: c.rid, enabled: true, entry: 5 }, u())).rejects.toThrow(/not in a group/);
    await set(c, 'org', { groupId: c.b });
    // The organizer who is not in the group is not put in.
    expect(await answers(c, c.b)).toEqual({});
    await answer(c, 'org', false, { groupId: c.b, playerId: 'p3' });
    expect(await answers(c, c.b)).toEqual({ p3: false });
    await expect(answer(c, 'p3', true)).rejects.toThrow(/organizer answered for you/);
    const events = (await db.collection('tournaments').doc(c.tid).collection('activity').where('type', '==', 'skins_entry_set').get()).docs.map((d) => d.data());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: 'affected', targetPlayerId: 'p3', data: { in: false, groupId: c.b } });
  });
});

describe('answering in or out', () => {
  it('needs a group game, a member and the right person', async () => {
    const c = await setup();
    await expect(answer(c, 'p2', true)).rejects.toThrow(/not set up skins/);
    await set(c, 'p1');
    await expect(answer(c, 'p3', true, { groupId: c.a })).rejects.toThrow(/not in this group/);
    await expect(answer(c, 'p2', true, { playerId: 'p1' })).rejects.toThrow(/organizer/);
    await expect(answer(c, 'p2', 'maybe' as never)).rejects.toThrow(/true or false/);
    expect(await answer(c, 'p2', true)).toMatchObject({ playerId: 'p2', in: true, byAdmin: false });
    expect(await answer(c, 'p2', false)).toMatchObject({ in: false });
    expect(await answers(c, c.a)).toEqual({ p1: true, p2: false });
  });
});

describe('the lock and the results', () => {
  it('locks when the group\'s first score arrives, and only that group', async () => {
    const c = await setup();
    await set(c, 'p1');
    await answer(c, 'p2', true);
    await set(c, 'p3');
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    // Starting the round does not lock a group that has not teed off.
    expect((await game(c, c.a))!.lockAtMs).toBeNull();
    const before = Date.now();
    await score(c, 'p1', 1, 4);
    const locked = await game(c, c.a);
    expect(locked!.lockAtMs).toBeGreaterThanOrEqual(before);
    expect(locked!.members).toEqual(['p1', 'p2']);
    expect((await game(c, c.b))!.lockAtMs).toBeNull();
    await expect(answer(c, 'p2', false)).rejects.toThrow(/started playing/);
    await expect(set(c, 'p1', { entry: 9 })).rejects.toThrow(/already started/);
    // Group B can still change its mind.
    expect(await set(c, 'p3', { entry: 9 })).toMatchObject({ entry: 9 });
  });

  it('refuses a game after the group has a score, even if nobody set one up before', async () => {
    const c = await setup();
    await score(c, 'p1', 1, 4);
    await expect(set(c, 'p2')).rejects.toThrow(/already started/);
  });

  it('works out who won each hole and the money, and settles when the round ends', async () => {
    const c = await setup();
    await set(c, 'p1', { entry: 5 });
    await answer(c, 'p2', true);
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    await score(c, 'p1', 1, 4);
    await score(c, 'p2', 1, 5);
    await score(c, 'p1', 2, 4);
    await score(c, 'p2', 2, 4);
    // The other group's scores do not matter to this game.
    await score(c, 'p3', 1, 3);
    const r = (await result(c, c.a))!;
    expect(r).toMatchObject({ status: 'provisional', scoring: 'gross', entryCents: 500, potCents: 1000, perSkinCents: 1000, totalSkins: 1, members: ['p1', 'p2'] });
    expect(r.holes[0]).toMatchObject({ hole: 1, status: 'won', winnerId: 'p1', score: 4 });
    expect(r.holes[1]).toMatchObject({ hole: 2, status: 'tied' });
    expect(r.balances.p1).toMatchObject({ paidIn: 500, winnings: 1000, net: 500 });
    expect(r.balances.p2).toMatchObject({ paidIn: 500, winnings: 0, net: -500 });
    expect(await result(c, c.b)).toBeUndefined();

    await markIncomplete(db, 'org', { tournamentId: c.tid, roundId: c.rid, allMissing: true }, u());
    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    const done = (await result(c, c.a))!;
    expect(done.status).toBe('final');
    expect(done.balances.p1.net).toBe(500);
  });

  it('counts only the players who answered in, and refunds when nobody wins', async () => {
    const c = await setup();
    await set(c, 'p1', { entry: 5 });
    // p2 never answers, so is out; p1 alone makes no game (called off).
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    await score(c, 'p1', 1, 4);
    await score(c, 'p2', 1, 3);
    const r = (await result(c, c.a))!;
    expect(r.status).toBe('calledOff');
    expect(r.potCents).toBe(0);
    expect(r.balances).toEqual({});
    expect(r.entrants.p2).toMatchObject({ in: false });
  });

  it('keeps ties washed or carried by the group\'s own terms', async () => {
    const c = await setup();
    await set(c, 'p1', { entry: 5, carryOver: true });
    await answer(c, 'p2', true);
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    await score(c, 'p1', 1, 4);
    await score(c, 'p2', 1, 4);
    await score(c, 'p1', 2, 3);
    await score(c, 'p2', 2, 5);
    const r = (await result(c, c.a))!;
    expect(r.holes[0]).toMatchObject({ status: 'tied', carries: true });
    expect(r.holes[1]).toMatchObject({ status: 'won', winnerId: 'p1', skins: 2 });
    expect(r.totalSkins).toBe(2);
    expect(r.balances.p1.net).toBe(500);
  });

  it('fixes handicaps at the start for a round with no field skins', async () => {
    const c = await setup();
    await db.collection('tournaments').doc(c.tid).collection('players').doc('p2').update({ handicap: 18 });
    await set(c, 'p1', { scoring: 'net', entry: 5 });
    await answer(c, 'p2', true);
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    expect((await roundRef(c).get()).data()!.skinsIndexes).toEqual({ p2: 18 });
    await score(c, 'p1', 1, 4);
    await score(c, 'p2', 1, 5);
    const first = (await result(c, c.a))!;
    expect(typeof first.handicaps.p2.playing).toBe('number');
    const fixed = first.handicaps.p2.playing;
    // A later change to the roster handicap does not touch the game.
    await db.collection('tournaments').doc(c.tid).collection('players').doc('p2').update({ handicap: 0 });
    await score(c, 'p1', 2, 4);
    await score(c, 'p2', 2, 4);
    expect((await result(c, c.a))!.handicaps.p2.playing).toBe(fixed);
    expect((await result(c, c.a))!.holes[0].status).not.toBe('open');
  });

  it('moves the lock back when an earlier-typed score arrives late, and a later answer stops counting', async () => {
    const c = await setup();
    await set(c, 'p1', { entry: 5 });
    const typedAt = Date.now() - 60_000;
    // p2 answers in after the first score was typed (but before the server heard of it).
    await answer(c, 'p2', true, {}, () => typedAt + 10_000);
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    await score(c, 'p1', 1, 4, Date.now() - 1000);
    expect((await game(c, c.a))!.lockAtMs).toBeGreaterThan(typedAt + 10_000);
    await score(c, 'p1', 2, 4, typedAt);
    expect((await game(c, c.a))!.lockAtMs).toBe(typedAt);
    await score(c, 'p2', 1, 5);
    const r = (await result(c, c.a))!;
    expect(r.entrants.p2).toMatchObject({ in: false });
    const voided = (await db.collection('tournaments').doc(c.tid).collection('activity').where('type', '==', 'skins_answer_voided').get()).docs.map((d) => d.data());
    expect(voided).toHaveLength(1);
    expect(voided[0]).toMatchObject({ targetPlayerId: 'p2' });
  });

  it('can be rebuilt any number of times', async () => {
    const c = await setup();
    await set(c, 'p1');
    await answer(c, 'p2', true);
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    await score(c, 'p1', 1, 4);
    await score(c, 'p2', 1, 5);
    expect(await refreshGroupSkins(db, c.tid, c.rid, u())).toBe(false);
    expect((await result(c, c.a))!.totalSkins).toBe(1);
  });
});

describe('the settle-up board and a correction', () => {
  const board = async (c: Ctx) => (await db.collection('tournaments').doc(c.tid).collection('skinsBoard').doc('current').get()).data();

  async function playedWithField() {
    const c = await setup();
    await setRoundSkins(db, 'org', { tournamentId: c.tid, roundId: c.rid, enabled: true, participation: 'everyone', scoring: 'gross', entry: 10 }, u());
    await set(c, 'p1', { entry: 5 });
    await answer(c, 'p2', true);
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    for (const [p, strokes] of [['p1', 4], ['p2', 5], ['p3', 6], ['p4', 6]] as const) await score(c, p, 1, strokes);
    return c;
  }

  it('adds a group game to the round\'s money, one line per player', async () => {
    const c = await playedWithField();
    const live = (await board(c))!;
    expect(live.final).toBe(false);
    expect(live.rounds).toHaveLength(1);
    expect(live.rounds[0]).toMatchObject({ potCents: 4000, groupPotCents: 1000, groupGames: 1, settled: false });
    // Field: p1 wins the only skin, 4 x 10.00 pot. Group: p1 wins 5.00 off p2.
    expect(live.rounds[0].nets).toEqual({ p1: 3500, p2: -1500, p3: -1000, p4: -1000 });
    await markIncomplete(db, 'org', { tournamentId: c.tid, roundId: c.rid, allMissing: true }, u());
    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    const done = (await board(c))!;
    expect(done.final).toBe(true);
    expect(done.rounds[0].settled).toBe(true);
    expect(Object.values(done.players as Record<string, { balance: number }>).reduce((sum, p) => sum + p.balance, 0)).toBe(0);
  });

  it('puts a round with only a group game on the board', async () => {
    const c = await setup();
    await set(c, 'p1', { entry: 5 });
    await answer(c, 'p2', true);
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    await score(c, 'p1', 1, 4);
    await score(c, 'p2', 1, 5);
    const b = (await board(c))!;
    expect(b.rounds).toHaveLength(1);
    expect(b.rounds[0]).toMatchObject({ entryCents: 0, potCents: 0, groupPotCents: 1000, groupGames: 1 });
    expect(b.rounds[0].nets).toEqual({ p1: 500, p2: -500 });
    expect(b.final).toBe(false);
  });

  it('says in the correction notice when it moved a group skin', async () => {
    const c = await setup();
    await set(c, 'p1', { entry: 5 });
    await answer(c, 'p2', true);
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    await score(c, 'p1', 1, 4);
    await score(c, 'p2', 1, 5);
    await correctScore(db, 'org', { tournamentId: c.tid, roundId: c.rid, playerId: 'p1', hole: 1, strokes: 6, reason: 'Misread' }, u());
    const [event] = (await db.collection('tournaments').doc(c.tid).collection('activity').where('type', '==', 'score_corrected').get()).docs.map((d) => d.data());
    expect(event.data.skins).toBeUndefined();
    // Nothing about the group's money goes in the line the whole roster reads...
    expect(event.data.groupSkins).toBeUndefined();
    // ...each player it moved gets a note of their own, visible to them and the organizers only.
    const notes = (await db.collection('tournaments').doc(c.tid).collection('activity').where('type', '==', 'group_skins_moved').get()).docs.map((d) => d.data());
    expect(notes.map((n) => n.targetPlayerId).sort()).toEqual(['p1', 'p2']);
    for (const n of notes) {
      expect(n.level).toBe('affected');
      expect(n.data).toMatchObject({ hole: 1, correctedPlayerId: 'p1', groupSkins: { holes: [{ hole: 1, from: 'p1', to: 'p2' }], money: { p1: -1000, p2: 1000 } } });
    }
    expect((await result(c, c.a))!.balances.p2.net).toBe(500);
  });
});

describe('fixing who is in after the game has locked', () => {
  const fix = (c: Ctx, uid: string, playerId: string, isIn: boolean, over: Record<string, unknown> = {}) =>
    fixGroupSkinsLineup(db, uid, { tournamentId: c.tid, roundId: c.rid, groupId: c.a, playerId, in: isIn, ...over }, u());
  const notes = async (c: Ctx) =>
    (await db.collection('tournaments').doc(c.tid).collection('activity').where('type', '==', 'group_skins_lineup_fixed').get()).docs.map((d) => d.data());

  // p1 is in, p2 never answered, so when the group tees off the game is called off.
  async function calledOff() {
    const c = await setup();
    await set(c, 'p1', { entry: 5 });
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    await score(c, 'p1', 1, 4);
    await score(c, 'p2', 1, 5);
    expect((await result(c, c.a))!.status).toBe('calledOff');
    return c;
  }

  it('puts a player in after the lock, works the game out again from hole 1 and tells the players', async () => {
    const c = await calledOff();
    const view = await fix(c, 'org', 'p2', true);
    expect(view).toMatchObject({ groupId: c.a, playerId: 'p2', in: true, changed: true });
    const r = (await result(c, c.a))!;
    expect(r.status).not.toBe('calledOff');
    expect(r).toMatchObject({ potCents: 1000, totalSkins: 1, members: ['p1', 'p2'] });
    expect(r.holes[0]).toMatchObject({ hole: 1, status: 'won', winnerId: 'p1' });
    expect(r.balances.p2).toMatchObject({ paidIn: 500, net: -500 });
    // The answer is the organizer's, so the player's own tap cannot undo it and it is on record.
    const entry = (await gameRef(c, c.a).collection('entries').doc('p2').get()).data()!;
    expect(entry.in).toBe(true);
    const told = await notes(c);
    expect(told.map((n) => n.targetPlayerId).sort()).toEqual(['p1', 'p2']);
    for (const n of told) {
      expect(n.level).toBe('affected');
      expect(n.data).toMatchObject({ groupId: c.a, playerId: 'p2', in: true });
      expect(JSON.stringify(n.data)).not.toMatch(/cents|net|balance/i);
    }
  });

  it('puts a player out again, and does nothing when they already count that way', async () => {
    const c = await calledOff();
    await fix(c, 'org', 'p2', true);
    expect((await fix(c, 'org', 'p2', true)).changed).toBe(false);
    expect(await notes(c)).toHaveLength(2);
    const out = await fix(c, 'org', 'p2', false);
    expect(out.changed).toBe(true);
    expect((await result(c, c.a))!.status).toBe('calledOff');
    // Someone who was never in is already out.
    expect((await fix(c, 'org', 'p1', true)).changed).toBe(false);
  });

  it('is for organizers, after the lock and before the round ends, for people of that group', async () => {
    const c = await setup();
    await set(c, 'p1', { entry: 5 });
    await answer(c, 'p2', true);
    // Not locked yet: the normal answer does the job.
    await expect(fix(c, 'org', 'p2', false)).rejects.toThrow(/not started playing/);
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    await score(c, 'p1', 1, 4);
    await score(c, 'p2', 1, 5);
    await expect(fix(c, 'p1', 'p2', false)).rejects.toThrow(/Only the organizer/);
    await expect(fix(c, 'org', 'p3', true)).rejects.toThrow(/not in this group game/);
    await expect(fix(c, 'org', 'p2', 'yes' as never)).rejects.toThrow(/true or false/);
    await expect(fixGroupSkinsLineup(db, 'org', { tournamentId: c.tid, roundId: c.rid, playerId: 'p2', in: false }, u())).rejects.toThrow(/groupId/);
    await expect(fix(c, 'org', 'p2', false, { groupId: c.b })).rejects.toThrow(/not set up skins/);
    await markIncomplete(db, 'org', { tournamentId: c.tid, roundId: c.rid, allMissing: true }, u());
    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    await expect(fix(c, 'org', 'p2', false)).rejects.toThrow(/can no longer be changed/);
  });

  it('lets an organizer add someone who joined the group after the lock', async () => {
    const c = await calledOff();
    await joinTournament(db, 'p5', { inviteCode: c.inviteCode }, u());
    await roundRef(c).collection('groups').doc(c.a).update({ playerIds: ['p1', 'p2', 'p5'] });
    await fix(c, 'org', 'p5', true);
    expect((await game(c, c.a))!.members).toEqual(['p1', 'p2', 'p5']);
    // p5 has no score, so no entry is owed yet and the game is still only p1 in.
    await score(c, 'p5', 1, 3);
    const r = (await result(c, c.a))!;
    expect(r.status).not.toBe('calledOff');
    expect(r.holes[0]).toMatchObject({ hole: 1, status: 'won', winnerId: 'p5' });
  });
});
