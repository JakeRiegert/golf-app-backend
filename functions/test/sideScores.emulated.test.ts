import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setGroups } from '../src/groups';
import { setRoundMatch } from '../src/matchActions';
import { joinTournament } from '../src/roster';
import { startRound } from '../src/roundStart';
import { correctScore, endRound } from '../src/roundEnd';
import { createRound, updateRound } from '../src/rounds';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// One ball per side (sideScores.ts, sideScoreRules.ts): scramble with shot credits, alternate shot, the side board.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-side-scores' }, 'side-scores-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
// Nine holes: par 4 3 5 4 4 3 5 4 4 = 36, stroke index 1..9.
const pars = [4, 3, 5, 4, 4, 3, 5, 4, 4];
const holes = pars.map((par, i) => ({ par, strokeIndex: i + 1 }));
const yards = pars.map(() => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };
const scramble = [{ formatId: 'scramble', config: { minDrives: 2 } }];
const sidesAB = [{ playerIds: ['p1', 'p2'] }, { playerIds: ['p3', 'p4'] }];

async function setup(handicaps: Record<string, number> = {}) {
  const t = await createTournament(db, 'org', { name: 'Scramble', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  for (const [p, h] of Object.entries(handicaps)) await db.collection('tournaments').doc(t.id).collection('players').doc(p).update({ handicap: h });
  const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 9, course: course as never }, u());
  const { groups } = await setGroups(db, 'org', { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1', 'p2', 'p3', 'p4'] }] } as never, u());
  return { tid: t.id, rid: round.id, gid: groups[0].id };
}
type Ctx = Awaited<ReturnType<typeof setup>>;
const tRef = (c: Ctx) => db.collection('tournaments').doc(c.tid);
const rRef = (c: Ctx) => tRef(c).collection('rounds').doc(c.rid);
const base = (c: Ctx) => ({ tournamentId: c.tid, roundId: c.rid });
const saveSides = (c: Ctx, teamSides: unknown) =>
  setGroups(db, 'org', { ...base(c), groups: [{ id: c.gid, playerIds: ['p1', 'p2', 'p3', 'p4'], teamSides }] } as never, u());

let clock = 0;
async function sideScore(c: Ctx, sideId: string, hole: number, strokes: number, credits?: unknown, extra: Record<string, unknown> = {}) {
  const clientTime = Date.now() + ++clock;
  const id = `${sideId}_${hole}_${clientTime}`;
  await rRef(c)
    .collection('submissions')
    .doc(id)
    .set({ playerId: sideId, side: true, hole, strokes, kind: 'played', groupId: c.gid, enteredBy: 'p1', clientTime, ...(credits ? { credits } : {}), ...extra });
  const result = await processSubmission(db, c.tid, c.rid, id, u());
  await recomputeStandings(db, c.tid, c.rid, u());
  return { id, result };
}
const board = async (c: Ctx) => (await rRef(c).collection('standings').doc('sideScore').get()).data();
type Row = { sideId: string; playerIds: string[]; thru: number; handicap: number; gross: { total: number; toPar: number; rank: number } | null; net: { total: number; rank: number } | null };
const rowOf = (d: FirebaseFirestore.DocumentData | undefined, sideId: string) => (d!.rows as Row[]).find((r) => r.sideId === sideId)!;

async function started(handicaps: Record<string, number> = {}, formats: unknown = scramble) {
  const c = await setup(handicaps);
  await updateRound(db, 'org', { ...base(c), formats } as never, u());
  const saved = await saveSides(c, sidesAB);
  const [s1, s2] = saved.groups[0].teamSides.map((s) => s.id as string);
  await startRound(db, 'org', base(c), u());
  return { c, s1, s2 };
}

describe('the round setting', () => {
  it('is the whole round: no stroke play, Stableford, best ball, match play, skins or team points beside it', async () => {
    const c = await setup();
    await expect(updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'strokePlay' }, { formatId: 'scramble' }] } as never, u())).rejects.toThrow(/one ball per side/);
    await expect(updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'scramble' }, { formatId: 'bestBall' }] } as never, u())).rejects.toThrow(/one team format/);
    await expect(updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'scramble', config: { minDrives: 99 } }] } as never, u())).rejects.toThrow(/minDrives/);
    // Skins and group skins read individual scores, so they cannot sit beside it; match play works on the sides.
    await db.collection('tournaments').doc(c.tid).collection('rounds').doc(c.rid).update({ hasGroupSkins: true });
    await expect(updateRound(db, 'org', { ...base(c), formats: scramble } as never, u())).rejects.toThrow(/turn off this round's group skins/);
    await db.collection('tournaments').doc(c.tid).collection('rounds').doc(c.rid).update({ hasGroupSkins: false });
    const view = await updateRound(db, 'org', { ...base(c), formats: scramble } as never, u());
    expect(view.formats).toEqual([{ formatId: 'scramble', config: expect.objectContaining({ minDrives: 2, credits: true }) }]);
    await expect(setRoundMatch(db, 'org', { ...base(c), enabled: true } as never, u())).resolves.toMatchObject({ enabled: true });
  }, 120000);

  it('alternate shot sides are two partners', async () => {
    const c = await setup();
    await updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'alternateShot', config: { variant: 'double' } }] } as never, u());
    await expect(saveSides(c, [{ playerIds: ['p1', 'p2', 'p3'] }])).rejects.toThrow(/two partners/);
    await saveSides(c, sidesAB);
  }, 120000);
});

