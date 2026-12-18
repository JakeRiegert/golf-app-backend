import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { assignTournamentPlayer } from '../src/assignment';
import { setGroups } from '../src/groups';
import { setMyHandicap } from '../src/handicap';
import { joinTournament } from '../src/roster';
import { cancelRound, correctScore, endRound, markIncomplete, setPlayingHandicap } from '../src/roundEnd';
import { setRoundPlayers } from '../src/roundPlayers';
import { createRound, deleteRound } from '../src/rounds';
import { startRound } from '../src/roundStart';
import { setRoundSkins, setSkinsEntry } from '../src/skins';
import { markSkinsPayment, setSkinsMoneyVisibility, undoSkinsPayment } from '../src/skinsBoard';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { createTournament } from '../src/tournaments';
import { assignCoAdmin } from '../src/tournamentAdmin';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Field skins from setup to money: settings, opting in, the lock, who wins, the pot, corrections and cancelling.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-skins' }, 'skins-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();

// A nine-hole round, par 4 everywhere, stroke index equal to the hole number.
const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = {
  name: 'C',
  holes,
  tees: [
    { id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } },
    { id: 'gold', name: 'Gold', yards, men: { rating: 82, slope: 113 } },
  ],
};

// org organizes (and can play); p1..p4 have handicaps 0, 0, none and 18 (nine strokes over nine holes).
async function setup(opts: { groups?: string[][] | null } = {}) {
  const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-15' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  await setMyHandicap(db, 'p1', { tournamentId: t.id, handicap: 0 }, u());
  await setMyHandicap(db, 'p2', { tournamentId: t.id, handicap: 0 }, u());
  await setMyHandicap(db, 'p4', { tournamentId: t.id, handicap: 18 }, u());
  const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 9, course: course as never }, u());
  const groups = opts.groups === undefined ? [['p1', 'p2'], ['p3', 'p4']] : opts.groups;
  let groupOf: Record<string, string> = {};
  if (groups) {
    const set = await setGroups(db, 'org', { tournamentId: t.id, roundId: round.id, groups: groups.map((playerIds) => ({ playerIds })) as never }, u());
    groupOf = Object.fromEntries(set.groups.flatMap((g, i) => groups[i].map((p) => [p, g.id])));
  }
  return { tid: t.id, rid: round.id, groupOf, inviteCode: t.inviteCode };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const tournamentRef = (c: Ctx) => db.collection('tournaments').doc(c.tid);
const roundRef = (c: Ctx) => tournamentRef(c).collection('rounds').doc(c.rid);
const roundDoc = async (c: Ctx) => (await roundRef(c).get()).data()!;
const fieldDoc = async (c: Ctx) => (await roundRef(c).collection('skins').doc('field').get()).data();
const moneyDoc = async (c: Ctx) => (await roundRef(c).collection('skins').doc('fieldMoney').get()).data();
const events = async (c: Ctx, type: string) => (await tournamentRef(c).collection('activity').where('type', '==', type).get()).docs.map((d) => d.data());
const nets = async (c: Ctx) => Object.fromEntries(Object.entries((await moneyDoc(c))!.balances as Record<string, { net: number }>).map(([k, v]) => [k, v.net]));

const skins = (c: Ctx, over: Record<string, unknown> = {}) =>
  setRoundSkins(db, 'org', { tournamentId: c.tid, roundId: c.rid, enabled: true, participation: 'choose', entry: 10, scoring: 'gross', acknowledged: true, ...over }, u());
const answer = (c: Ctx, uid: string, isIn: boolean, playerId?: string, nowMs?: () => number) =>
  setSkinsEntry(db, uid, { tournamentId: c.tid, roundId: c.rid, in: isIn, ...(playerId ? { playerId } : {}) }, u(), nowMs);
const everyoneIn = async (c: Ctx, players = ['p1', 'p2', 'p3', 'p4']) => {
  for (const p of players) await answer(c, p, true);
};
const start = (c: Ctx, skinsAnswers?: Record<string, boolean>) =>
  startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid, skinsAnswers }, u());

let clock = 0;
// One score through the inbox, followed by the rebuild the trigger does.
async function score(c: Ctx, playerId: string, hole: number, strokes: number, opts: { kind?: string; clientTime?: number } = {}) {
  const clientTime = opts.clientTime ?? Date.now() + ++clock;
  const id = `${playerId}_${hole}_${clientTime}`;
  await roundRef(c).collection('submissions').doc(id).set({ playerId, hole, strokes, kind: opts.kind ?? 'played', groupId: c.groupOf[playerId], enteredBy: playerId, clientTime });
  const result = await processSubmission(db, c.tid, c.rid, id, u());
  await recomputeStandings(db, c.tid, c.rid, u());
  return result;
}
// Scores for one hole, in the order p1, p2, p3, p4 (null: none yet).
async function hole(c: Ctx, n: number, strokes: (number | null)[]) {
  for (const [i, s] of strokes.entries()) if (s !== null) await score(c, `p${i + 1}`, n, s);
}

