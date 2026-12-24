import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { assignTournamentPlayer } from '../src/assignment';
import { setGroups } from '../src/groups';
import { setRoundMatch } from '../src/matchActions';
import { joinTournament } from '../src/roster';
import { startRound } from '../src/roundStart';
import { endRound, markIncomplete } from '../src/roundEnd';
import { createRound } from '../src/rounds';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { createTeams } from '../src/teams';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Match money (match.ts, matchMoneyRules.ts): the stake on a round, what settled parts move, the lock, and the line on the money board.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-match-money' }, 'match-money-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };

// Teams A (p1, p3) and B (p2, p4). One foursome with two singles matches. Match points count for the teams.
async function setup() {
  const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  const made = await createTeams(db, 'org', { tournamentId: t.id, teams: [{ name: 'Aces' }, { name: 'Birdies' }] }, u());
  const [A, B] = made.teams.map((x) => x.id);
  for (const [p, team] of [['p1', A], ['p3', A], ['p2', B], ['p4', B]]) await assignTournamentPlayer(db, 'org', { tournamentId: t.id, playerId: p, teamId: team }, u());
  const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 18, course: course as never }, u());
  await setGroups(
    db,
    'org',
    { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1', 'p2', 'p3', 'p4'], matches: [{ sides: [{ playerIds: ['p1'] }, { playerIds: ['p2'] }] }, { sides: [{ playerIds: ['p3'] }, { playerIds: ['p4'] }] }] }] } as never,
    u(),
  );
  await setRoundMatch(db, 'org', { tournamentId: t.id, roundId: round.id, enabled: true, scoring: 'gross', stakeCents: 500 }, u());
  return { tid: t.id, rid: round.id, A, B };
}
type Ctx = Awaited<ReturnType<typeof setup>>;
const tRef = (c: Ctx) => db.collection('tournaments').doc(c.tid);
const potDoc = async (c: Ctx) => (await tRef(c).collection('teamPot').doc('current').get()).data();
const board = async (c: Ctx) => (await tRef(c).collection('skinsBoard').doc('current').get()).data();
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

const moneyDoc = async (c: Ctx) => (await tRef(c).collection('rounds').doc(c.rid).collection('private').doc('matchMoney').get()).data();

describe('match money', () => {
  it('moves the stake when a match part settles, and rides on the money board', async () => {
    const c = await setup();
    await startRound(db, 'org', base(c), u());
    // Aces' p1 wins the first ten holes against p2: the match is closed out.
    for (let h = 1; h <= 10; h++) {
      await score(c, 'p1', h, 3);
      await score(c, 'p2', h, 4);
    }
    expect(await moneyDoc(c)).toMatchObject({ nets: { p1: 500, p2: -500, p3: 0, p4: 0 }, settledParts: 1, final: false });
    const b = (await board(c))!;
    const line = b.rounds.find((r: { kind?: string }) => r.kind === 'matchMoney');
    expect(line).toMatchObject({ roundId: c.rid, entryCents: 500, settled: false });
    expect(b.players.p1.net).toBe(500);
    expect(b.players.p2.net).toBe(-500);
    expect(b.final).toBe(false);
  }, 120000);

  it('is final when the round ends', async () => {
    const c = await setup();
    await startRound(db, 'org', base(c), u());
    for (let h = 1; h <= 10; h++) {
      await score(c, 'p1', h, 3);
      await score(c, 'p2', h, 4);
    }
    await markIncomplete(db, 'org', { ...base(c), allMissing: true }, u());
    await endRound(db, 'org', { ...base(c), matchDecisionAll: 'halve' }, u());
    expect(await moneyDoc(c)).toMatchObject({ final: true });
    // The other match was not played: halved, so it moves nothing.
    expect((await moneyDoc(c))!.nets).toEqual({ p1: 500, p2: -500, p3: 0, p4: 0 });
    expect((await board(c))!.final).toBe(true);
  }, 120000);

  it('can only be changed before the round starts, and nobody else can set it', async () => {
    const c = await setup();
    await setRoundMatch(db, 'org', { ...base(c), stakeCents: 1000 }, u());
    await expect(setRoundMatch(db, 'org', { ...base(c), stakeCents: 12.5 }, u())).rejects.toThrow(/whole number of cents/);
    await expect(setRoundMatch(db, 'org', { ...base(c), stakeCents: -1 }, u())).rejects.toThrow(/whole number of cents/);
    await expect(setRoundMatch(db, 'p1', { ...base(c), stakeCents: 100 }, u())).rejects.toThrow(/organizer or co-admin/);
    await startRound(db, 'org', base(c), u());
    await expect(setRoundMatch(db, 'org', { ...base(c), stakeCents: 2000 }, u())).rejects.toThrow(/locked once the round has started/);
    // Saying the same stake again, or changing something else, is fine.
    await setRoundMatch(db, 'org', { ...base(c), stakeCents: 1000 }, u());
    await setRoundMatch(db, 'org', { ...base(c), scoring: 'gross' }, u());
  }, 120000);

  it('goes away with match play, and a round without a stake has no money', async () => {
    const c = await setup();
    await startRound(db, 'org', base(c), u());
    await score(c, 'p1', 1, 3);
    expect(await moneyDoc(c)).toBeDefined();
    await setRoundMatch(db, 'org', { ...base(c), enabled: false }, u());
    expect(await moneyDoc(c)).toBeUndefined();
    const b = await board(c);
    expect(b?.rounds?.some((r: { kind?: string }) => r.kind === 'matchMoney') ?? false).toBe(false);
  }, 120000);
});
