import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { assignTournamentPlayer } from '../src/assignment';
import { setGroups } from '../src/groups';
import { concedeHole, setRoundMatch } from '../src/matchActions';
import { joinTournament } from '../src/roster';
import { endRound, markIncomplete } from '../src/roundEnd';
import { startRound } from '../src/roundStart';
import { createRound } from '../src/rounds';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { setRoundTeamPoints, setTeamCompetition } from '../src/teamPoints';
import { createTeams, deleteTeam } from '../src/teams';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// The team competition (teamPoints.ts): team points from matches and from the best scores, the tournament's team score.

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-team-points' }, 'team-points-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };

// Teams A (p1, p3) and B (p2, p4), p5 on no team. One foursome with two singles matches: p1 v p2 and p3 v p4. Gross, 18 holes.
async function setup(competition = true) {
  const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4', 'p5']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  const made = await createTeams(db, 'org', { tournamentId: t.id, teams: [{ name: 'Aces' }, { name: 'Birdies' }] }, u());
  const [A, B] = made.teams.map((x) => x.id);
  for (const [p, team] of [['p1', A], ['p3', A], ['p2', B], ['p4', B]]) await assignTournamentPlayer(db, 'org', { tournamentId: t.id, playerId: p, teamId: team }, u());
  const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 18, course: course as never }, u());
  await setGroups(
    db,
    'org',
    { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1', 'p2', 'p3', 'p4'], matches: [{ sides: [{ playerIds: ['p1'] }, { playerIds: ['p2'] }] }, { sides: [{ playerIds: ['p3'] }, { playerIds: ['p4'] }] }] }, { playerIds: ['p5'] }] } as never,
    u(),
  );
  const groups = await db.collection('tournaments').doc(t.id).collection('rounds').doc(round.id).collection('groups').get();
  const foursome = groups.docs.find((g) => (g.data().playerIds as string[]).includes('p1'))!;
  const [m1, m2] = (foursome.data().matches as { id: string }[]).map((m) => m.id);
  const c = { tid: t.id, rid: round.id, gid: foursome.id, m1, m2, A, B };
  await setRoundMatch(db, 'org', { tournamentId: t.id, roundId: round.id, enabled: true, scoring: 'gross' }, u());
  if (competition) await setTeamCompetition(db, 'org', { tournamentId: t.id, enabled: true }, u());
  return c;
}
type Ctx = Awaited<ReturnType<typeof setup>>;
const base = (c: Ctx) => ({ tournamentId: c.tid, roundId: c.rid });
const tRef = (c: Ctx) => db.collection('tournaments').doc(c.tid);
const roundRef = (c: Ctx) => tRef(c).collection('rounds').doc(c.rid);
const roundTeams = async (c: Ctx) => (await roundRef(c).collection('standings').doc('teams').get()).data();
const tourTeams = async (c: Ctx) => (await tRef(c).collection('standings').doc('teams').get()).data()!;
const start = (c: Ctx) => startRound(db, 'org', base(c), u());

let clock = 0;
async function score(c: Ctx, playerId: string, hole: number, strokes: number) {
  const clientTime = Date.now() + ++clock;
  const id = `${playerId}_${hole}_${clientTime}`;
  const groups = await roundRef(c).collection('groups').get();
  const groupId = groups.docs.find((g) => (g.data().playerIds as string[]).includes(playerId))!.id;
  await roundRef(c).collection('submissions').doc(id).set({ playerId, hole, strokes, kind: 'played', groupId, enteredBy: playerId, clientTime });
  await processSubmission(db, c.tid, c.rid, id, u());
  await recomputeStandings(db, c.tid, c.rid, u());
}
const playHole = async (c: Ctx, a: string, b: string, hole: number, sa: number, sb: number) => {
  await score(c, a, hole, sa);
  await score(c, b, hole, sb);
};
// Aces' p1 wins the first ten holes against Birdies' p2: the match is over at hole 10 (10 UP with 8 to play).
const aceWinsMatch1 = async (c: Ctx) => {
  for (let h = 1; h <= 10; h++) await playHole(c, 'p1', 'p2', h, 3, 4);
};

