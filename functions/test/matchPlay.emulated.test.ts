import { initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setGroups } from '../src/groups';
import { concedeHole, setMatchDecision, setRoundMatch, undoConcession } from '../src/matchActions';
import { joinTournament } from '../src/roster';
import { endRound, markIncomplete } from '../src/roundEnd';
import { startRound } from '../src/roundStart';
import { createRound } from '../src/rounds';
import { recomputeStandings } from '../src/standings';
import { processSubmission } from '../src/submissions';
import { createTournament } from '../src/tournaments';
import { UsageTracker } from '../src/usage';

// Needs the Firestore emulator: run via `npm run test:emulated`.
// Match play (match.ts, matchActions.ts, the end-of-round decisions in roundEnd.ts).

let db: Firestore;

beforeAll(() => {
  db = getFirestore(initializeApp({ projectId: 'demo-golf-match-play' }, 'match-play-test'));
});

beforeEach(async () => {
  await db.recursiveDelete(db.collection('tournaments'));
  await db.recursiveDelete(db.collection('inviteCodes'));
});

const u = () => new UsageTracker();
const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const yards = Array.from({ length: 18 }, () => 350);
const course = { name: 'C', holes, tees: [{ id: 'blue', name: 'Blue', yards, men: { rating: 72, slope: 113 } }] };

// One foursome with two singles matches: p1 v p2 and p3 v p4. 18 holes, gross, the point per match mode unless told.
async function setup(settings: Record<string, unknown> = {}) {
  const t = await createTournament(db, 'org', { name: 'Cup', startDate: '2026-11-13', endDate: '2026-11-20' }, u());
  for (const p of ['p1', 'p2', 'p3', 'p4', 'p5']) await joinTournament(db, p, { inviteCode: t.inviteCode }, u());
  const round = await createRound(db, 'org', { tournamentId: t.id, date: '2026-11-14', holesPlanned: 18, course: course as never }, u());
  await setGroups(
    db,
    'org',
    {
      tournamentId: t.id,
      roundId: round.id,
      groups: [
        {
          playerIds: ['p1', 'p2', 'p3', 'p4'],
          matches: [{ sides: [{ playerIds: ['p1'] }, { playerIds: ['p2'] }] }, { sides: [{ playerIds: ['p3'] }, { playerIds: ['p4'] }] }],
        },
        { playerIds: ['p5'] },
      ],
    } as never,
    u(),
  );
  const ctx = { tid: t.id, rid: round.id, gid: '', m1: '', m2: '' };
  const groups = await db.collection('tournaments').doc(t.id).collection('rounds').doc(round.id).collection('groups').get();
  const foursome = groups.docs.find((g) => (g.data().playerIds as string[]).includes('p1'))!;
  ctx.gid = foursome.id;
  [ctx.m1, ctx.m2] = (foursome.data().matches as { id: string }[]).map((m) => m.id);
  await setRoundMatch(db, 'org', { tournamentId: t.id, roundId: round.id, enabled: true, scoring: 'gross', ...settings }, u());
  return ctx;
}

type Ctx = Awaited<ReturnType<typeof setup>>;
const roundRef = (c: Ctx) => db.collection('tournaments').doc(c.tid).collection('rounds').doc(c.rid);
const roundDoc = async (c: Ctx) => (await roundRef(c).get()).data()!;
const matchDoc = async (c: Ctx) => (await roundRef(c).collection('standings').doc('match').get()).data();
const matchOf = async (c: Ctx, matchId: string) => (await matchDoc(c))!.matches.find((m: { matchId: string }) => m.matchId === matchId);
const feedOf = async (c: Ctx, type: string) =>
  (await db.collection('tournaments').doc(c.tid).collection('activity').where('type', '==', type).get()).docs.map((d) => d.data());
const start = (c: Ctx) => startRound(db, 'org', { tournamentId: c.tid, roundId: c.rid }, u());
const base = (c: Ctx) => ({ tournamentId: c.tid, roundId: c.rid });

let clock = 0;
async function score(c: Ctx, playerId: string, hole: number, strokes: number, kind: 'played' | 'pickup' = 'played') {
  const clientTime = Date.now() + ++clock;
  const id = `${playerId}_${hole}_${clientTime}`;
  const groups = await roundRef(c).collection('groups').get();
  const groupId = groups.docs.find((g) => (g.data().playerIds as string[]).includes(playerId))!.id;
  await roundRef(c).collection('submissions').doc(id).set({ playerId, hole, strokes, kind, groupId, enteredBy: playerId, clientTime });
  await processSubmission(db, c.tid, c.rid, id, u());
  await recomputeStandings(db, c.tid, c.rid, u());
}
// Both players of a singles match score the same hole.
const playHole = async (c: Ctx, a: string, b: string, hole: number, sa: number, sb: number) => {
  await score(c, a, hole, sa);
  await score(c, b, hole, sb);
};

