import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setGroups } from '../src/groups';
import { joinTournament } from '../src/roster';
import { endRound } from '../src/roundEnd';
import { startRound } from '../src/roundStart';
import { createRound } from '../src/rounds';
import { rebuildRecap } from '../src/recap';
import { setRoundSkins, setSkinsEntry } from '../src/skins';
import { setTournamentSkins } from '../src/skinsPlan';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Skins for the whole event ("same setup every round"), the same answer for every round, and the skins recap.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-skins-plan' }, 'skins-plan-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };

async function setup(rounds = 3) {
  const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  const ids: string[] = [];
  for (let i = 0; i < rounds; i++) ids.push(await addRound(t.id, `2026-11-${14 + i}`));
  return { tid: t.id, ids };
}

async function addRound(tid: string, date: string): Promise<string> {
  const round = await createRound(db, 'org', { tournamentId: tid, date, holesPlanned: 9, course: course as never }, u());
  await setGroups(db, 'org', { tournamentId: tid, roundId: round.id, groups: [{ playerIds: ['p1', 'p2', 'p3', 'p4'] }] as never }, u());
  return round.id;
}

type Ctx = Awaited<ReturnType<typeof setup>>;
const tournamentRef = (c: Ctx) => db.collection('tournaments').doc(c.tid);
const roundRef = (c: Ctx, rid: string) => tournamentRef(c).collection('rounds').doc(rid);
const skinsOf = async (c: Ctx, rid: string) => (await roundRef(c, rid).get()).data()!.skins;
const entryOf = async (c: Ctx, rid: string) => (await roundRef(c, rid).collection('private').doc('skins').get()).data()?.entryCents ?? null;
const answers = async (c: Ctx, rid: string) =>
  Object.fromEntries((await roundRef(c, rid).collection('skinsEntries').get()).docs.map((d) => [d.id, d.data().in]));
const events = async (c: Ctx, type: string) => (await tournamentRef(c).collection('activity').where('type', '==', type).get()).docs.map((d) => d.data());

const plan = (c: Ctx, over: Record<string, unknown> = {}, uid = 'org') =>
  setTournamentSkins(db, uid, { tournamentId: c.tid, mode: 'same', participation: 'choose', scoring: 'gross', entry: 10, acknowledged: true, ...over }, u());
const answer = (c: Ctx, rid: string, uid: string, isIn: boolean, extra: Record<string, unknown> = {}) =>
  setSkinsEntry(db, uid, { tournamentId: c.tid, roundId: rid, in: isIn, ...extra }, u());

let clock = 0;
async function score(c: Ctx, rid: string, playerId: string, hole: number, strokes: number) {
  const clientTime = Date.now() + ++clock;
  const id = `${playerId}_${hole}_${clientTime}`;
  const groups = await roundRef(c, rid).collection('groups').get();
  const groupId = groups.docs.find((g) => (g.data().playerIds as string[]).includes(playerId))!.id;
  await roundRef(c, rid).collection('submissions').doc(id).set({ playerId, hole, strokes, kind: 'played', groupId, enteredBy: playerId, clientTime });
  await processSubmission(db, c.tid, rid, id, u());
  await recomputeStandings(db, c.tid, rid, u());
}