describe('setting up skins on a round', () => {
  it('stores the terms on the round and the money apart from it, and tells everyone', async () => {
    const c = await setup();
    const view = await skins(c);
    expect(view).toMatchObject({ enabled: true, participation: 'choose', unanswered: 'out', scoring: 'gross', entry: 10 });
    const round = await roundDoc(c);
    expect(round.skins).toEqual({ enabled: true, participation: 'choose', unanswered: 'out', scoring: 'gross', grossBreaksTie: false, carryOver: false });
    expect(JSON.stringify(round)).not.toContain('entryCents');
    expect((await roundRef(c).collection('private').doc('skins').get()).data()!.entryCents).toBe(1000);
    const [event] = await events(c, 'skins_settings_changed');
    expect(event).toMatchObject({ level: 'all', data: { entry: 10, enabled: true } });
  });

  it('defaults to net for a net round and to leaving the unanswered out', async () => {
    const c = await setup();
    const view = await skins(c, { scoring: undefined });
    expect(view).toMatchObject({ scoring: 'net', unanswered: 'out' });
  });

  it('needs the "I understand" for players choose, an entry, and an admin', async () => {
    const c = await setup();
    await expect(skins(c, { acknowledged: false })).rejects.toMatchObject({ code: 'failed-precondition' });
    await expect(skins(c, { entry: undefined })).rejects.toMatchObject({ code: 'invalid-argument' });
    for (const entry of [0, -5, 1.005, 10001, '10']) await expect(skins(c, { entry })).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(setRoundSkins(db, 'p1', { tournamentId: c.tid, roundId: c.rid, enabled: true, entry: 10, acknowledged: true }, u())).rejects.toMatchObject({
      code: 'permission-denied',
    });
    // Mandatory skins need no tick.
    await skins(c, { participation: 'everyone', acknowledged: false });
  });

  it('clears everyone\'s answer when the terms change, but not when only the OUT or IN choice does', async () => {
    const c = await setup();
    await skins(c);
    await answer(c, 'p1', true);
    expect((await skins(c, { unanswered: 'in' })).answersCleared).toBe(0);
    expect((await skins(c)).answersCleared).toBe(0);
    expect((await skins(c, { entry: 20 })).answersCleared).toBe(1);
    expect((await roundRef(c).collection('skinsEntries').get()).size).toBe(0);
    await answer(c, 'p1', true);
    expect((await skins(c, { entry: 20, scoring: 'net' })).answersCleared).toBe(1);
  });

  it('is fixed once the round starts, and turning it off removes the money settings', async () => {
    const c = await setup();
    await skins(c);
    await setRoundSkins(db, 'org', { tournamentId: c.tid, roundId: c.rid, enabled: false }, u());
    expect((await roundDoc(c)).skins.enabled).toBe(false);
    expect((await roundRef(c).collection('private').doc('skins').get()).exists).toBe(false);
    await start(c);
    await expect(skins(c)).rejects.toMatchObject({ code: 'failed-precondition' });
  });

  it('goes with a deleted round', async () => {
    const c = await setup();
    await skins(c);
    await answer(c, 'p1', true);
    await deleteRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    expect((await roundRef(c).collection('skinsEntries').get()).size).toBe(0);
    expect((await roundRef(c).collection('private').get()).size).toBe(0);
  });
});

describe('getting in', () => {
  it('lets a player answer and change their mind before the start, never after', async () => {
    const c = await setup();
    await skins(c);
    await answer(c, 'p1', true);
    await answer(c, 'p1', false);
    expect((await roundRef(c).collection('skinsEntries').doc('p1').get()).data()).toMatchObject({ in: false, byAdmin: false });
    await start(c, { p1: false, p2: false, p3: false, p4: false });
    await expect(answer(c, 'p1', true)).rejects.toMatchObject({ code: 'failed-precondition' });
    await expect(answer(c, 'org', true, 'p1')).rejects.toMatchObject({ code: 'failed-precondition' });
  });

  it("lets the organizer answer for someone, which the player cannot override", async () => {
    const c = await setup();
    await skins(c);
    await expect(answer(c, 'p1', true, 'p2')).rejects.toMatchObject({ code: 'permission-denied' });
    await answer(c, 'org', true, 'p2');
    await expect(answer(c, 'p2', false)).rejects.toMatchObject({ code: 'failed-precondition' });
    const [event] = await events(c, 'skins_entry_set');
    expect(event).toMatchObject({ level: 'affected', targetPlayerId: 'p2', data: { in: true } });
    await answer(c, 'org', false, 'p2'); // the organizer can still change it
  });

  it('refuses strangers, rounds without skins, and mandatory rounds', async () => {
    const c = await setup();
    await expect(answer(c, 'p1', true)).rejects.toMatchObject({ code: 'failed-precondition' });
    await skins(c);
    await expect(answer(c, 'stranger', true)).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(answer(c, 'org', true, 'nobody')).rejects.toMatchObject({ code: 'not-found' });
    await skins(c, { participation: 'everyone' });
    await expect(answer(c, 'p1', false)).rejects.toMatchObject({ code: 'failed-precondition' });
  });
});

