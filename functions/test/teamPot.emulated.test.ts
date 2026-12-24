import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { assignTournamentPlayer } from '../src/assignment';
import { setGroups } from '../src/groups';
import { setRoundMatch } from '../src/matchActions';
import { joinTournament } from '../src/roster';
import { endRound, markIncomplete } from '../src/roundEnd';
import { startRound } from '../src/roundStart';
import { createRound } from '../src/rounds';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { setTeamCompetition } from '../src/teamPoints';
import { setTeamPot, setTeamPotTiebreak } from '../src/teamPot';
import { createTeams } from '../src/teams';
import { updateTournament } from '../src/tournamentAdmin';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// The team pot (teamPot.ts): the entry, who is in, who is paid, the lock, the tiebreaker, and the line on the money board.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-team-pot' }, 'team-pot-test'));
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

describe('the entry', () => {
  it('is the Team pot amount, and nothing is made without one', async () => {
    const c = await setup();
    expect(await potDoc(c)).toBeUndefined();
    await updateTournament(db, 'org', { tournamentId: c.tid, wagerPotAmount: 20 }, u());
    await startRound(db, 'org', base(c), u());
    // Nobody has scored yet, so nobody is in.
    expect(await potDoc(c)).toMatchObject({ entryCents: 2000, potCents: 0, playerCount: 0 });
  });

  it('locks when a round starts', async () => {
    const c = await setup();
    await updateTournament(db, 'org', { tournamentId: c.tid, wagerPotAmount: 20 }, u());
    await setTeamPot(db, 'org', { tournamentId: c.tid, places: [70, 30] }, u());
    await startRound(db, 'org', base(c), u());
    await expect(updateTournament(db, 'org', { tournamentId: c.tid, wagerPotAmount: 30 }, u())).rejects.toThrow(/locked/);
    await expect(setTeamPot(db, 'org', { tournamentId: c.tid, places: [100] }, u())).rejects.toThrow(/locked/);
    // Saying the same thing again, or changing what a tie does, is fine.
    await updateTournament(db, 'org', { tournamentId: c.tid, wagerPotAmount: 20 }, u());
    await setTeamPot(db, 'org', { tournamentId: c.tid, tie: 'tiebreak' }, u());
  });
});

describe('who is in and who is paid', () => {
  it('counts players with a score, pays the leading team, and rides on the money board', async () => {
    const c = await setup();
    await updateTournament(db, 'org', { tournamentId: c.tid, wagerPotAmount: 20 }, u());
    await startRound(db, 'org', base(c), u());
    // Aces' p1 wins the first ten holes against Birdies' p2: that match is over (1 point to Aces, not yet settled).
    for (let h = 1; h <= 10; h++) {
      await score(c, 'p1', h, 3);
      await score(c, 'p2', h, 4);
    }
    const pot = (await potDoc(c))!;
    expect(pot).toMatchObject({ potCents: 4000, playerCount: 2, final: false, pending: false });
    expect(pot.nets).toEqual({ p1: 2000, p2: -2000 });
    const b = (await board(c))!;
    const line = b.rounds.find((r: { kind?: string }) => r.kind === 'teamPot');
    expect(line).toMatchObject({ roundId: 'teamPot', potCents: 4000, settled: false });
    expect(b.players.p1.net).toBe(2000);
    expect(b.players.p2.net).toBe(-2000);
    expect(b.final).toBe(false);
  });

  it('turns final when the round ends, with the winners paid and a feed line for the settings', async () => {
    const c = await setup();
    await updateTournament(db, 'org', { tournamentId: c.tid, wagerPotAmount: 20 }, u());
    await startRound(db, 'org', base(c), u());
    for (let h = 1; h <= 10; h++) {
      await score(c, 'p1', h, 3);
      await score(c, 'p2', h, 4);
    }
    await markIncomplete(db, 'org', { ...base(c), allMissing: true }, u());
    await endRound(db, 'org', { ...base(c), matchDecisionAll: 'leader' }, u());
    const pot = (await potDoc(c))!;
    expect(pot).toMatchObject({ final: true, potCents: 4000 });
    expect((await board(c))!.final).toBe(true);
  });
});

describe('a tie and the tiebreaker', () => {
  it('splits by default, and needs the tiebreak setting before a winner can be named', async () => {
    const c = await setup();
    await updateTournament(db, 'org', { tournamentId: c.tid, wagerPotAmount: 20 }, u());
    await expect(setTeamPotTiebreak(db, 'org', { tournamentId: c.tid, teamId: c.A }, u())).rejects.toThrow(/tiebreaker/);
    await setTeamPot(db, 'org', { tournamentId: c.tid, tie: 'tiebreak' }, u());
    await expect(setTeamPotTiebreak(db, 'org', { tournamentId: c.tid, teamId: 'nope' }, u())).rejects.toThrow(/not in this tournament/);
    const saved = await setTeamPotTiebreak(db, 'org', { tournamentId: c.tid, teamId: c.B, note: 'Longest putt made' }, u());
    expect(saved.tiebreak).toMatchObject({ teamId: c.B, note: 'Longest putt made' });
    const feed = await tRef(c).collection('activity').where('type', '==', 'team_pot_tiebreak_set').get();
    expect(feed.size).toBe(1);
    // Going back to a split forgets the winner.
    const back = await setTeamPot(db, 'org', { tournamentId: c.tid, tie: 'split' }, u());
    expect(back.tiebreak).toBeNull();
  });

  it('rejects a split that does not add up, and non-organizers', async () => {
    const c = await setup();
    await expect(setTeamPot(db, 'org', { tournamentId: c.tid, places: [60, 30] }, u())).rejects.toThrow(/adding up to 100/);
    await expect(setTeamPot(db, 'p1', { tournamentId: c.tid, places: [70, 30] }, u())).rejects.toThrow(/organizer or co-admin/);
    await expect(setTeamPot(db, 'org', { tournamentId: c.tid }, u())).rejects.toThrow(/provide/);
  });
});

describe('turning the competition off', () => {
  it('removes the pot and its line on the board', async () => {
    const c = await setup();
    await updateTournament(db, 'org', { tournamentId: c.tid, wagerPotAmount: 20 }, u());
    await startRound(db, 'org', base(c), u());
    await score(c, 'p1', 1, 3);
    await score(c, 'p2', 1, 4);
    expect((await potDoc(c))!.potCents).toBe(4000);
    await setTeamCompetition(db, 'org', { tournamentId: c.tid, enabled: false }, u());
    expect(await potDoc(c)).toBeUndefined();
    const b = await board(c);
    expect(b?.rounds?.some((r: { kind?: string }) => r.kind === 'teamPot') ?? false).toBe(false);
  });
});