describe('a side score', () => {
  it('lands on the side card and on each member card, and ranks the sides', async () => {
    const { c, s1, s2 } = await started();
    const first = await sideScore(c, s1, 1, 4, { drive: 'p1', approach: 'p2', putt: 'p2' });
    expect(first.result).toMatchObject({ result: 'recorded', decision: { outcome: 'accepted' } });
    await sideScore(c, s2, 1, 5);
    const side = (await rRef(c).collection('sideCards').doc(s1).get()).data()!;
    expect(side.holes['1']).toMatchObject({ strokes: 4, credits: { drive: 'p1', approach: 'p2', putt: 'p2' } });
    for (const p of ['p1', 'p2']) expect((await rRef(c).collection('cards').doc(p).get()).data()?.holes['1']).toMatchObject({ strokes: 4 });
    expect((await rRef(c).collection('cards').doc('p3').get()).data()?.holes['1']).toMatchObject({ strokes: 5 });
    const score = (await rRef(c).collection('scores').doc(first.id).get()).data()!;
    expect(score).toMatchObject({ side: true, playerId: s1, memberIds: ['p1', 'p2'], strokes: 4 });
    const d = await board(c);
    expect(d).toMatchObject({ kind: 'scramble', ready: true, provisional: true });
    expect(rowOf(d, s1)).toMatchObject({ thru: 1, playerIds: ['p1', 'p2'], gross: { total: 4, toPar: 0, rank: 1 } });
    expect(rowOf(d, s2).gross).toMatchObject({ total: 5, toPar: 1, rank: 2 });
    // The individual board is not a leaderboard on this round (so the tournament one skips it).
    expect((await rRef(c).collection('standings').doc('strokePlay').get()).data()).toMatchObject({ ready: false, reason: 'sideFormat' });
  }, 120000);

  it('is refused for a side that is not in the group, or in a round that plays something else', async () => {
    const { c, s1 } = await started();
    const bad = await sideScore(c, 'nonesuch', 1, 4);
    expect(bad.result.decision?.outcome).toBe('rejected');
    const sub = (await rRef(c).collection('submissions').doc(bad.id).get()).data()!;
    expect(sub).toMatchObject({ outcome: 'rejected', reasonCode: 'noSide' });
    // A score too high for a hole is refused like any other (par 4 + 2 is the most with no handicap).
    const high = await sideScore(c, s1, 1, 9);
    expect(high.result.decision?.reason).toBe('overMax');
  }, 120000);

  it('works the side handicap out from the players (35% + 15% in a scramble) and gives strokes by stroke index', async () => {
    // 9 holes: course handicap = index / 2 at slope 113 with rating = par. p1 10 -> 5, p2 20 -> 10: 0.35 * 5 + 0.15 * 10 = 3.25 -> 3.
    const { c, s1 } = await started({ p1: 10, p2: 20, p3: 10, p4: 10 });
    await sideScore(c, s1, 1, 5); // hole 1 is the hardest: a stroke, net 4
    await sideScore(c, s1, 9, 4); // the easiest: no stroke
    const d = await board(c);
    const row = rowOf(d, s1);
    expect(row.handicap).toBe(3);
    expect(row.gross).toMatchObject({ total: 9, toPar: 1 });
    expect(row.net).toMatchObject({ total: 8 });
    expect(d?.scratch).toEqual([]);
  }, 120000);

  it('alternate shot: half the two handicaps added together; a player with no handicap is scratch and named', async () => {
    const { c, s1 } = await started({ p1: 10, p2: 14 }, [{ formatId: 'alternateShot' }]);
    await sideScore(c, s1, 1, 5);
    const d = await board(c);
    expect(d).toMatchObject({ kind: 'alternateShot' });
    // (5 + 7) * 50% = 6
    expect(rowOf(d, s1).handicap).toBe(6);
    expect(d?.scratch).toEqual(['p3', 'p4']);
  }, 120000);
});