describe('the Start button', () => {
  it('will not start with anyone unanswered, and takes the organizer\'s answers', async () => {
    const c = await setup();
    await skins(c);
    await answer(c, 'p1', true);
    await expect(start(c)).rejects.toMatchObject({ code: 'failed-precondition', details: { skinsUnanswered: ['p2', 'p3', 'p4'] } });
    expect((await roundDoc(c)).status).toBe('scheduled');
    await expect(start(c, { p2: true, p3: true })).rejects.toMatchObject({ details: { skinsUnanswered: ['p4'] } });
    await start(c, { p2: true, p3: false, p4: false });
    const round = await roundDoc(c);
    expect(round).toMatchObject({ status: 'live', skinsField: ['p1', 'p2', 'p3', 'p4'], skinsIndexes: { p1: 0, p2: 0, p4: 18 } });
    expect(typeof round.skinsLockAt).toBe('number');
    expect((await roundRef(c).collection('skinsEntries').doc('p2').get()).data()).toMatchObject({ in: true, byAdmin: true });
  });

  it('asks only the players in a group, and everyone on the roster when there are no groups', async () => {
    const some = await setup({ groups: [['p1', 'p2']] });
    await skins(some);
    await expect(start(some)).rejects.toMatchObject({ details: { skinsUnanswered: ['p1', 'p2'] } });
    const none = await setup({ groups: null });
    await skins(none);
    await expect(start(none)).rejects.toMatchObject({ details: { skinsUnanswered: ['org', 'p1', 'p2', 'p3', 'p4'] } });
  });

  it('asks nothing when skins are mandatory or off', async () => {
    const c = await setup();
    await skins(c, { participation: 'everyone' });
    await expect(start(c)).resolves.toMatchObject({ alreadyLive: false });
  });
});

describe('winning and paying out', () => {
  it('settles holes as scores arrive, splits the pot, and finishes when the round ends', async () => {
    const c = await setup();
    await skins(c);
    await everyoneIn(c);
    await start(c);

    await hole(c, 1, [3, 4, null, null]);
    let field = (await fieldDoc(c))!;
    expect(field.holes[0]).toMatchObject({ status: 'open', leaders: ['p1'], waitingOn: 2 });
    expect(field).toMatchObject({ status: 'provisional', totalSkins: 0 });

    await hole(c, 1, [null, null, 4, 5]);
    field = (await fieldDoc(c))!;
    expect(field.holes[0]).toMatchObject({ status: 'won', winnerId: 'p1' });
    expect((await moneyDoc(c))!).toMatchObject({ entryCents: 1000, potCents: 4000, perSkinCents: 4000 });
    expect(await nets(c)).toEqual({ p1: 3000, p2: -1000, p3: -1000, p4: -1000 });

    await hole(c, 2, [4, 3, 4, 4]);
    for (let n = 3; n <= 9; n++) await hole(c, n, [4, 4, 4, 4]);
    expect(await nets(c)).toEqual({ p1: 1000, p2: 1000, p3: -1000, p4: -1000 });

    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    field = (await fieldDoc(c))!;
    expect(field).toMatchObject({ status: 'final', totalSkins: 2, won: { p1: 1, p2: 1 } });
    expect(field.holes.slice(2).every((h: { status: string }) => h.status === 'tied')).toBe(true);
  });

  it('uses the strokes from the start in a net game', async () => {
    const c = await setup();
    await skins(c, { scoring: 'net' });
    await everyoneIn(c);
    await start(c);
    // p4 gets one stroke a hole, so a 4 is a net 3.
    await hole(c, 1, [4, 4, 5, 4]);
    expect((await fieldDoc(c))!.holes[0]).toMatchObject({ status: 'won', winnerId: 'p4', score: 3 });
  });

  it('counts only those who are in, and only once they have a score', async () => {
    const c = await setup();
    await skins(c);
    await answer(c, 'p1', true);
    await answer(c, 'p2', true);
    await answer(c, 'p3', true);
    await answer(c, 'p4', false);
    await start(c);
    await hole(c, 1, [4, 5, null, 2]); // p4 is out, so their 2 wins nothing
    expect((await fieldDoc(c))!.holes[0]).toMatchObject({ status: 'open', leaders: ['p1'], waitingOn: 1 });
    await markIncomplete(db, 'org', { tournamentId: c.tid, roundId: c.rid, playerId: 'p3' }, u()); // p3 never showed
    expect((await fieldDoc(c))!.holes[0]).toMatchObject({ status: 'won', winnerId: 'p1' });
    const money = (await moneyDoc(c))!;
    expect(money.potCents).toBe(2000);
    expect(Object.keys(money.balances).sort()).toEqual(['p1', 'p2']);
    expect(money.entrants.p3).toMatchObject({ in: true, counted: false });
    expect(money.entrants.p4).toMatchObject({ in: false, counted: false });
  });

  it('keeps the skins of someone who leaves early and their entry in the pot', async () => {
    const c = await setup();
    await skins(c);
    await everyoneIn(c);
    await start(c);
    await hole(c, 1, [2, 4, 4, 4]);
    await hole(c, 2, [null, 3, 4, 4]);
    expect((await fieldDoc(c))!.holes[1]).toMatchObject({ status: 'open', waitingOn: 1 });
    await markIncomplete(db, 'org', { tournamentId: c.tid, roundId: c.rid, playerId: 'p1' }, u());
    expect((await fieldDoc(c))!.holes[1]).toMatchObject({ status: 'won', winnerId: 'p2' });
    expect(await nets(c)).toEqual({ p1: 1000, p2: 1000, p3: -1000, p4: -1000 });
  });

  it('plays only the holes every group got to when a whole group is cut short', async () => {
    const c = await setup();
    await skins(c);
    await everyoneIn(c);
    await start(c);
    await hole(c, 1, [3, 4, 4, 4]);
    // The first group gets further; the second is stopped after hole 1.
    await hole(c, 2, [3, 4, null, null]);
    expect((await fieldDoc(c))!.holes[1]).toMatchObject({ status: 'open', waitingOn: 2 });
    await markIncomplete(db, 'org', { tournamentId: c.tid, roundId: c.rid, playerId: 'p3' }, u());
    await markIncomplete(db, 'org', { tournamentId: c.tid, roundId: c.rid, playerId: 'p4' }, u());
    const field = (await fieldDoc(c))!;
    expect(field.holes[1]).toMatchObject({ status: 'none', cutShort: true });
    expect(field).toMatchObject({ totalSkins: 1, won: { p1: 1 } });
    // The whole pot goes to the one hole everyone played.
    expect(await nets(c)).toEqual({ p1: 3000, p2: -1000, p3: -1000, p4: -1000 });
  });

  it('returns every entry when the round ends before every group played any hole in common', async () => {
    const c = await setup();
    await skins(c);
    await everyoneIn(c);
    await start(c);
    await hole(c, 1, [3, 4, null, null]);
    await hole(c, 2, [null, null, 3, 4]);
    for (const p of ['p1', 'p2', 'p3', 'p4']) await markIncomplete(db, 'org', { tournamentId: c.tid, roundId: c.rid, playerId: p }, u());
    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    expect((await fieldDoc(c))!).toMatchObject({ status: 'final', totalSkins: 0 });
    expect(await nets(c)).toEqual({ p1: 0, p2: 0, p3: 0, p4: 0 });
  });

  it('never lets a pickup win', async () => {
    const c = await setup();
    await skins(c);
    await everyoneIn(c);
    await start(c);
    await score(c, 'p1', 1, 1, { kind: 'pickup' });
    await hole(c, 1, [null, 5, 6, 6]);
    expect((await fieldDoc(c))!.holes[0]).toMatchObject({ status: 'won', winnerId: 'p2' });
  });

  it('returns every entry when the round is cancelled', async () => {
    const c = await setup();
    await skins(c);
    await everyoneIn(c);
    await start(c);
    await hole(c, 1, [3, 4, 4, 4]);
    await cancelRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    expect((await fieldDoc(c))!.status).toBe('cancelled');
    expect(await nets(c)).toEqual({ p1: 0, p2: 0, p3: 0, p4: 0 });
  });

  it('writes nothing for a round without skins', async () => {
    const c = await setup();
    await start(c);
    await hole(c, 1, [3, 4, 4, 4]);
    expect(await fieldDoc(c)).toBeUndefined();
    expect(await moneyDoc(c)).toBeUndefined();
  });
});

