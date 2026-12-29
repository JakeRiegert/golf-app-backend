import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { assignTournamentPlayer } from '../src/assignment';
import { setGroups } from '../src/groups';
import { setRoundMatch } from '../src/matchActions';
import { joinTournament } from '../src/roster';
import { startRound } from '../src/roundStart';
import { createRound } from '../src/rounds';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { setTeamCompetition } from '../src/teamPoints';
import { createTeams } from '../src/teams';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// The cup announcements (teamPoints.ts, teamRules.ts cupState): dormant when the leader cannot lose, decided when it has won.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-cup' }, 'cup-test'));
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
  await setRoundMatch(db, 'org', { tournamentId: t.id, roundId: round.id, enabled: true, scoring: 'gross' }, u());
  await setTeamCompetition(db, 'org', { tournamentId: t.id, enabled: true }, u());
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

const feed = async (c: Ctx, type: string) => (await tRef(c).collection('activity').where('type', '==', type).get()).docs.map((d) => d.data());
const tourDoc = async (c: Ctx) => (await tRef(c).collection('standings').doc('teams').get()).data()!;

describe('the cup announcements', () => {
  it('says dormant when the first match decides a one-point lead, then decided with the sealing player', async () => {
    const c = await setup();
    await startRound(db, 'org', base(c), u());
    expect(await feed(c, 'cup_dormant')).toHaveLength(0);

    // Aces' p1 wins the first ten holes against Birdies' p2: 1 point to Aces settled, one point still to play.
    for (let h = 1; h <= 10; h++) {
      await score(c, 'p1', h, 3);
      await score(c, 'p2', h, 4);
    }
    const dormant = await feed(c, 'cup_dormant');
    expect(dormant).toHaveLength(1);
    expect(dormant[0]).toMatchObject({ level: 'all', category: 'essentials', data: { leaderTeamId: c.A, leaderName: 'Aces' } });
    expect(dormant[0].data.sealed).toHaveLength(1);
    expect(dormant[0].data.sealed[0]).toMatchObject({ playerId: 'p1', hole: 10, winnerIds: ['p1'], loserIds: ['p2'] });
    expect(await feed(c, 'cup_decided')).toHaveLength(0);
    expect((await tourDoc(c)).cup).toMatchObject({ state: 'dormant', leaderTeamId: c.A });

    // The same news is not repeated by later scores.
    await score(c, 'p3', 1, 4);
    await score(c, 'p4', 1, 4);
    expect(await feed(c, 'cup_dormant')).toHaveLength(1);

    // Aces' p3 wins the other match: the cup is won, and p3 gets the credit.
    for (let h = 2; h <= 10; h++) {
      await score(c, 'p3', h, 3);
      await score(c, 'p4', h, 4);
    }
    const decided = await feed(c, 'cup_decided');
    expect(decided).toHaveLength(1);
    expect(decided[0].data.sealed).toHaveLength(1);
    expect(decided[0].data.sealed[0]).toMatchObject({ playerId: 'p3', winnerIds: ['p3'], loserIds: ['p4'] });
    expect(decided[0].data.standings.map((s: { name: string; points: number }) => [s.name, s.points]).sort()).toEqual([['Aces', 2], ['Birdies', 0]]);
    expect((await tourDoc(c)).cup).toMatchObject({ state: 'won', leaderTeamId: c.A });
    expect((await tourDoc(c)).pool).toBe(2);
    expect((await tourDoc(c)).rounds[0]).toMatchObject({ pool: 2, totals: expect.any(Object) });
    expect(await feed(c, 'cup_dormant')).toHaveLength(1);
  }, 120000);

  it('announces a cup that finishes level, crediting the part that levelled it', async () => {
    const c = await setup();
    await startRound(db, 'org', base(c), u());
    for (let h = 1; h <= 10; h++) {
      await score(c, 'p1', h, 3);
      await score(c, 'p2', h, 4);
    }
    // Birdies' p4 beats Aces' p3 the same way: one point each, nothing left to play.
    for (let h = 1; h <= 10; h++) {
      await score(c, 'p3', h, 4);
      await score(c, 'p4', h, 3);
    }
    const decided = await feed(c, 'cup_decided');
    expect(decided).toHaveLength(1);
    expect(decided[0].data).toMatchObject({ leaderTeamId: null, tiedNames: expect.arrayContaining(['Aces', 'Birdies']) });
    expect(decided[0].data.sealed.map((s: { playerId: string }) => s.playerId)).toEqual(['p4']);
    expect((await tourDoc(c)).cup).toMatchObject({ state: 'tied' });
  }, 120000);

  it('turning the competition off and on again does not announce the same cup a second time', async () => {
    const c = await setup();
    await startRound(db, 'org', base(c), u());
    for (let h = 1; h <= 10; h++) {
      await score(c, 'p1', h, 3);
      await score(c, 'p2', h, 4);
    }
    expect(await feed(c, 'cup_dormant')).toHaveLength(1);
    await setTeamCompetition(db, 'org', { tournamentId: c.tid, enabled: false }, u());
    await setTeamCompetition(db, 'org', { tournamentId: c.tid, enabled: true }, u());
    expect(await feed(c, 'cup_dormant')).toHaveLength(1);
    expect(await feed(c, 'cup_decided')).toHaveLength(0);
    expect((await tourDoc(c)).cup).toMatchObject({ state: 'dormant', leaderTeamId: c.A });
  }, 120000);

  it('stays quiet when a round still to play has no figures, and when the competition is off', async () => {
    const c = await setup();
    await setTeamCompetition(db, 'org', { tournamentId: c.tid, enabled: false }, u());
    await startRound(db, 'org', base(c), u());
    for (let h = 1; h <= 10; h++) {
      await score(c, 'p1', h, 3);
      await score(c, 'p2', h, 4);
    }
    expect(await feed(c, 'cup_dormant')).toHaveLength(0);
    expect(await feed(c, 'cup_decided')).toHaveLength(0);
  });
});
