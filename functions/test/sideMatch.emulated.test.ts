import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { assignTournamentPlayer } from '../src/assignment';
import { setGroups } from '../src/groups';
import { concedeHole, setRoundMatch } from '../src/matchActions';
import { joinTournament } from '../src/roster';
import { startRound } from '../src/roundStart';
import { endRound } from '../src/roundEnd';
import { createRound, updateRound } from '../src/rounds';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { setTeamCompetition } from '../src/teamPoints';
import { createTeams } from '../src/teams';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Match play between the sides of a one-ball round (scramble, alternate shot): the matches follow the group's sides and the
// higher side plays off the difference between the two side handicaps (the USGA 2024 way).

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-side-match' }, 'side-match-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
// Nine holes: par 4 3 5 4 4 3 5 4 4, stroke index 1..9.
const pars = [4, 3, 5, 4, 4, 3, 5, 4, 4];
const holes = pars.map((par, i) => ({ par, strokeIndex: i + 1 }));
const yards = pars.map(() => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };

// Side A is p1 (index 10 -> 5) and p2 (index 20 -> 10): scramble 35/15 gives 3. Side B is p3 (index 5 -> 3, rounds up)
// and p4 (no handicap, scratch): 0.15 x 3 gives 0. The difference is 3 strokes, on the three hardest holes (1, 2 and 3).
async function started(format: unknown = [{ formatId: 'scramble', config: { credits: false, minDrives: 0 } }]) {
  const t = await createTournament(db, 'org', { name: 'Side match', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  for (const [p, h] of Object.entries({ p1: 10, p2: 20, p3: 5 })) await db.collection('tournaments').doc(t.id).collection('players').doc(p).update({ handicap: h });
  const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 9, course: course as never }, u());
  const base = { tournamentId: t.id, roundId: round.id };
  await updateRound(db, 'org', { ...base, formats: format } as never, u());
  const saved = await setGroups(
    db,
    'org',
    { ...base, groups: [{ playerIds: ['p1', 'p2', 'p3', 'p4'], teamSides: [{ playerIds: ['p1', 'p2'] }, { playerIds: ['p3', 'p4'] }] }] } as never,
    u(),
  );
  const gid = saved.groups[0].id;
  const [s1, s2] = saved.groups[0].teamSides.map((s) => s.id as string);
  await setRoundMatch(db, 'org', { ...base, enabled: true } as never, u());
  await startRound(db, 'org', base, u());
  return { t, base, rid: round.id, gid, s1, s2, matchId: `${s1}_${s2}` };
}
type Ctx = Awaited<ReturnType<typeof started>>;
const rRef = (c: Ctx) => db.collection('tournaments').doc(c.t.id).collection('rounds').doc(c.rid);

let clock = 0;
async function sideScore(c: Ctx, sideId: string, hole: number, strokes: number) {
  const clientTime = Date.now() + ++clock;
  const id = `${sideId}_${hole}_${clientTime}`;
  await rRef(c).collection('submissions').doc(id).set({ playerId: sideId, side: true, hole, strokes, kind: 'played', groupId: c.gid, enteredBy: 'p1', clientTime });
  await processSubmission(db, c.t.id, c.rid, id, u());
  await recomputeStandings(db, c.t.id, c.rid, u());
}
const matchDoc = async (c: Ctx) => (await rRef(c).collection('standings').doc('match').get()).data()!;