describe('the lock', () => {
  it('starts from the first score when nobody presses Start, with the unanswered left out', async () => {
    const c = await setup();
    await skins(c);
    await answer(c, 'p1', true);
    await answer(c, 'p2', true);
    const typed = Date.now() + 1;
    await score(c, 'p1', 1, 4, { clientTime: typed });
    expect((await roundDoc(c)).skinsLockAt).toBeLessThanOrEqual(Date.now());
    await hole(c, 1, [null, 5, 3, 3]);
    expect((await fieldDoc(c))!.holes[0]).toMatchObject({ status: 'won', winnerId: 'p1' });
    expect((await moneyDoc(c))!.entrants.p3).toMatchObject({ in: false, source: 'default' });
  });

  it('or left in, when the organizer chose IN', async () => {
    const c = await setup();
    await skins(c, { unanswered: 'in' });
    await answer(c, 'p4', false);
    await hole(c, 1, [4, 5, 3, 2]);
    expect((await fieldDoc(c))!.holes[0]).toMatchObject({ status: 'won', winnerId: 'p3' });
    expect((await moneyDoc(c))!.potCents).toBe(3000);
  });

  it('moves back to when an older score was typed, undoing what a player changed since, and tells them', async () => {
    const c = await setup();
    await skins(c);
    const hourAgo = Date.now() - 3_600_000;
    await answer(c, 'p1', true, undefined, () => hourAgo - 1000);
    await answer(c, 'p2', false, undefined, () => hourAgo - 1000);
    // p2 opts in after scores were already typed on a phone with no signal.
    await answer(c, 'p2', true, undefined, () => hourAgo + 60_000);
    await start(c, { p3: false, p4: false });
    expect((await moneyDoc(c))).toBeUndefined();
    await score(c, 'p1', 1, 4, { clientTime: hourAgo });
    expect((await roundDoc(c)).skinsLockAt).toBe(hourAgo);
    expect((await moneyDoc(c))!.entrants.p2).toMatchObject({ in: false });
    const [event] = await events(c, 'skins_answer_voided');
    expect(event).toMatchObject({ level: 'affected', targetPlayerId: 'p2', data: { in: false } });
    // The organizer's Start-screen answers stand.
    expect((await moneyDoc(c))!.entrants.p3).toMatchObject({ in: false, source: 'admin' });
  });

  it('also tells a player whose late answer is undone when that old score starts the round', async () => {
    const c = await setup();
    await skins(c);
    const hourAgo = Date.now() - 3_600_000;
    await answer(c, 'p1', true, undefined, () => hourAgo - 1000);
    await answer(c, 'p2', true, undefined, () => hourAgo + 60_000);
    await score(c, 'p1', 1, 4, { clientTime: hourAgo });
    expect((await moneyDoc(c))!.entrants.p2).toMatchObject({ in: false });
    expect(await events(c, 'skins_answer_voided')).toHaveLength(1);
  });

  it('keeps out someone who joins after play starts in a choose game', async () => {
    const c = await setup({ groups: null });
    await skins(c, { unanswered: 'in' });
    await start(c, { org: false, p1: true, p2: true, p3: true, p4: true });
    await joinTournament(db, 'late', { inviteCode: c.inviteCode }, u());
    const g = await setGroups(db, 'org', { tournamentId: c.tid, roundId: c.rid, groups: [{ playerIds: ['p1', 'p2', 'p3', 'p4'] }, { playerIds: ['late'] }] as never }, u());
    c.groupOf = { p1: g.groups[0].id, p2: g.groups[0].id, p3: g.groups[0].id, p4: g.groups[0].id, late: g.groups[1].id };
    await hole(c, 1, [4, 5, 5, 5]);
    await score(c, 'late', 1, 2);
    expect((await fieldDoc(c))!.holes[0]).toMatchObject({ winnerId: 'p1' });
    expect((await moneyDoc(c))!.entrants.late).toMatchObject({ in: false, counted: false });
  });
});

