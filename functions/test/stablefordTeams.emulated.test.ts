import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setGroups } from '../src/groups';
import { joinTournament } from '../src/roster';
import { startRound } from '../src/roundStart';
import { endRound, markIncomplete } from '../src/roundEnd';
import { createRound, updateRound } from '../src/rounds';
import { setRoundTeamPoints, setTeamCompetition } from '../src/teamPoints';
import { createTeams } from '../src/teams';
import { assignTournamentPlayer } from '../src/assignment';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Stableford as the source of team points (teamPoints.ts, teamRules.ts aggregateRound with higherIsBetter).

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-stableford-teams' }, 'stableford-teams-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };

// Teams A (p1, p3) and B (p2, p4), one group, nine holes, Stableford (gross, no handicap added) next to stroke play.
async function setup() {
  const t = await createTournament(db, 'org', { name: 'Club', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  const made = await createTeams(db, 'org', { tournamentId: t.id, teams: [{ name: 'Aces' }, { name: 'Birdies' }] }, u());
  const [A, B] = made.teams.map((x) => x.id);
  for (const [p, team] of [['p1', A], ['p3', A], ['p2', B], ['p4', B]]) await assignTournamentPlayer(db, 'org', { tournamentId: t.id, playerId: p, teamId: team }, u());
  const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 9, course: course as never }, u());
  await setGroups(db, 'org', { tournamentId: t.id, roundId: round.id, groups: [{ playerIds: ['p1', 'p2', 'p3', 'p4'] }] } as never, u());
  await setTeamCompetition(db, 'org', { tournamentId: t.id, enabled: true }, u());
  return { tid: t.id, rid: round.id, A, B };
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

const teamsDoc = async (c: Ctx) => (await tRef(c).collection('rounds').doc(c.rid).collection('standings').doc('teams').get()).data();
const stableford = [{ formatId: 'strokePlay' }, { formatId: 'stableford', config: { addHandicap: false, highHandicap: null } }];

describe('Stableford team aggregate', () => {
  it('needs Stableford on the round, and Stableford cannot be turned off while the teams count it', async () => {
    const c = await setup();
    await expect(setRoundTeamPoints(db, 'org', { ...base(c), source: 'aggregate', format: 'stableford' }, u())).rejects.toThrow(/Turn Stableford on/);
    await expect(setRoundTeamPoints(db, 'org', { ...base(c), source: 'aggregate', format: 'wolf' }, u())).rejects.toThrow(/format must be/);
    await updateRound(db, 'org', { ...base(c), formats: stableford } as never, u());
    const set = await setRoundTeamPoints(db, 'org', { ...base(c), source: 'aggregate', format: 'stableford', count: 2, places: [2] }, u());
    expect(set.aggregate).toMatchObject({ format: 'stableford', count: 2, places: [2] });
    await expect(updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'strokePlay' }] } as never, u())).rejects.toThrow(/count its Stableford/);
    await setRoundTeamPoints(db, 'org', { ...base(c), format: 'strokePlay' }, u());
    await updateRound(db, 'org', { ...base(c), formats: [{ formatId: 'strokePlay' }] } as never, u());
  }, 120000);

  it('adds each team\'s best Stableford totals, highest wins, and pays the places when the round ends', async () => {
    const c = await setup();
    await updateRound(db, 'org', { ...base(c), formats: stableford } as never, u());
    await setRoundTeamPoints(db, 'org', { ...base(c), source: 'aggregate', format: 'stableford', count: 2, places: [2] }, u());
    await startRound(db, 'org', base(c), u());
    // The course is par 4 on every hole, so these scores are: p1 and p2 and p4 29 points each (two birdies, two bogeys, five pars), p3 one over every hole 16. Aces 29 + 16 = 45, Birdies 29 + 29 = 58.
    const pars = [4, 4, 3, 5, 4, 4, 3, 5, 4];
    for (let h = 1; h <= 9; h++) {
      await score(c, 'p1', h, pars[h - 1]);
      await score(c, 'p3', h, pars[h - 1] + 1);
      await score(c, 'p2', h, pars[h - 1]);
      await score(c, 'p4', h, pars[h - 1]);
    }
    let d = await teamsDoc(c);
    expect(d?.aggregate).toMatchObject({ format: 'stableford', higherIsBetter: true, missingFormat: false });
    const total = (id: string) => (d!.aggregate.teams as { teamId: string; total: number }[]).find((t) => t.teamId === id)!.total;
    expect([total(c.A), total(c.B)]).toEqual([45, 58]);
    expect(d?.aggregate.leaders).toEqual([c.B]);
    expect(d?.totals[c.B]).toMatchObject({ points: 0, projected: 2 });
    await endRound(db, 'org', base(c), u());
    d = await teamsDoc(c);
    expect(d?.totals[c.B]).toMatchObject({ points: 2, projected: 2 });
    expect(d?.totals[c.A]).toMatchObject({ points: 0 });
  }, 300000);
});
