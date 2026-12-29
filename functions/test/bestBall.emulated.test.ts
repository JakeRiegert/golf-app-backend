import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setGroups } from '../src/groups';
import { joinTournament } from '../src/roster';
import { startRound } from '../src/roundStart';
import { endRound } from '../src/roundEnd';
import { createRound, updateRound } from '../src/rounds';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Best ball between sides (bestBall.ts, bestBallRules.ts): sides on groups, the board, the tie-break, the scratch notice.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-best-ball' }, 'best-ball-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };
const bestBall = [{ formatId: 'strokePlay' }, { formatId: 'bestBall', config: { count: 1, allowancePercent: 85 } }];
const sidesAB = [{ playerIds: ['p1', 'p2'] }, { playerIds: ['p3', 'p4'] }];

// Four players, one group of four, nine holes, par 4 everywhere, hole 1 the hardest (stroke index 1). Nobody has a handicap.
async function setup() {
  const t = await createTournament(db, 'org', { name: 'Pairs', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 9, course: course as never }, u());
  const { groups } = await setGroups(db, 'org', { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1', 'p2', 'p3', 'p4'] }] } as never, u());
  return { tid: t.id, rid: round.id, gid: groups[0].id };
}
type Ctx = Awaited<ReturnType<typeof setup>>;
const tRef = (c: Ctx) => db.collection('tournaments').doc(c.tid);
const rRef = (c: Ctx) => tRef(c).collection('rounds').doc(c.rid);
const base = (c: Ctx) => ({ tournamentId: c.tid, roundId: c.rid });
const groupWith = (c: Ctx, teamSides?: unknown) => ({ id: c.gid, playerIds: ['p1', 'p2', 'p3', 'p4'], ...(teamSides === undefined ? {} : { teamSides }) });
const saveGroup = (c: Ctx, teamSides?: unknown) => setGroups(db, 'org', { ...base(c), groups: [groupWith(c, teamSides)] } as never, u());

let clock = 0;
async function score(c: Ctx, playerId: string, hole: number, strokes: number) {
  const clientTime = Date.now() + ++clock;
  const id = `${playerId}_${hole}_${clientTime}`;
  await rRef(c).collection('submissions').doc(id).set({ playerId, hole, strokes, kind: 'played', groupId: c.gid, enteredBy: playerId, clientTime });
  await processSubmission(db, c.tid, c.rid, id, u());
  await recomputeStandings(db, c.tid, c.rid, u());
}
const board = async (c: Ctx) => (await rRef(c).collection('standings').doc('bestBall').get()).data();

describe('sides on a group', () => {
  it('saves sides with ids, keeps an id while the same players stay together, and checks the shape', async () => {
    const c = await setup();
    const saved = await saveGroup(c, sidesAB);
    const [a, b] = saved.groups[0].teamSides;
    expect(a.playerIds).toEqual(['p1', 'p2']);
    expect(typeof a.id).toBe('string');
    // Saved again with the same pairs (even listed the other way round) keeps the ids; leaving teamSides out keeps the sides.
    const again = await saveGroup(c, [{ playerIds: ['p4', 'p3'] }, { playerIds: ['p2', 'p1'] }]);
    expect(again.groups[0].teamSides.map((s) => s.id).sort()).toEqual([a.id, b.id].sort());
    expect((await saveGroup(c)).groups[0].teamSides).toHaveLength(2);
    expect((await saveGroup(c, [])).groups[0].teamSides).toEqual([]);
    await expect(saveGroup(c, [{ playerIds: ['p1'] }])).rejects.toThrow(/2 to 4 players/);
    await expect(saveGroup(c, [{ playerIds: ['p1', 'p2'] }, { playerIds: ['p2', 'p3'] }])).rejects.toThrow(/more than one side/);
    await expect(saveGroup(c, [{ playerIds: ['p1', 'zz'] }])).rejects.toThrow(/not in the group/);
  }, 120000);

  it('best ball settings are checked, and turning the format off removes the board', async () => {
    const c = await setup();
    await expect(updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'strokePlay' }, { formatId: 'bestBall', config: { count: 4 } }] } as never, u())).rejects.toThrow(/count/);
    const view = await updateRound(db, 'org', { ...base(c), formats: bestBall } as never, u());
    expect(view.formats.map((f) => f.formatId)).toEqual(['strokePlay', 'bestBall']);
    await saveGroup(c, sidesAB);
    await startRound(db, 'org', base(c), u());
    await score(c, 'p1', 1, 4);
    expect(await board(c)).toBeTruthy();
    await updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'strokePlay' }] } as never, u());
    expect(await board(c)).toBeUndefined();
  }, 120000);
});

describe('the best ball board', () => {
  it('ranks the sides on their best ball, says who played as scratch, and breaks a tie on the hardest hole', async () => {
    const c = await setup();
    await updateRound(db, 'org', { ...base(c), formats: bestBall } as never, u());
    await saveGroup(c, sidesAB);
    await startRound(db, 'org', base(c), u());
    // Side 1 (p1, p2): p1 pars every hole, p2 bogeys. Side 2 (p3, p4): p3 birdies the hardest hole (1) and bogeys the last, p4 bogeys.
    for (let h = 1; h <= 9; h++) {
      await score(c, 'p1', h, 4);
      await score(c, 'p2', h, 5);
      await score(c, 'p3', h, h === 1 ? 3 : h === 9 ? 5 : 4);
      await score(c, 'p4', h, 5);
    }
    let d = await board(c);
    expect(d?.config).toEqual({ count: 1, allowancePercent: 85 });
    expect(d?.scratch).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(d?.playing).toEqual({ p1: 0, p2: 0, p3: 0, p4: 0 });
    const row = (ids: string[]) => (d!.rows as { playerIds: string[]; thru: number; gross: { total: number; toPar: number; rank: number; tied: boolean }; net: { rank: number } }[]).find((r) => r.playerIds.join() === ids.join())!;
    // Both sides add up to 36 (par), so the hardest hole decides: p3 made 3 on hole 1 against a 4.
    expect(row(['p3', 'p4']).gross).toMatchObject({ total: 36, toPar: 0, rank: 1, tied: false });
    expect(row(['p1', 'p2']).gross).toMatchObject({ total: 36, toPar: 0, rank: 2 });
    expect(row(['p3', 'p4']).thru).toBe(9);
    // Net with everyone at scratch equals gross.
    expect(row(['p3', 'p4']).net.rank).toBe(1);
    await endRound(db, 'org', base(c), u());
    d = await board(c);
    expect(d).toMatchObject({ ended: true, provisional: false });
  }, 300000);

  it('does not count a hole until the partner has scored it', async () => {
    const c = await setup();
    await updateRound(db, 'org', { ...base(c), formats: bestBall } as never, u());
    await saveGroup(c, sidesAB);
    await startRound(db, 'org', base(c), u());
    await score(c, 'p1', 1, 4);
    let d = await board(c);
    expect(d?.rows.find((r: { playerIds: string[] }) => r.playerIds.includes('p1')).thru).toBe(0);
    await score(c, 'p2', 1, 5);
    d = await board(c);
    expect(d?.rows.find((r: { playerIds: string[] }) => r.playerIds.includes('p1')).thru).toBe(1);
  }, 120000);
});