describe('skins for the whole event', () => {
  it('gives every round that has not started the same setup, and leaves a started round alone', async () => {
    const c = await setup();
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.ids[0] }, u());
    const view = await plan(c);
    expect(view).toMatchObject({ mode: 'same', entry: 10, rounds: 2, answersCleared: 0 });
    expect(view.terms).toEqual({ enabled: true, participation: 'choose', unanswered: 'out', scoring: 'gross', grossBreaksTie: false, carryOver: false });
    expect((await skinsOf(c, c.ids[0])).enabled).toBe(false);
    expect(await entryOf(c, c.ids[0])).toBeNull();
    for (const rid of c.ids.slice(1)) {
      expect(await skinsOf(c, rid)).toEqual(view.terms);
      expect(await entryOf(c, rid)).toBe(1000);
    }
    // Stored on the tournament (the terms) and apart from it (the money).
    const tournament = (await tournamentRef(c).get()).data()!;
    expect(tournament.skinsPlan).toEqual({ mode: 'same', terms: view.terms });
    expect(JSON.stringify(tournament)).not.toContain('entryCents');
    expect((await tournamentRef(c).collection('private').doc('skinsPlan').get()).data()!.entryCents).toBe(1000);
  });

  it('announces it once, not once per round', async () => {
    const c = await setup();
    await plan(c);
    expect(await events(c, 'skins_settings_changed')).toHaveLength(0);
    const [event] = await events(c, 'skins_plan_changed');
    expect(event).toMatchObject({ level: 'all', actorId: 'org', data: { mode: 'same', entry: 10, rounds: 3 } });
    // Setting the same plan again changes nothing and says nothing.
    await plan(c);
    expect(await events(c, 'skins_plan_changed')).toHaveLength(1);
  });

  it('gives a round added later the same setup, entry included', async () => {
    const c = await setup(1);
    await plan(c, { participation: 'everyone', scoring: 'net', carryOver: true, grossBreaksTie: true, entry: 5.5 });
    const rid = await addRound(c.tid, '2026-11-18');
    expect(await skinsOf(c, rid)).toEqual({
      enabled: true,
      participation: 'everyone',
      unanswered: 'out',
      scoring: 'net',
      grossBreaksTie: true,
      carryOver: true,
    });
    expect(await entryOf(c, rid)).toBe(550);
    // The round keeps its own copy: it can still be changed on its own.
    await setRoundSkins(db, 'org', { tournamentId: c.tid, roundId: rid, enabled: true, participation: 'everyone', entry: 20, scoring: 'net' }, u());
    expect(await entryOf(c, rid)).toBe(2000);
  });

  it('puts a round added later on the money board', async () => {
    const c = await setup(1);
    await plan(c, { participation: 'everyone' });
    const rid = await addRound(c.tid, '2026-11-18');
    const board = (await tournamentRef(c).collection('skinsBoard').doc('current').get()).data()!;
    expect(board.rounds.map((r: { roundId: string }) => r.roundId)).toContain(rid);
  });

  it('leaves new rounds without skins when the answer is each round or none', async () => {
    const c = await setup(1);
    for (const mode of ['each', 'none']) {
      await setTournamentSkins(db, 'org', { tournamentId: c.tid, mode }, u());
      const rid = await addRound(c.tid, '2026-11-19');
      expect((await skinsOf(c, rid)).enabled).toBe(false);
      expect((await tournamentRef(c).get()).data()!.skinsPlan).toEqual({ mode });
    }
  });

  it('does not change rounds already set up when the answer becomes each round or none', async () => {
    const c = await setup(2);
    await plan(c);
    await setTournamentSkins(db, 'org', { tournamentId: c.tid, mode: 'none' }, u());
    expect((await skinsOf(c, c.ids[0])).enabled).toBe(true);
    expect((await tournamentRef(c).collection('private').doc('skinsPlan').get()).exists).toBe(false);
  });

  it('clears answers on rounds when the terms change, and only then', async () => {
    const c = await setup(2);
    await plan(c);
    await answer(c, c.ids[0], 'p1', true);
    await answer(c, c.ids[1], 'p2', false);
    expect((await plan(c, { unanswered: 'in' })).answersCleared).toBe(0);
    const view = await plan(c, { entry: 20 });
    expect(view.answersCleared).toBe(2);
    expect(await answers(c, c.ids[0])).toEqual({});
    expect(await entryOf(c, c.ids[1])).toBe(2000);
    expect((await events(c, 'skins_plan_changed')).length).toBeGreaterThanOrEqual(2);
  });

  it('is for the organizer, needs an entry and the "I understand" for players choose', async () => {
    const c = await setup(1);
    await expect(plan(c, {}, 'p1')).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(plan(c, { acknowledged: false })).rejects.toMatchObject({ code: 'failed-precondition' });
    await expect(plan(c, { entry: undefined })).rejects.toMatchObject({ code: 'invalid-argument' });
    for (const entry of [0, -1, 1.005, 10001, '10']) await expect(plan(c, { entry })).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(setTournamentSkins(db, 'org', { tournamentId: c.tid }, u())).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(setTournamentSkins(db, 'org', { tournamentId: c.tid, mode: 'sometimes' }, u())).rejects.toMatchObject({ code: 'invalid-argument' });
    // Nothing above changed anything.
    expect((await skinsOf(c, c.ids[0])).enabled).toBe(false);
    // Mandatory skins need no tick; and a later change keeps the entry when none is given.
    await plan(c, { participation: 'everyone', acknowledged: false });
    expect((await plan(c, { participation: 'everyone', carryOver: true, entry: undefined })).entry).toBe(10);
  });
});