describe('setting match play for a round', () => {
  it('turns it on, keeps the other settings when one is changed, and says so in the feed', async () => {
    const c = await setup();
    expect(await roundDoc(c)).toMatchObject({ match: { enabled: true, scoring: 'gross', pointsMode: 'one', values: { front: 1, back: 1, total: 1 }, allowance: 1 } });
    const next = await setRoundMatch(db, 'org', { ...base(c), pointsMode: 'three', values: { total: 2 } }, u());
    expect(next).toMatchObject({ enabled: true, scoring: 'gross', pointsMode: 'three', values: { front: 1, back: 1, total: 2 } });
    const events = await feedOf(c, 'match_settings_changed');
    expect(events).toHaveLength(2);
    const change = events.find((e) => e.data.to.pointsMode === 'three')!;
    expect(change.data.from).toMatchObject({ pointsMode: 'one' });
  });

  it('changes nothing, and logs nothing, when the settings are the same', async () => {
    const c = await setup();
    await setRoundMatch(db, 'org', { ...base(c), scoring: 'gross' }, u());
    expect(await feedOf(c, 'match_settings_changed')).toHaveLength(1);
  });

  it('refuses a player, a bad value and an unknown setting', async () => {
    const c = await setup();
    await expect(setRoundMatch(db, 'p1', { ...base(c), scoring: 'net' }, u())).rejects.toThrow(/organizer or co-admin/);
    await expect(setRoundMatch(db, 'org', { ...base(c), scoring: 'stableford' }, u())).rejects.toThrow(/scoring/);
    await expect(setRoundMatch(db, 'org', { ...base(c), pointsMode: 'five' }, u())).rejects.toThrow(/pointsMode/);
    await expect(setRoundMatch(db, 'org', { ...base(c), values: { total: 0.3 } }, u())).rejects.toThrow(/values.total/);
    await expect(setRoundMatch(db, 'org', { ...base(c), values: { total: 11 } }, u())).rejects.toThrow(/values.total/);
    await expect(setRoundMatch(db, 'org', { ...base(c), allowance: 1.2 }, u())).rejects.toThrow(/allowance/);
    await expect(setRoundMatch(db, 'org', { ...base(c), enabled: 'yes' as never }, u())).rejects.toThrow(/enabled/);
    await expect(setRoundMatch(db, 'org', { ...base(c), bogus: 1 } as never, u())).rejects.toThrow(/not a match setting/);
    expect((await roundDoc(c)).match.scoring).toBe('gross');
  });

  it('can be turned off', async () => {
    const c = await setup();
    await start(c);
    await playHole(c, 'p1', 'p2', 1, 3, 4);
    expect(await matchDoc(c)).toBeDefined();
    await setRoundMatch(db, 'org', { ...base(c), enabled: false }, u());
    expect((await roundDoc(c)).match.enabled).toBe(false);
  });
});

describe('the results while the round is played', () => {
  it('works out each match from the scores, in the standings document', async () => {
    const c = await setup({ pointsMode: 'three' });
    await start(c);
    for (const hole of [1, 2, 3]) {
      await playHole(c, 'p1', 'p2', hole, 3, 4);
      await playHole(c, 'p3', 'p4', hole, 4, 4);
    }
    const one = await matchOf(c, c.m1);
    expect(one.result.segments.map((s: { key: string }) => s.key)).toEqual(['front', 'back', 'total']);
    expect(one.result.segments[0]).toMatchObject({ state: 'inProgress', thru: 3, leader: 0, lead: 3, text: '3 UP thru 3' });
    expect((await matchOf(c, c.m2)).result.segments[0]).toMatchObject({ leader: null, text: 'All square thru 3' });
    const doc = await matchDoc(c);
    expect(doc).toMatchObject({ formatId: 'match', provisional: true, matchCount: 2, pending: [] });
    expect(doc!.settings).toMatchObject({ pointsMode: 'three', scoring: 'gross' });
  });

  it('settles a part when it closes out, and the winners get the points', async () => {
    const c = await setup({ pointsMode: 'three' });
    await start(c);
    for (const hole of [1, 2, 3, 4, 5]) await playHole(c, 'p1', 'p2', hole, 3, 4);
    const front = (await matchOf(c, c.m1)).result.segments[0];
    expect(front).toMatchObject({ state: 'won', margin: '5&4', points: [1, 0] });
    const doc = await matchDoc(c);
    expect(doc!.players.p1).toMatchObject({ points: 1, won: 1 });
    expect(doc!.players.p2).toMatchObject({ points: 0, lost: 1 });
  });

  it('leaves a player who is in no match out of the results', async () => {
    const c = await setup();
    await start(c);
    await score(c, 'p5', 1, 4);
    expect(await matchDoc(c)).toMatchObject({ matchCount: 2 });
    expect((await matchDoc(c))!.players.p5).toBeUndefined();
  });
});