describe('shot credits and awards', () => {
  it('keeps the credits, hands out the awards and keeps count of minimum drives', async () => {
    const { c, s1 } = await started();
    // Par 4, par 3 (no drive), par 5 (hole 3, an eagle with a drive that reached... 3 strokes), par 4.
    await sideScore(c, s1, 1, 4, { drive: 'p1', approach: 'p2', putt: 'p2' });
    await sideScore(c, s1, 2, 2, { drive: 'p1', approach: 'p2', putt: 'p1' }); // drive dropped on a par 3
    await sideScore(c, s1, 3, 3, { drive: 'p1', approach: 'p2', putt: 'p2' }); // an eagle
    await sideScore(c, s1, 4, 3, { drive: 'p1', droveGreen: true, putt: 'p2' });
    const d = await board(c);
    const set = d!.awards.bySide[s1];
    expect(set.bigStick).toEqual({ playerIds: ['p1'], count: 3 });
    expect(set.seedPlanter).toEqual({ playerIds: ['p2'], count: 3 }); // hole 2 par 3, hole 1, hole 3 (hole 4 went to p1)
    expect(set.putter).toEqual({ playerIds: ['p2'], count: 3 });
    expect(set.mvp.playerIds).toEqual(['p2']);
    expect(d!.awards.stories.map((s: { hole: number }) => s.hole)).toEqual([3, 2, 4]);
    // Minimum 2 drives each: p1 has 3, p2 none with 5 drivable holes left (holes 5 to 9 less the par 3 at 6).
    const drives = d!.drives[s1] as { playerId: string; used: number; needed: number; remaining: number; state: string }[];
    expect(drives.find((x) => x.playerId === 'p2')).toMatchObject({ used: 0, needed: 2, remaining: 4, state: 'ok' });
    // The eagle is in the feed.
    const feed = await tRef(c).collection('activity').where('type', '==', 'side_hole_story').get();
    expect(feed.size).toBe(1);
    expect(feed.docs[0].data().data).toMatchObject({ hole: 3, sideId: s1, strokes: 3, par: 5 });
  }, 120000);

  it('drops credits that name a stranger or more shots than strokes, and keeps the score', async () => {
    const { c, s1 } = await started();
    await sideScore(c, s1, 1, 2, { drive: 'p1', approach: 'p2', putt: 'p2' });
    await sideScore(c, s1, 2, 3, { putt: 'p3' });
    const card = (await rRef(c).collection('sideCards').doc(s1).get()).data()!;
    expect(card.holes['1']).toMatchObject({ strokes: 2 });
    expect(card.holes['1'].credits).toBeUndefined();
    expect(card.holes['2'].credits).toBeUndefined();
  }, 120000);

  it('a later score for the same hole replaces the first, credits included', async () => {
    const { c, s1 } = await started();
    await sideScore(c, s1, 1, 4, { drive: 'p1', putt: 'p2' });
    await sideScore(c, s1, 1, 4, { drive: 'p2', putt: 'p2' });
    const d = await board(c);
    expect(d!.awards.bySide[s1].bigStick).toEqual({ playerIds: ['p2'], count: 1 });
  }, 120000);
});

describe('corrections, sides and the end of the round', () => {
  it('an admin correction changes the side score (and both cards), and keeps the credits', async () => {
    const { c, s1 } = await started();
    await sideScore(c, s1, 1, 4, { drive: 'p1', putt: 'p2' });
    const fixed = await correctScore(db, 'org', { ...base(c), playerId: 'p2', hole: 1, strokes: 5, reason: 'miscounted' } as never, u());
    expect(fixed).toMatchObject({ changed: true, strokes: 5, previous: { strokes: 4 } });
    for (const p of ['p1', 'p2']) expect((await rRef(c).collection('cards').doc(p).get()).data()?.holes['1'].strokes).toBe(5);
    const card = (await rRef(c).collection('sideCards').doc(s1).get()).data()!;
    expect(card.holes['1']).toMatchObject({ strokes: 5, credits: { drive: 'p1', putt: 'p2' } });
    expect(rowOf(await board(c), s1).gross?.total).toBe(5);
  }, 120000);

  it('sides cannot change once the group has scored, and the format cannot switch', async () => {
    const { c, s1 } = await started();
    await sideScore(c, s1, 1, 4);
    await expect(saveSides(c, [{ playerIds: ['p1', 'p3'] }, { playerIds: ['p2', 'p4'] }])).rejects.toThrow(/already scored as sides/);
    await expect(updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'strokePlay' }] } as never, u())).rejects.toThrow(/cannot switch/);
    // Its settings can still change.
    await updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'scramble', config: { minDrives: 3 } }] } as never, u());
  }, 120000);

  it('the round ends once every side has finished, and the board is then final', async () => {
    const { c, s1, s2 } = await started();
    for (let h = 1; h <= 9; h++) {
      await sideScore(c, s1, h, pars[h - 1], { putt: 'p1' });
      await sideScore(c, s2, h, pars[h - 1] + 1);
    }
    await endRound(db, 'org', base(c), u());
    const d = await board(c);
    expect(d).toMatchObject({ ended: true, provisional: false, outstanding: 0 });
    expect(rowOf(d, s1).gross).toMatchObject({ total: 36, toPar: 0, rank: 1 });
    expect(rowOf(d, s2).gross).toMatchObject({ total: 45, toPar: 9, rank: 2 });
  }, 300000);
});