describe('the same answer for every round', () => {
  it('gives the answer on every other round that has not started and where players choose', async () => {
    const c = await setup(4);
    await plan(c);
    // Round 4 is mandatory skins, round 3 has started.
    await setRoundSkins(db, 'org', { tournamentId: c.tid, roundId: c.ids[3], enabled: true, participation: 'everyone', entry: 10, scoring: 'gross' }, u());
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.ids[2], skinsAnswers: { p1: false, p2: false, p3: false, p4: false } }, u());
    const view = await answer(c, c.ids[0], 'p1', true, { allRounds: true });
    expect(view).toMatchObject({ in: true, alsoRounds: [2] });
    expect(await answers(c, c.ids[0])).toEqual({ p1: true });
    expect(await answers(c, c.ids[1])).toEqual({ p1: true });
    expect(await answers(c, c.ids[3])).toEqual({});
    // The started round keeps what the organizer gave it.
    expect(await answers(c, c.ids[2])).toMatchObject({ p1: false });
  });

  it('answers only this round without the tick', async () => {
    const c = await setup(2);
    await plan(c);
    const view = await answer(c, c.ids[0], 'p1', true);
    expect(view.alsoRounds).toBeUndefined();
    expect(await answers(c, c.ids[1])).toEqual({});
  });

  it('can be changed later, round by round, and again for all', async () => {
    const c = await setup(3);
    await plan(c);
    await answer(c, c.ids[0], 'p1', true, { allRounds: true });
    await answer(c, c.ids[1], 'p1', false);
    expect(await answers(c, c.ids[1])).toEqual({ p1: false });
    expect(await answers(c, c.ids[2])).toEqual({ p1: true });
    expect((await answer(c, c.ids[0], 'p1', false, { allRounds: true })).alsoRounds).toEqual([3]);
    expect(await answers(c, c.ids[2])).toEqual({ p1: false });
  });

  it('keeps the organizer\'s answer for you on another round, and still takes your own other answers', async () => {
    const c = await setup(3);
    await plan(c);
    await answer(c, c.ids[1], 'org', false, { playerId: 'p1' });
    const view = await answer(c, c.ids[0], 'p1', true, { allRounds: true });
    expect(view.alsoRounds).toEqual([3]);
    expect(await answers(c, c.ids[1])).toEqual({ p1: false });
  });

  it('applies even when this round already says the same', async () => {
    const c = await setup(2);
    await plan(c);
    await answer(c, c.ids[0], 'p1', true);
    const view = await answer(c, c.ids[0], 'p1', true, { allRounds: true });
    expect(view.alsoRounds).toEqual([2]);
    expect(await answers(c, c.ids[1])).toEqual({ p1: true });
  });

  it('is for your own answer, and a yes or no', async () => {
    const c = await setup(2);
    await plan(c);
    await expect(answer(c, c.ids[0], 'org', true, { playerId: 'p1', allRounds: true })).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(answer(c, c.ids[0], 'p1', true, { allRounds: 'yes' })).rejects.toMatchObject({ code: 'invalid-argument' });
  });
});

