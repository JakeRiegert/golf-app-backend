import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setGroups } from '../src/groups';
import { joinTournament } from '../src/roster';
import { startRound } from '../src/roundStart';
import { endRound, markIncomplete } from '../src/roundEnd';
import { createRound, updateRound } from '../src/rounds';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Stableford as a second leaderboard on the same cards (stablefordRules.ts, standings.ts).

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-stableford' }, 'stableford-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };

// Four players in one group; p1 has handicap 8, p2 22, p3 none.
async function setup(formats?: unknown) {
  const t = await createTournament(db, 'org', { name: 'Club', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  const players = db.collection('tournaments').doc(t.id).collection('players');
  await players.doc('p1').update({ handicap: 8 });
  await players.doc('p2').update({ handicap: 22 });
  await players.doc('p4').update({ handicap: 0 });
  const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 18, course: course as never, ...(formats ? { formats } : {}) } as never, u());
  await setGroups(db, 'org', { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1', 'p2', 'p3', 'p4'] }] } as never, u());
  return { tid: t.id, rid: round.id };
}
type Ctx = Awaited<ReturnType<typeof setup>>;
const tRef = (c: Ctx) => db.collection('tournaments').doc(c.tid);
const base = (c: Ctx) => ({ tournamentId: c.tid, roundId: c.rid });

let clock = 0;
async function score(c: Ctx, playerId: string, hole: number, strokes: number) {
  const clientTime = Date.now() + ++clock;
  const id = `${playerId}_${hole}_${clientTime}`;
  const groups = await tRef(c).collection('rounds').doc(c.rid).collection('groups').get();
  const groupId = groups.docs.find((g) => (g.data().playerIds as string[]).includes(playerId))!.id;
  await tRef(c).collection('rounds').doc(c.rid).collection('submissions').doc(id).set({ playerId, hole, strokes, kind: 'played', groupId, enteredBy: playerId, clientTime });
  await processSubmission(db, c.tid, c.rid, id, u());
  await recomputeStandings(db, c.tid, c.rid, u());
}

const sfDoc = async (c: Ctx) => (await tRef(c).collection('rounds').doc(c.rid).collection('standings').doc('stableford').get()).data();
const row = (d: FirebaseFirestore.DocumentData | undefined, id: string) => (d?.rows as { playerId: string }[]).find((r) => r.playerId === id) as Record<string, unknown>;

describe('stableford leaderboard', () => {
  it('has none unless the round plays it, then follows every score with the club defaults', async () => {
    const plain = await setup();
    await startRound(db, 'org', base(plain), u());
    await score(plain, 'p1', 1, 4);
    expect(await sfDoc(plain)).toBeUndefined();

    const c = await setup([{ formatId: 'strokePlay' }, { formatId: 'stableford' }]);
    await startRound(db, 'org', base(c), u());
    await score(c, 'p1', 1, 4); // par: 3
    await score(c, 'p1', 2, 3); // birdie: 5
    await score(c, 'p2', 1, 6); // double bogey, handicap 22 (19+): 1
    await score(c, 'p3', 1, 4); // no handicap
    const d = await sfDoc(c);
    expect(d).toMatchObject({ formatId: 'stableford', ready: true, provisional: true, config: { scoring: 'gross', addHandicap: true } });
    expect(row(d, 'p1')).toMatchObject({ points: 8, handicap: 8, total: 16, rank: 2, thru: 2 });
    expect(row(d, 'p2')).toMatchObject({ points: 1, handicap: 22, total: 23, rank: 1 });
    expect(row(d, 'p3')).toMatchObject({ needsHandicap: true, total: null, rank: null });
    const overall = (await tRef(c).collection('standings').doc('stableford').get()).data();
    expect(overall).toMatchObject({ ready: true, roundsCounted: 1, provisional: true });
    expect(row(overall, 'p2')).toMatchObject({ total: 23, rank: 1 });
  }, 120000);

  it('turns on for a live round, follows a setting change, and goes away when removed', async () => {
    const c = await setup();
    await startRound(db, 'org', base(c), u());
    await score(c, 'p1', 1, 4);
    await updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'strokePlay' }, { formatId: 'stableford' }] } as never, u());
    expect(row(await sfDoc(c), 'p1')).toMatchObject({ total: 11 });
    await updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'strokePlay' }, { formatId: 'stableford', config: { points: { par: 4 } } }] } as never, u());
    expect(row(await sfDoc(c), 'p1')).toMatchObject({ points: 4, total: 12 });
    await updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'strokePlay' }] } as never, u());
    expect(await sfDoc(c)).toBeUndefined();
  }, 120000);

  it('rejects a Stableford setting it cannot read', async () => {
    const t = await createTournament(db, 'org', { name: 'Club', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
    await expect(createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 18, formats: [{ formatId: 'stableford', config: { scoring: 'both' } }] } as never, u())).rejects.toThrow(/scoring/);
  }, 60000);
});