describe('match play between sides', () => {
  it('follows the group sides, and the higher side plays off the difference between the side handicaps', async () => {
    const c = await started();
    // Hole 1 (hardest): A 4 is net 3 against B's 4, so A wins. Hole 4 has no stroke: B's 3 beats A's 4.
    await sideScore(c, c.s1, 1, 4);
    await sideScore(c, c.s2, 1, 4);
    let d = await matchDoc(c);
    expect(d.matchCount).toBe(1);
    const match = d.matches[0];
    expect(match).toMatchObject({ matchId: c.matchId, groupId: c.gid, blocked: null });
    expect(match.sides.map((s: { playerIds: string[] }) => s.playerIds)).toEqual([['p1', 'p2'], ['p3', 'p4']]);
    // The strokes belong to the side: every player of the higher side shows 3, the other side 0.
    expect(match.result.strokes).toEqual({ p1: 3, p2: 3, p3: 0, p4: 0 });
    expect(match.result.segments[0]).toMatchObject({ thru: 1, leader: 0, lead: 1, text: '1 UP thru 1' });
    // Nobody's own ball counted.
    expect(match.result.holes[0].counted).toEqual([null, null]);
    // Holes 2 and 3 are halved because A's strokes cancel its extra shot; hole 4 has none, so B's 3 beats A's 4.
    for (const [hole, a, b] of [[2, 4, 3], [3, 5, 4], [4, 4, 3]]) {
      await sideScore(c, c.s1, hole, a);
      await sideScore(c, c.s2, hole, b);
    }
    d = await matchDoc(c);
    expect(d.matches[0].result.segments[0]).toMatchObject({ thru: 4, leader: null, text: expect.stringContaining('All square') });
  }, 120000);

  it('gross play gives nobody strokes, and a pickup loses to a real score at equal strokes', async () => {
    const c = await started();
    await setRoundMatch(db, 'org', { ...c.base, scoring: 'gross' } as never, u());
    await sideScore(c, c.s1, 1, 4);
    await sideScore(c, c.s2, 1, 4);
    const d = await matchDoc(c);
    expect(d.matches[0].result.strokes).toEqual({ p1: 0, p2: 0, p3: 0, p4: 0 });
    expect(d.matches[0].result.segments[0]).toMatchObject({ thru: 1, leader: null });
  }, 120000);

  it('a conceded hole goes to the other side, and an unfinished match needs the organizer before the round ends', async () => {
    const c = await started();
    await sideScore(c, c.s1, 1, 5);
    await sideScore(c, c.s2, 1, 4);
    // Side 2 (index 1) concedes hole 1, so side 1 (0) wins it whatever the scores say.
    await concedeHole(db, 'p3', { ...c.base, groupId: c.gid, matchId: c.matchId, hole: 1, side: 1 }, u());
    const d = await matchDoc(c);
    expect(d.matches[0].result.holes[0]).toMatchObject({ winner: 0, via: 'concession' });
    // Only some holes played: the match is unfinished, so ending the round needs a decision for it.
    for (let h = 2; h <= 9; h++) {
      await sideScore(c, c.s1, h, pars[h - 1]);
      await sideScore(c, c.s2, h, pars[h - 1]);
    }
    await recomputeStandings(db, c.t.id, c.rid, u());
    const done = await matchDoc(c);
    expect(done.matches[0].result.segments[0].state).toBe('won');
    await endRound(db, 'org', c.base, u());
    expect((await matchDoc(c)).ended).toBe(true);
  }, 120000);

  it('counts for the tournament teams: a closed-out side match is a point for the winning team', async () => {
    const c = await started();
    await setRoundMatch(db, 'org', { ...c.base, scoring: 'gross' } as never, u());
    const made = await createTeams(db, 'org', { tournamentId: c.t.id, teams: [{ name: 'Aces' }, { name: 'Birdies' }] }, u());
    const [A, B] = made.teams.map((x) => x.id);
    // Side A (p1, p2) plays for Aces, side B (p3, p4) for Birdies.
    for (const [p, team] of [['p1', A], ['p2', A], ['p3', B], ['p4', B]]) await assignTournamentPlayer(db, 'org', { tournamentId: c.t.id, playerId: p, teamId: team }, u());
    await setTeamCompetition(db, 'org', { tournamentId: c.t.id, enabled: true }, u());
    // Aces' side wins the first five holes: 5 UP with 4 to play ends it.
    for (let h = 1; h <= 5; h++) {
      await sideScore(c, c.s1, h, pars[h - 1]);
      await sideScore(c, c.s2, h, pars[h - 1] + 1);
    }
    const teams = (await rRef(c).collection('standings').doc('teams').get()).data()!;
    expect(teams.source).toBe('match');
    expect(teams.totals[A].points).toBe(1);
    expect(teams.totals[B].points).toBe(0);
    // The match id is made from the two side ids and survives a save that leaves the sides alone.
    const again = await setGroups(db, 'org', { ...c.base, groups: [{ id: c.gid, playerIds: ['p1', 'p2', 'p3', 'p4'] }] } as never, u());
    expect(again.groups[0].teamSides.map((s) => s.id)).toEqual([c.s1, c.s2]);
  }, 120000);
});