describe('the skins recap', () => {
  async function playedRound() {
    const c = await setup(1);
    await plan(c, { participation: 'everyone', carryOver: true });
    const rid = c.ids[0];
    await startRound(db, 'org', { tournamentId: c.tid, roundId: rid }, u());
    // 1: p1 wins. 2: tie, carries. 3: p2 wins two skins. 4..9: everyone ties and washes... carries into nothing.
    const holeScores: number[][] = [[3, 4, 4, 5], [4, 4, 5, 5], [5, 4, 5, 5]];
    for (let n = 4; n <= 9; n++) holeScores.push([4, 4, 4, 4]);
    for (const [i, s] of holeScores.entries()) for (const [j, strokes] of s.entries()) await score(c, rid, `p${j + 1}`, i + 1, strokes);
    await endRound(db, 'org', { tournamentId: c.tid, roundId: rid }, u());
    return { c, rid };
  }
  const recap = async (c: Ctx, rid: string, id: string) => (await roundRef(c, rid).collection('recap').doc(id).get()).data();

  it('is written when the round ends, with who won what and no money', async () => {
    const { c, rid } = await playedRound();
    const skinsRecap = (await recap(c, rid, 'skins'))!;
    expect(skinsRecap).toMatchObject({ game: 'skins', scoring: 'gross', carryOver: true, totalSkins: 3, deadCarry: 6, holesInPlay: 9, carriedHoles: 7, washedHoles: 0 });
    expect(skinsRecap.standings).toEqual([
      { playerId: 'p2', skins: 2 },
      { playerId: 'p1', skins: 1 },
    ]);
    expect(skinsRecap.wins).toEqual([
      { hole: 1, playerId: 'p1', skins: 1, score: 3, grossBreak: false },
      { hole: 3, playerId: 'p2', skins: 2, score: 4, grossBreak: false },
    ]);
    expect(skinsRecap.biggest).toMatchObject({ hole: 3, playerId: 'p2', skins: 2 });
    expect(JSON.stringify(skinsRecap)).not.toContain('Cents');
  });

  it('keeps the money in a document of its own', async () => {
    const { c, rid } = await playedRound();
    const money = (await recap(c, rid, 'skinsMoney'))!;
    expect(money).toMatchObject({ entryCents: 1000, potCents: 4000, perSkinCents: 1333 });
    // 3 skins share $40: $13.33 each, and the spare cent goes to whoever won the first skin.
    expect(money.players).toEqual([
      { playerId: 'p2', skins: 2, paidInCents: 1000, winningsCents: 2666, netCents: 1666 },
      { playerId: 'p1', skins: 1, paidInCents: 1000, winningsCents: 1334, netCents: 334 },
      { playerId: 'p3', skins: 0, paidInCents: 1000, winningsCents: 0, netCents: -1000 },
      { playerId: 'p4', skins: 0, paidInCents: 1000, winningsCents: 0, netCents: -1000 },
    ]);
    const total = money.players.reduce((sum: number, p: { netCents: number }) => sum + p.netCents, 0);
    expect(total).toBe(0);
  });

  it('is rebuilt when a correction changes who won, and survives the stroke-play rebuild', async () => {
    const { c, rid } = await playedRound();
    await rebuildRecap(db, 'org', { tournamentId: c.tid, roundId: rid }, u());
    expect(await recap(c, rid, 'skins')).toBeDefined();
    expect(await recap(c, rid, 'summary')).toBeDefined();
    const before = (await recap(c, rid, 'skins'))!.basisMs;
    await rebuildRecap(db, 'org', { tournamentId: c.tid, roundId: rid }, u());
    expect((await recap(c, rid, 'skins'))!.basisMs).toBe(before);
  });

  it('is not written for a round that has not ended', async () => {
    const c = await setup(1);
    await plan(c, { participation: 'everyone' });
    await startRound(db, 'org', { tournamentId: c.tid, roundId: c.ids[0] }, u());
    for (const [j, s] of [3, 4, 4, 5].entries()) await score(c, c.ids[0], `p${j + 1}`, 1, s);
    expect(await recap(c, c.ids[0], 'skins')).toBeUndefined();
  });
});