describe('changing the pairings while the round is played', () => {
  const pair = (a: string, b: string, id?: string) => ({ ...(id ? { id } : {}), sides: [{ playerIds: [a] }, { playerIds: [b] }] });
  const regroup = async (c: Ctx, matches: unknown[]) => {
    const other = (await roundRef(c).collection('groups').where('order', '==', 2).get()).docs[0];
    return setGroups(db, 'org', { ...base(c), groups: [{ id: c.gid, playerIds: ['p1', 'p2', 'p3', 'p4'], matches }, { id: other.id, playerIds: ['p5'] }] } as never, u());
  };

  it('rebuilds the board straight away', async () => {
    const c = await setup();
    await start(c);
    await playHole(c, 'p1', 'p2', 1, 4, 5);
    await regroup(c, [pair('p1', 'p3', c.m1)]);
    const board = (await matchDoc(c))!;
    expect(board.matchCount).toBe(1);
    expect(board.matches[0].sides).toEqual([{ playerIds: ['p1'] }, { playerIds: ['p3'] }]);
    await regroup(c, []);
    expect((await matchDoc(c))!.matchCount).toBe(0);
  });

  it('keeps a match id only while the same players face each other, so a concession never moves to someone else', async () => {
    const c = await setup();
    await start(c);
    await concedeHole(db, 'org', { ...base(c), groupId: c.gid, matchId: c.m1, hole: 1, side: 0 }, u());
    const kept = await regroup(c, [pair('p1', 'p2', c.m1), pair('p3', 'p4', c.m2)]);
    expect(kept.groups[0].matches.map((m) => m.id)).toEqual([c.m1, c.m2]);
    const changed = await regroup(c, [pair('p3', 'p2', c.m1), pair('p1', 'p4', c.m2)]);
    const ids = changed.groups[0].matches.map((m) => m.id);
    expect(ids).not.toContain(c.m1);
    expect(ids).not.toContain(c.m2);
    expect((await matchOf(c, ids[0]!)).result.holes[0].conceded).toBeNull();
  });
});