describe('turning the team competition on', () => {
  it('needs two teams, and shows both at nothing until points are scored', async () => {
    const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
    await expect(setTeamCompetition(db, 'org', { tournamentId: t.id, enabled: true }, u())).rejects.toThrow(/at least two teams/);
    await createTeams(db, 'org', { tournamentId: t.id, teams: [{ name: 'Aces' }, { name: 'Birdies' }] }, u());
    await setTeamCompetition(db, 'org', { tournamentId: t.id, enabled: true }, u());
    const doc = (await db.collection('tournaments').doc(t.id).collection('standings').doc('teams').get()).data()!;
    expect(doc).toMatchObject({ enabled: true, tied: true });
    expect(doc.teams.map((x: { name: string; points: number }) => [x.name, x.points]).sort()).toEqual([['Aces', 0], ['Birdies', 0]]);
  });
  it('is for organizers only, announces itself, and can be turned off', async () => {
    const c = await setup(false);
    await expect(setTeamCompetition(db, 'p1', { tournamentId: c.tid, enabled: true }, u())).rejects.toThrow(/organizer or co-admin/);
    await setTeamCompetition(db, 'org', { tournamentId: c.tid, enabled: true }, u());
    const feed = await tRef(c).collection('activity').where('type', '==', 'team_competition_changed').get();
    expect(feed.size).toBe(1);
    await setTeamCompetition(db, 'org', { tournamentId: c.tid, enabled: false }, u());
    expect(await tourTeams(c)).toMatchObject({ enabled: false, teams: [] });
  });
  it('scores nothing for a round with neither match play nor team points set', async () => {
    const c = await setup();
    await setRoundMatch(db, 'org', { ...base(c), enabled: false }, u());
    expect(await roundTeams(c)).toBeUndefined();
  });
});

describe('match points', () => {
  it('shows the points still to play before the round starts', async () => {
    const c = await setup();
    const doc = (await roundTeams(c))!;
    expect(doc).toMatchObject({ source: 'match', provisional: true });
    expect(doc.totals[c.A]).toEqual({ points: 0, projected: 0, remaining: 2 });
    expect((await tourTeams(c)).teams[0]).toMatchObject({ points: 0, remaining: 2 });
  });
  it('gives a settled match to the team of the winner, and projects the match still in play', async () => {
    const c = await setup();
    await start(c);
    await aceWinsMatch1(c);
    for (const h of [1, 2, 3]) await playHole(c, 'p3', 'p4', h, 4, 3);
    const doc = (await roundTeams(c))!;
    expect(doc.totals[c.A]).toMatchObject({ points: 1, projected: 1, remaining: 1 });
    // Birdies lead the second match, so it would go to them.
    expect(doc.totals[c.B]).toMatchObject({ points: 0, projected: 1, remaining: 1 });
    const tour = await tourTeams(c);
    expect(tour.teams.map((t: { name: string; points: number; projected: number }) => [t.name, t.points, t.projected])).toEqual([['Aces', 1, 1], ['Birdies', 0, 1]]);
    expect(tour.provisional).toBe(true);
  });
  it('gives a conceded hole to the other team', async () => {
    const c = await setup();
    await start(c);
    await concedeHole(db, 'p1', { ...base(c), groupId: c.gid, matchId: c.m1, hole: 1, side: 0 }, u());
    const doc = (await roundTeams(c))!;
    expect(doc.totals[c.B].projected).toBe(1);
    expect(doc.totals[c.A].projected).toBe(0);
  });
  it('is final when the round ends, with the organizer\'s decisions, and the tournament follows', async () => {
    const c = await setup();
    await start(c);
    await aceWinsMatch1(c);
    for (const h of [1, 2, 3]) await playHole(c, 'p3', 'p4', h, 4, 3);
    await score(c, 'p5', 1, 4);
    await markIncomplete(db, 'org', { ...base(c), allMissing: true }, u());
    await endRound(db, 'org', { ...base(c), matchDecisionAll: 'leader' }, u());
    const doc = (await roundTeams(c))!;
    expect(doc).toMatchObject({ ended: true, provisional: false });
    // Aces took match 1 outright; Birdies led match 2 when it was called, and the point goes to the leader.
    expect(doc.totals[c.A]).toMatchObject({ points: 1, remaining: 0 });
    expect(doc.totals[c.B]).toMatchObject({ points: 1, remaining: 0 });
    const tour = await tourTeams(c);
    expect(tour).toMatchObject({ provisional: false, tied: true });
  });
  it('keeps a player on the team they had when the round started', async () => {
    const c = await setup();
    await start(c);
    await assignTournamentPlayer(db, 'org', { tournamentId: c.tid, playerId: 'p1', teamId: c.B }, u());
    await aceWinsMatch1(c);
    expect((await roundTeams(c))!.totals[c.A].points).toBe(1);
  });
  it('flags a match between teammates and counts nothing for it', async () => {
    const c = await setup();
    await assignTournamentPlayer(db, 'org', { tournamentId: c.tid, playerId: 'p2', teamId: c.A }, u());
    const doc = (await roundTeams(c))!;
    expect(doc.matches.find((m: { matchId: string }) => m.matchId === c.m1)).toMatchObject({ problem: 'sameTeam', teams: null });
    expect(doc.totals[c.A].remaining).toBe(1);
  });
  it('follows a change of groups', async () => {
    const c = await setup();
    await setGroups(db, 'org', { ...base(c), groups: [{ id: c.gid, playerIds: ['p1', 'p2', 'p3', 'p4'], matches: [] }, { playerIds: ['p5'] }] } as never, u());
    expect((await roundTeams(c))!.totals[c.A].remaining).toBe(0);
  });
  it('drops a deleted team from the standings', async () => {
    const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
    const made = await createTeams(db, 'org', { tournamentId: t.id, teams: [{ name: 'Aces' }, { name: 'Birdies' }, { name: 'Cobras' }] }, u());
    await setTeamCompetition(db, 'org', { tournamentId: t.id, enabled: true }, u());
    await deleteTeam(db, 'org', { tournamentId: t.id, teamId: made.teams[2].id }, u());
    const doc = (await db.collection('tournaments').doc(t.id).collection('standings').doc('teams').get()).data()!;
    expect(doc.teams).toHaveLength(2);
  });
});