describe('net double bogey maximum (the default)', () => {
  async function pickup(c: Ctx, playerId: string, hole: number) {
    const clientTime = Date.now() + ++clock;
    const id = `${playerId}_${hole}_${clientTime}`;
    const groups = await tRef(c).collection('rounds').doc(c.rid).collection('groups').get();
    const groupId = groups.docs.find((g) => (g.data().playerIds as string[]).includes(playerId))!.id;
    await tRef(c).collection('rounds').doc(c.rid).collection('submissions').doc(id).set({ playerId, hole, strokes: 5, kind: 'pickup', groupId, enteredBy: playerId, clientTime });
    await processSubmission(db, c.tid, c.rid, id, u());
    const card = (await tRef(c).collection('rounds').doc(c.rid).collection('cards').doc(playerId).get()).data();
    return card?.holes?.[String(hole)];
  }

  it('records a pickup as par + 2 + the strokes the player gets on the hole, par + 5 with no handicap', async () => {
    const c = await setup();
    await startRound(db, 'org', base(c), u());
    // hole 1 is the hardest (stroke index 1): handicap 8 gets 1 stroke, handicap 22 gets 2, none gets par + 5.
    expect(await pickup(c, 'p1', 1)).toMatchObject({ kind: 'pickup', strokes: 7 });
    expect(await pickup(c, 'p2', 1)).toMatchObject({ kind: 'pickup', strokes: 8 });
    expect(await pickup(c, 'p3', 1)).toMatchObject({ kind: 'pickup', strokes: 9 });
    // On the easiest hole (18) the handicap 8 player gets no stroke.
    expect(await pickup(c, 'p1', 18)).toMatchObject({ strokes: 6 });
  }, 120000);
});

describe('stableford recap', () => {
  it('is built when the round ends, public for the field, private for the holes, and none without Stableford', async () => {
    const c = await setup([{ formatId: 'strokePlay' }, { formatId: 'stableford' }]);
    await startRound(db, 'org', base(c), u());
    for (let h = 1; h <= 3; h++) {
      await score(c, 'p1', h, 4); // par: 3 points each
      await score(c, 'p2', h, 3); // birdie: 5 points each
    }
    await markIncomplete(db, 'org', { ...base(c), allMissing: true }, u());
    await endRound(db, 'org', base(c), u());
    const recap = tRef(c).collection('rounds').doc(c.rid).collection('recap');
    const field = (await recap.doc('stableford').get()).data()!;
    expect(field).toMatchObject({ game: 'stableford', holesInPlay: 18 });
    const row = (id: string) => (field.standings as { playerId: string }[]).find((r) => r.playerId === id);
    expect(row('p1')).toMatchObject({ points: 9, handicap: 8, total: 17, thru: 3, birdies: 0, pars: 3 });
    expect(row('p2')).toMatchObject({ points: 15, handicap: 22, total: 37, birdies: 3 });
    expect(row('p2')).toBeDefined();
    const holesDoc = (await recap.doc('stablefordHoles').get()).data()!;
    expect(holesDoc.players.p2['1']).toBe(5);
    expect(holesDoc.players.p1['3']).toBe(3);

    const plain = await setup();
    await startRound(db, 'org', base(plain), u());
    await score(plain, 'p1', 1, 4);
    await markIncomplete(db, 'org', { ...base(plain), allMissing: true }, u());
    await endRound(db, 'org', base(plain), u());
    expect((await tRef(plain).collection('rounds').doc(plain.rid).collection('recap').doc('stableford').get()).exists).toBe(false);
  }, 180000);
});