describe('conceding a hole', () => {
  it('gives the hole to the other side whatever the scores say, and keeps the scores', async () => {
    const c = await setup();
    await start(c);
    // p1 made a 3 and p2 a 6, but p1 conceded: p2 wins the hole.
    await playHole(c, 'p1', 'p2', 1, 3, 6);
    expect((await matchOf(c, c.m1)).result.holes[0]).toMatchObject({ winner: 0, via: 'score' });
    await expect(concedeHole(db, 'p1', { ...base(c), groupId: c.gid, matchId: c.m1, hole: 1, side: 0 }, u())).resolves.toMatchObject({ changed: true });
    const hole = (await matchOf(c, c.m1)).result.holes[0];
    expect(hole).toMatchObject({ winner: 1, via: 'concession', conceded: 0, nets: [3, 6] });
    // Both cards still hold what was typed (stroke play and skins are untouched).
    const card = (await roundRef(c).collection('cards').doc('p1').get()).data()!;
    expect(card.holes['1'].strokes).toBe(3);
    const [event] = await feedOf(c, 'hole_conceded');
    expect(event).toMatchObject({ level: 'all', actorId: 'p1', data: { hole: 1, matchId: c.m1, side: 0, playerIds: ['p1'] } });
  });

  it('works before the hole is played, and any member of the group may record it', async () => {
    const c = await setup();
    await start(c);
    // p4 (in the other match of the same group) records p2 conceding hole 5.
    await concedeHole(db, 'p4', { ...base(c), groupId: c.gid, matchId: c.m1, hole: 5, side: 1 }, u());
    expect((await matchOf(c, c.m1)).result.holes.find((h: { hole: number }) => h.hole === 5)).toMatchObject({ complete: true, winner: 0, via: 'concession' });
  });

  it('is saying the same thing twice a no-op, and the other side cannot take the hole back by conceding it too', async () => {
    const c = await setup();
    await start(c);
    const input = { ...base(c), groupId: c.gid, matchId: c.m1, hole: 2, side: 0 };
    await concedeHole(db, 'p1', input, u());
    await expect(concedeHole(db, 'p1', input, u())).resolves.toMatchObject({ changed: false });
    expect(await feedOf(c, 'hole_conceded')).toHaveLength(1);
    await expect(concedeHole(db, 'p2', { ...input, side: 1 }, u())).rejects.toThrow(/Take that back first/);
  });

  it('can be taken back', async () => {
    const c = await setup();
    await start(c);
    await playHole(c, 'p1', 'p2', 1, 3, 6);
    const input = { ...base(c), groupId: c.gid, matchId: c.m1, hole: 1 };
    await concedeHole(db, 'p1', { ...input, side: 0 }, u());
    await expect(undoConcession(db, 'p1', input, u())).resolves.toMatchObject({ changed: true });
    expect((await matchOf(c, c.m1)).result.holes[0]).toMatchObject({ winner: 0, via: 'score', conceded: null });
    await expect(undoConcession(db, 'p1', input, u())).resolves.toMatchObject({ changed: false });
    expect(await feedOf(c, 'concession_undone')).toHaveLength(1);
  });

  it('is refused for someone outside the group, a hole out of play, a missing match, a round that is not on, or match play off', async () => {
    const c = await setup();
    const input = { ...base(c), groupId: c.gid, matchId: c.m1, hole: 1, side: 0 };
    await expect(concedeHole(db, 'p1', input, u())).rejects.toThrow(/is scheduled/);
    await start(c);
    await expect(concedeHole(db, 'p5', input, u())).rejects.toThrow(/Only a player in this group/);
    await expect(concedeHole(db, 'stranger', input, u())).rejects.toThrow();
    await expect(concedeHole(db, 'p1', { ...input, hole: 19 }, u())).rejects.toThrow(/hole in play/);
    await expect(concedeHole(db, 'p1', { ...input, matchId: 'nope' }, u())).rejects.toThrow(/not in this group/);
    await expect(concedeHole(db, 'p1', { ...input, side: 2 }, u())).rejects.toThrow(/side/);
    await setRoundMatch(db, 'org', { ...base(c), enabled: false }, u());
    await expect(concedeHole(db, 'p1', input, u())).rejects.toThrow(/not turned on/);
  });

  it('after the round has ended only an organizer can change one, and it counts as an amendment', async () => {
    const c = await setup();
    await start(c);
    for (const hole of Array.from({ length: 18 }, (_, i) => i + 1)) {
      await playHole(c, 'p1', 'p2', hole, 4, 4);
      await playHole(c, 'p3', 'p4', hole, 4, 4);
    }
    await score(c, 'p5', 1, 4);
    await markIncomplete(db, 'org', { ...base(c), allMissing: true }, u());
    await endRound(db, 'org', base(c), u());
    const input = { ...base(c), groupId: c.gid, matchId: c.m1, hole: 18, side: 1 };
    await expect(concedeHole(db, 'p2', input, u())).rejects.toThrow(/only an organizer/);
    expect((await matchOf(c, c.m1)).result.segments[0]).toMatchObject({ state: 'halved', points: [0.5, 0.5] });
    await concedeHole(db, 'org', input, u());
    expect((await matchOf(c, c.m1)).result.segments[0]).toMatchObject({ state: 'won', margin: '1 UP', points: [1, 0] });
    expect((await roundDoc(c)).amendments).toBe(1);
  });
});