describe('aggregate points', () => {
  async function aggregateRoundSetup() {
    const c = await setup();
    await setRoundMatch(db, 'org', { ...base(c), enabled: false }, u());
    await setRoundTeamPoints(db, 'org', { ...base(c), source: 'aggregate', count: 1, scoring: 'gross', places: [2, 1] }, u());
    return c;
  }
  it('is set per round, by organizers, with checked values', async () => {
    const c = await setup();
    await expect(setRoundTeamPoints(db, 'p1', { ...base(c), source: 'aggregate' }, u())).rejects.toThrow(/organizer or co-admin/);
    await expect(setRoundTeamPoints(db, 'org', { ...base(c), source: 'both' }, u())).rejects.toThrow(/source must be/);
    await expect(setRoundTeamPoints(db, 'org', { ...base(c), count: 0 }, u())).rejects.toThrow(/count must be/);
    await expect(setRoundTeamPoints(db, 'org', { ...base(c), places: [1, 2] }, u())).rejects.toThrow(/places must be/);
    await expect(setRoundTeamPoints(db, 'org', { ...base(c), scoring: 'stableford' }, u())).rejects.toThrow(/scoring must be/);
    await expect(setRoundTeamPoints(db, 'org', { ...base(c), nonsense: 1 } as never, u())).rejects.toThrow(/not a team points setting/);
    const saved = await setRoundTeamPoints(db, 'org', { ...base(c), source: 'aggregate', count: 2 }, u());
    expect(saved).toMatchObject({ source: 'aggregate', aggregate: { count: 2, scoring: 'net', places: [1] } });
    expect((await tRef(c).collection('activity').where('type', '==', 'round_team_points_changed').get()).size).toBe(1);
  });
  it('is provisional while the round is played and final when it ends: the lower team total wins the points', async () => {
    const c = await aggregateRoundSetup();
    await start(c);
    for (let h = 1; h <= 3; h++) {
      await score(c, 'p1', h, 4);
      await score(c, 'p3', h, 6);
      await score(c, 'p2', h, 3);
      await score(c, 'p4', h, 5);
    }
    const live = (await roundTeams(c))!;
    expect(live.source).toBe('aggregate');
    // Best score of each team: Aces' p1 (even), Birdies' p2 (3 under).
    expect(live.aggregate.teams.find((t: { teamId: string }) => t.teamId === c.B)).toMatchObject({ total: -3 });
    expect(live.totals[c.B]).toEqual({ points: 0, projected: 2, remaining: 2 });
    expect(live.totals[c.A]).toEqual({ points: 0, projected: 1, remaining: 2 });
    for (let h = 4; h <= 18; h++) {
      for (const [p, s] of [['p1', 4], ['p3', 6], ['p2', 3], ['p4', 5]] as const) await score(c, p, h, s);
    }
    await score(c, 'p5', 1, 4);
    await markIncomplete(db, 'org', { ...base(c), allMissing: true }, u());
    await endRound(db, 'org', base(c), u());
    const done = (await roundTeams(c))!;
    expect(done.totals[c.B]).toEqual({ points: 2, projected: 2, remaining: 0 });
    // Second place pays one point.
    expect(done.totals[c.A]).toEqual({ points: 1, projected: 1, remaining: 0 });
    expect((await tourTeams(c)).teams[0]).toMatchObject({ name: 'Birdies', points: 2 });
  }, 120000);
  it('splits the points when the teams tie', async () => {
    const c = await aggregateRoundSetup();
    await start(c);
    for (const [p, s] of [['p1', 4], ['p2', 4]] as const) await score(c, p, 1, s);
    const doc = (await roundTeams(c))!;
    // p3 and p4 have not scored: a place nobody filled yet counts as the worst score, so the teams still tie on their best.
    expect(doc.totals[c.A].projected).toBe(1.5);
    expect(doc.totals[c.B].projected).toBe(1.5);
  });
});