describe('handicaps and tees', () => {
  it('ignores a later handicap change and keeps the tee from the first score', async () => {
    const c = await setup();
    await skins(c, { scoring: 'net' });
    await everyoneIn(c);
    await start(c);
    await hole(c, 1, [4, 4, 5, 4]);
    expect((await fieldDoc(c))!.holes[0]).toMatchObject({ status: 'won', winnerId: 'p4' });
    await setPlayingHandicap(db, 'org', { tournamentId: c.tid, roundId: c.rid, playerId: 'p4', handicap: 0, reason: 'Wrong index' }, u());
    // A player cannot switch tees once they have scored; if the organizer changes one to a tee worth ten more strokes,
    // skins still use the tee from the first score.
    await setRoundPlayers(db, 'org', { tournamentId: c.tid, roundId: c.rid, players: [{ playerId: 'p1', teeId: 'gold', table: 'men' }] } as never, u());
    await hole(c, 2, [4, 4, 5, 4]);
    expect((await fieldDoc(c))!.holes[0]).toMatchObject({ winnerId: 'p4' });
    expect((await fieldDoc(c))!.holes[1]).toMatchObject({ status: 'won', winnerId: 'p4', score: 3 });
    expect((await moneyDoc(c))!.handicaps.p1).toMatchObject({ teeId: 'blue', playing: 0 });
  });

  it('never lets an organizer change their own handicap once play has started', async () => {
    const c = await setup();
    // Before the start the organizer can set their own.
    await assignTournamentPlayer(db, 'org', { tournamentId: c.tid, playerId: 'org', handicap: 8 }, u());
    await start(c);
    await expect(
      assignTournamentPlayer(db, 'org', { tournamentId: c.tid, playerId: 'org', handicap: 18 }, u()),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(
      setPlayingHandicap(db, 'org', { tournamentId: c.tid, roundId: c.rid, playerId: 'org', handicap: 18, reason: 'x' }, u()),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    // Someone else's is fine.
    await assignTournamentPlayer(db, 'org', { tournamentId: c.tid, playerId: 'p1', handicap: 3 }, u());
  });
});

describe('corrections', () => {
  async function played() {
    const c = await setup();
    await skins(c);
    await everyoneIn(c);
    await start(c);
    await hole(c, 1, [3, 4, 4, 4]);
    for (let n = 2; n <= 9; n++) await hole(c, n, [4, 4, 4, 4]);
    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    return c;
  }

  it('says what a correction moved', async () => {
    const c = await played();
    await correctScore(db, 'org', { tournamentId: c.tid, roundId: c.rid, playerId: 'p2', hole: 1, strokes: 2, reason: 'Marked the wrong hole' }, u());
    const [event] = await events(c, 'score_corrected');
    expect(event.data.skins).toEqual({ holes: [{ hole: 1, from: 'p1', to: 'p2' }], money: { p1: -4000, p2: 4000 } });
    expect((await fieldDoc(c))!.won).toEqual({ p2: 1 });
    expect(await nets(c)).toEqual({ p1: -1000, p2: 3000, p3: -1000, p4: -1000 });
  });

  it('leaves the skins part out when nothing moved', async () => {
    const c = await played();
    await correctScore(db, 'org', { tournamentId: c.tid, roundId: c.rid, playerId: 'p2', hole: 1, strokes: 5, reason: 'Recount' }, u());
    const [event] = await events(c, 'score_corrected');
    expect(event.data.skins).toBeUndefined();
  });

  it('puts an organizer who changes their own score on blast', async () => {
    const c = await setup({ groups: [['p1', 'p2'], ['p3', 'p4']] });
    await assignCoAdmin(db, 'org', { tournamentId: c.tid, playerId: 'p2' }, u());
    await skins(c);
    await everyoneIn(c);
    await start(c);
    await hole(c, 1, [3, 4, 4, 4]);
    const own = { tournamentId: c.tid, roundId: c.rid, playerId: 'p2', hole: 1, strokes: 2 };
    await expect(correctScore(db, 'p2', own, u())).rejects.toMatchObject({ code: 'invalid-argument' }); // reason required
    await correctScore(db, 'p2', { ...own, reason: 'Marked the wrong hole' }, u());
    const [event] = await events(c, 'own_score_corrected');
    expect(event).toMatchObject({
      level: 'all',
      category: 'essentials',
      actorId: 'p2',
      targetPlayerId: 'p2',
      data: { flagged: true, reason: 'Marked the wrong hole', skins: { money: { p1: -4000, p2: 4000 } } },
    });
    expect(await events(c, 'score_corrected')).toHaveLength(0);
  });
});

describe('the tie switches', () => {
  it('start off, are stored with the terms, and low gross only exists in a net game', async () => {
    const c = await setup();
    expect(await skins(c)).toMatchObject({ grossBreaksTie: false, carryOver: false });
    expect((await roundDoc(c)).skins).toEqual({ enabled: true, participation: 'choose', unanswered: 'out', scoring: 'gross', grossBreaksTie: false, carryOver: false });
    // Asking for low gross in a gross game leaves it off.
    expect(await skins(c, { grossBreaksTie: true, carryOver: true })).toMatchObject({ scoring: 'gross', grossBreaksTie: false, carryOver: true });
    expect(await skins(c, { scoring: 'net', grossBreaksTie: true, carryOver: true })).toMatchObject({ scoring: 'net', grossBreaksTie: true, carryOver: true });
    expect((await roundDoc(c)).skins).toMatchObject({ grossBreaksTie: true, carryOver: true });
    await expect(skins(c, { carryOver: 'yes' })).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(skins(c, { scoring: 'net', grossBreaksTie: 1 })).rejects.toMatchObject({ code: 'invalid-argument' });
  });

  it('keeps them when other terms are changed without mentioning them', async () => {
    const c = await setup();
    await skins(c, { scoring: 'net', grossBreaksTie: true, carryOver: true });
    expect(await skins(c, { scoring: 'net', grossBreaksTie: undefined, carryOver: undefined, entry: 20 })).toMatchObject({ grossBreaksTie: true, carryOver: true, entry: 20 });
  });

  it('clear everyone\'s answer when a switch changes, because it changes what they agreed to', async () => {
    const c = await setup();
    await skins(c);
    await answer(c, 'p1', true);
    await answer(c, 'p2', true);
    expect((await skins(c, { carryOver: true })).answersCleared).toBe(2);
    await answer(c, 'p1', true);
    expect((await skins(c, { carryOver: true })).answersCleared).toBe(0);
    expect((await skins(c, { carryOver: false })).answersCleared).toBe(1);
  });

  it('are fixed once the round starts', async () => {
    const c = await setup();
    await skins(c);
    await everyoneIn(c);
    await start(c);
    await expect(skins(c, { carryOver: true })).rejects.toMatchObject({ code: 'failed-precondition' });
  });

  it('let low gross settle a tie on the net score, and say so on the hole', async () => {
    const c = await setup();
    await skins(c, { scoring: 'net', grossBreaksTie: true });
    await everyoneIn(c);
    await start(c);
    // p1 (no strokes) shoots 4 and p4 (a stroke a hole) shoots 5: both net 4. p1 has the lower gross.
    await hole(c, 1, [4, 5, 6, 5]);
    const field = (await fieldDoc(c))!;
    expect(field).toMatchObject({ scoring: 'net', grossBreaksTie: true, carryOver: false });
    expect(field.holes[0]).toMatchObject({ status: 'won', winnerId: 'p1', score: 4, skins: 1, grossBreak: true });
  });

  it('carry a tied hole into the next one and pay the winner for both', async () => {
    const c = await setup();
    await skins(c, { carryOver: true });
    await everyoneIn(c);
    await start(c);
    await hole(c, 1, [4, 4, 4, 4]);
    await hole(c, 2, [4, 4, 5, 6]);
    // Hole 1 tied and carried, hole 2 tied and carried; hole 3 has a lone low and holds all three.
    let field = (await fieldDoc(c))!;
    expect(field.holes[0]).toMatchObject({ status: 'tied', carries: true });
    expect(field.holes[1]).toMatchObject({ status: 'tied', carries: true });
    await hole(c, 3, [3, 4, 4, 4]);
    field = (await fieldDoc(c))!;
    expect(field.holes[2]).toMatchObject({ status: 'won', winnerId: 'p1', skins: 3 });
    expect(field).toMatchObject({ totalSkins: 3, won: { p1: 3 }, carryOut: 0 });
    // Pot $40, three skins won by p1: they take it all, the others lose their entry.
    expect(await nets(c)).toEqual({ p1: 3000, p2: -1000, p3: -1000, p4: -1000 });
  });

  it('make a later hole wait for an earlier one, then settle when it is in', async () => {
    const c = await setup();
    await skins(c, { carryOver: true });
    await everyoneIn(c);
    await start(c);
    await hole(c, 1, [4, 4, 4, null]);
    await hole(c, 2, [3, 4, 4, 4]);
    let field = (await fieldDoc(c))!;
    expect(field.holes[0]).toMatchObject({ status: 'open', waitingOn: 1 });
    expect(field.holes[1]).toMatchObject({ status: 'open', waitingOn: 0, waitingForEarlier: true });
    await score(c, 'p4', 1, 4);
    field = (await fieldDoc(c))!;
    expect(field.holes[0]).toMatchObject({ status: 'tied', carries: true });
    expect(field.holes[1]).toMatchObject({ status: 'won', winnerId: 'p1', skins: 2 });
  });

  it('let a carry die at the end of the round, paying only the skins that were won', async () => {
    const c = await setup();
    await skins(c, { carryOver: true });
    await everyoneIn(c);
    await start(c);
    await hole(c, 1, [3, 4, 4, 4]);
    for (let n = 2; n <= 9; n++) await hole(c, n, [4, 4, 4, 4]);
    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    expect(await fieldDoc(c)).toMatchObject({ status: 'final', totalSkins: 1, won: { p1: 1 }, carryOut: 8 });
    expect(await nets(c)).toEqual({ p1: 3000, p2: -1000, p3: -1000, p4: -1000 });
  });
});

describe('settling up', () => {
  const board = async (c: Ctx) => (await tournamentRef(c).collection('skinsBoard').doc('current').get()).data();
  const owes = (b: { transfers: { fromId: string; toId: string; cents: number }[] } | undefined) =>
    b!.transfers.map((t) => `${t.fromId}>${t.toId}:${t.cents}`).sort();
  const pay = (c: Ctx, uid: string, fromId: string, toId: string, cents?: number) =>
    markSkinsPayment(db, uid, { tournamentId: c.tid, fromId, toId, ...(cents === undefined ? {} : { cents }) }, u());

  // One ended round: p1 won the only skin, the pot of $40 is theirs.
  async function oneRound() {
    const c = await setup();
    await skins(c);
    await everyoneIn(c);
    await start(c);
    await hole(c, 1, [3, 4, 4, 4]);
    for (let n = 2; n <= 9; n++) await hole(c, n, [4, 4, 4, 4]);
    return c;
  }

  // A second round for the same four players (ended, with p2 winning the only skin).
  async function secondRound(c: Ctx): Promise<Ctx> {
    const round = await createRound(db, 'org', { tournamentId: c.tid, date: '2026-11-15', holesPlanned: 9, course: course as never }, u());
    const set = await setGroups(db, 'org', { tournamentId: c.tid, roundId: round.id, groups: [{ playerIds: ['p1', 'p2'] }, { playerIds: ['p3', 'p4'] }] as never }, u());
    const groupOf = Object.fromEntries(set.groups.flatMap((g, i) => [['p1', 'p2'], ['p3', 'p4']][i].map((p) => [p, g.id])));
    return { ...c, rid: round.id, groupOf };
  }

  it('shows running balances while play goes on, and lists who would pay whom', async () => {
    const c = await oneRound();
    const b = (await board(c))!;
    expect(b).toMatchObject({ final: false, openRounds: 1 });
    expect(b.players.p1).toMatchObject({ net: 3000, balance: 3000 });
    expect(owes(b)).toEqual(['p2>p1:1000', 'p3>p1:1000', 'p4>p1:1000']);
    expect(b.rounds).toHaveLength(1);
    expect(b.rounds[0]).toMatchObject({ number: 1, status: 'live', potCents: 4000 });
  });

  it('is final once the round has ended, and payments can only be marked then', async () => {
    const c = await oneRound();
    await expect(pay(c, 'p1', 'p2', 'p1')).rejects.toMatchObject({ code: 'failed-precondition' });
    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    expect(await board(c)).toMatchObject({ final: true, openRounds: 0, outstandingCents: 3000 });
  });

  it('lets the person paid, or an organizer, mark a payment received, and nobody else', async () => {
    const c = await oneRound();
    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    await expect(pay(c, 'p2', 'p2', 'p1')).rejects.toMatchObject({ code: 'permission-denied' }); // the payer
    await expect(pay(c, 'stranger', 'p2', 'p1')).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(pay(c, 'org', 'p3', 'p2')).rejects.toMatchObject({ code: 'failed-precondition' }); // not on the list
    await expect(pay(c, 'org', 'p2', 'p1', 1001)).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(pay(c, 'org', 'p2', 'p1', 0)).rejects.toMatchObject({ code: 'invalid-argument' });
    await pay(c, 'p1', 'p2', 'p1');
    await pay(c, 'org', 'p3', 'p1');
    const b = (await board(c))!;
    expect(owes(b)).toEqual(['p4>p1:1000']);
    expect(b).toMatchObject({ outstandingCents: 1000, paidCents: 2000 });
    expect(b.players.p1).toMatchObject({ net: 3000, received: 2000, balance: 1000 });
    expect(b.payments).toHaveLength(2);
    expect(b.payments[1]).toMatchObject({ byAdmin: true, markedBy: 'org' });
    // Marking it twice finds nothing left to pay.
    await expect(pay(c, 'p1', 'p2', 'p1')).rejects.toMatchObject({ code: 'failed-precondition' });
    const received = await events(c, 'skins_payment_received');
    // p1 marked their own payment (one event, for the payer); the organizer marked the second, so the person paid hears of it too.
    expect(received).toHaveLength(3);
    expect(received.find((e) => e.targetPlayerId === 'p2')).toMatchObject({ level: 'affected', actorId: 'p1', data: { cents: 1000, toId: 'p1' } });
    expect(received.filter((e) => e.targetPlayerId === 'p3')).toHaveLength(1);
    expect(received.filter((e) => e.targetPlayerId === 'p1')).toHaveLength(1);
    expect(received.find((e) => e.targetPlayerId === 'p1')).toMatchObject({ level: 'affected', actorId: 'org', data: { fromId: 'p3', toId: 'p1' } });
  });

  it('tells the person paid when an organizer takes a payment back', async () => {
    const c = await oneRound();
    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    const made = await pay(c, 'org', 'p2', 'p1');
    await undoSkinsPayment(db, 'org', { tournamentId: c.tid, paymentId: made.paymentId }, u());
    const undone = await events(c, 'skins_payment_undone');
    expect(undone.map((e) => e.targetPlayerId).sort()).toEqual(['p1', 'p2']);
  });

  it('shows a round as live on the board as soon as it starts, before any score', async () => {
    const c = await setup();
    await skins(c);
    await everyoneIn(c);
    expect((await board(c))!.rounds[0]).toMatchObject({ status: 'scheduled' });
    await start(c);
    expect((await board(c))!.rounds[0]).toMatchObject({ status: 'live' });
  });

  it('takes a part payment and puts a payment back when it is undone', async () => {
    const c = await oneRound();
    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    const part = await pay(c, 'p1', 'p2', 'p1', 400);
    expect(owes((await board(c))!)).toEqual(['p2>p1:600', 'p3>p1:1000', 'p4>p1:1000']);
    await expect(undoSkinsPayment(db, 'p3', { tournamentId: c.tid, paymentId: part.paymentId }, u())).rejects.toMatchObject({ code: 'permission-denied' });
    await undoSkinsPayment(db, 'p1', { tournamentId: c.tid, paymentId: part.paymentId }, u());
    const b = (await board(c))!;
    expect(owes(b)).toEqual(['p2>p1:1000', 'p3>p1:1000', 'p4>p1:1000']);
    expect(b.payments).toEqual([]);
    await expect(undoSkinsPayment(db, 'p1', { tournamentId: c.tid, paymentId: part.paymentId }, u())).rejects.toMatchObject({ code: 'not-found' });
    expect(await events(c, 'skins_payment_undone')).toHaveLength(1);
  });

  it('keeps what was paid when a score is fixed later, and shows the difference as a new payment', async () => {
    const c = await oneRound();
    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    await pay(c, 'p1', 'p2', 'p1');
    await pay(c, 'p1', 'p3', 'p1');
    await pay(c, 'p1', 'p4', 'p1');
    expect((await board(c))!.transfers).toEqual([]);
    // Hole 1 should have been p2's. p1 had been paid $30 it turns out they did not win, and p2 had paid $10, so p1 now owes p2 $40.
    await correctScore(db, 'org', { tournamentId: c.tid, roundId: c.rid, playerId: 'p2', hole: 1, strokes: 2, reason: 'Marked the wrong hole' }, u());
    const b = (await board(c))!;
    expect(b.final).toBe(true);
    expect(b.payments).toHaveLength(3);
    expect(owes(b)).toEqual(['p1>p2:4000']);
  });

  it('adds every round up and needs fewer payments than settling each round', async () => {
    const c = await oneRound();
    await endRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    expect((await board(c))!.final).toBe(true);
    const d = await secondRound(c);
    // A round with skins that has not been played holds the board open.
    await skins(d, { participation: 'everyone' });
    expect(await board(c)).toMatchObject({ final: false, openRounds: 1 });
    await start(d);
    await hole(d, 1, [4, 3, 4, 4]);
    for (let n = 2; n <= 9; n++) await hole(d, n, [4, 4, 4, 4]);
    await endRound(db, 'org', { tournamentId: d.tid, roundId: d.rid }, u());
    const b = (await board(c))!;
    expect(b).toMatchObject({ final: true, openRounds: 0 });
    expect(b.rounds).toHaveLength(2);
    // Round one: p1 +30, others -10. Round two: p2 +30, others -10. Together p1 and p2 are +20, p3 and p4 -20.
    expect(Object.fromEntries(Object.entries(b.players as Record<string, { balance: number }>).map(([k, v]) => [k, v.balance]))).toEqual({
      p1: 2000,
      p2: 2000,
      p3: -2000,
      p4: -2000,
    });
    expect(b.transfers).toHaveLength(2);
    expect(b.outstandingCents).toBe(4000);
  }, 90_000);

  it('counts a cancelled round for nothing, and a deleted round not at all', async () => {
    const c = await oneRound();
    await cancelRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
    expect(await board(c)).toMatchObject({ final: true, transfers: [], outstandingCents: 0 });
    const d = await secondRound(c);
    await skins(d, { participation: 'everyone' });
    expect(await board(c)).toMatchObject({ final: false });
    await deleteRound(db, 'org', { tournamentId: d.tid, roundId: d.rid }, u());
    expect(await board(c)).toMatchObject({ final: true });
  });

  it('lets only an organizer put the money board in front of spectators', async () => {
    const c = await oneRound();
    const input = { tournamentId: c.tid, visible: true };
    await expect(setSkinsMoneyVisibility(db, 'p1', input, u())).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(setSkinsMoneyVisibility(db, 'org', { tournamentId: c.tid, visible: 'yes' }, u())).rejects.toMatchObject({ code: 'invalid-argument' });
    expect((await tournamentRef(c).get()).data()!.skinsMoneyPublic).toBeUndefined();
    await setSkinsMoneyVisibility(db, 'org', input, u());
    expect((await tournamentRef(c).get()).data()!.skinsMoneyPublic).toBe(true);
    expect(await events(c, 'skins_money_visibility_changed')).toHaveLength(1);
    await setSkinsMoneyVisibility(db, 'org', input, u());
    expect(await events(c, 'skins_money_visibility_changed')).toHaveLength(1);
  });
});