describe('ending a round with unfinished matches', () => {
  async function unfinished() {
    const c = await setup();
    await start(c);
    // Match 1: p1 is 2 UP after 3 holes. Match 2: all square after 3. Then the light goes.
    await playHole(c, 'p1', 'p2', 1, 3, 4);
    await playHole(c, 'p1', 'p2', 2, 3, 4);
    await playHole(c, 'p1', 'p2', 3, 4, 4);
    for (const hole of [1, 2, 3]) await playHole(c, 'p3', 'p4', hole, 4, 4);
    await score(c, 'p5', 1, 4);
    await markIncomplete(db, 'org', { ...base(c), allMissing: true }, u());
    return c;
  }

  it('is refused until the organizer chooses what happens to each unfinished part', async () => {
    const c = await unfinished();
    const error = await endRound(db, 'org', base(c), u()).catch((e) => e);
    expect(error.code).toBe('failed-precondition');
    expect(error.message).toMatch(/2 match parts are not finished/);
    expect(error.details.matchPending).toHaveLength(2);
    expect(error.details.matchPending[0]).toMatchObject({ part: 'total', thru: 3, of: 18, matchId: c.m1, leader: 0, lead: 2 });
    expect((await roundDoc(c)).status).toBe('live');
    await expect(endRound(db, 'org', { ...base(c), matchDecisionAll: 'maybe' }, u())).rejects.toThrow(/leader/);
    await expect(endRound(db, 'org', { ...base(c), matchDecisions: { [`${c.m1}_total`]: 'leader' } }, u())).rejects.toThrow(/1 match part is not finished/);
  });

  it('records the decisions, scores the parts and posts them in the round ended event', async () => {
    const c = await unfinished();
    await endRound(db, 'org', { ...base(c), matchDecisions: { [`${c.m1}_total`]: 'leader' }, matchDecisionAll: 'halve' }, u());
    const round = await roundDoc(c);
    expect(round.status).toBe('finalized');
    expect(round.matchDecisions[`${c.m1}_total`]).toMatchObject({ decision: 'leader', by: 'org' });
    expect(round.matchDecisions[`${c.m2}_total`]).toMatchObject({ decision: 'halve' });
    const doc = await matchDoc(c);
    expect(doc).toMatchObject({ ended: true, pending: [] });
    expect((await matchOf(c, c.m1)).result.segments[0]).toMatchObject({ state: 'unfinished', decision: 'leader', points: [1, 0] });
    expect((await matchOf(c, c.m2)).result.segments[0]).toMatchObject({ decision: 'halve', points: [0.5, 0.5] });
    const [ended] = await feedOf(c, 'round_ended');
    expect(ended.data.matchDecisions).toHaveLength(2);
  });

  it('lets the organizer change a decision later, but only for a part that was left unfinished', async () => {
    const c = await unfinished();
    await endRound(db, 'org', { ...base(c), matchDecisionAll: 'leader' }, u());
    await expect(setMatchDecision(db, 'p1', { ...base(c), matchId: c.m1, part: 'total', decision: 'drop' }, u())).rejects.toThrow(/organizer or co-admin/);
    await setMatchDecision(db, 'org', { ...base(c), matchId: c.m1, part: 'total', decision: 'drop' }, u());
    expect((await matchOf(c, c.m1)).result.segments[0]).toMatchObject({ decision: 'drop', points: [0, 0] });
    expect((await roundDoc(c)).amendments).toBe(1);
    const [event] = await feedOf(c, 'match_decision_set');
    expect(event.data).toMatchObject({ matchId: c.m1, part: 'total', from: 'leader', to: 'drop', thru: 3, of: 18 });
    await expect(setMatchDecision(db, 'org', { ...base(c), matchId: c.m1, part: 'front', decision: 'drop' }, u())).rejects.toThrow(/not in this round/);
    await expect(setMatchDecision(db, 'org', { ...base(c), matchId: c.m1, part: 'total', decision: 'nothing' }, u())).rejects.toThrow(/decision/);
  });

  it('cannot decide before the round has ended', async () => {
    const c = await unfinished();
    await expect(setMatchDecision(db, 'org', { ...base(c), matchId: c.m1, part: 'total', decision: 'drop' }, u())).rejects.toThrow(/has not ended/);
  });

  it('asks nothing when every match was played out', async () => {
    const c = await setup();
    await start(c);
    for (const hole of Array.from({ length: 18 }, (_, i) => i + 1)) {
      await playHole(c, 'p1', 'p2', hole, 4, 4);
      await playHole(c, 'p3', 'p4', hole, hole === 1 ? 3 : 4, 4);
    }
    await score(c, 'p5', 1, 4);
    await markIncomplete(db, 'org', { ...base(c), allMissing: true }, u());
    await endRound(db, 'org', base(c), u());
    expect((await matchOf(c, c.m1)).result.points).toEqual([0.5, 0.5]);
    expect((await matchOf(c, c.m2)).result.segments[0]).toMatchObject({ state: 'won', margin: '1 UP' });
  });
});
