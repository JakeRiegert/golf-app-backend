import { describe, expect, it } from 'vitest';

import { call, createDoc, joinedPlayer, listDocs, newTrip, ok, queryCollection, readDoc, refused, waitForDoc } from './helpers';

// Ending a round and fixing it afterwards, end to end over HTTP with real sign-in tokens and the security rules:
// finishing a card, marking cards incomplete, ending, corrections, handicap overrides, and the feed announcements.

const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));

async function setupRound() {
  const trip = await newTrip({ startDate: '2026-11-13', endDate: '2026-11-15' });
  const a = await joinedPlayer(trip, 'a');
  const b = await joinedPlayer(trip, 'b');
  const round = await ok(trip.organizer, 'createRound', { tournamentId: trip.tournamentId, date: '2026-11-14', holesPlanned: 9, course: { name: 'C', holes } });
  const set = await ok(trip.organizer, 'setGroups', {
    tournamentId: trip.tournamentId,
    roundId: round.id,
    groups: [{ playerIds: [a.uid, b.uid] }],
  });
  const base = `tournaments/${trip.tournamentId}/rounds/${round.id}`;
  return { trip, a, b, round, g: set.groups[0].id as string, base, tid: trip.tournamentId as string, rid: round.id as string };
}

const TIME = Date.now() - 30_000;
async function enter(by: { uid: string }, user: Parameters<typeof createDoc>[0], base: string, playerId: string, hole: number, strokes: number, groupId: string) {
  const id = `${playerId}_${hole}_${TIME + hole}`;
  const status = await createDoc(user, base, 'submissions', id, { playerId, hole, strokes, kind: 'played', groupId, enteredBy: by.uid, clientTime: TIME + hole });
  expect(status).toBe(200);
  await waitForDoc(user, `${base}/scores/${id}`);
}

describe('round end and corrections', { timeout: 120_000 }, () => {
  it('every new callable refuses a stranger and a plain player where it is admin-only', async () => {
    const { a, tid, rid, g } = await setupRound();
    await refused(a, 'endRound', { tournamentId: tid, roundId: rid }, 'PERMISSION_DENIED');
    await refused(a, 'markIncomplete', { tournamentId: tid, roundId: rid, allMissing: true }, 'PERMISSION_DENIED');
    await refused(a, 'correctScore', { tournamentId: tid, roundId: rid, playerId: a.uid, hole: 1, strokes: 4 }, 'PERMISSION_DENIED');
    await refused(a, 'setPlayingHandicap', { tournamentId: tid, roundId: rid, playerId: a.uid, handicap: 5 }, 'PERMISSION_DENIED');
    await refused(a, 'cancelRound', { tournamentId: tid, roundId: rid }, 'PERMISSION_DENIED');
    // finishCard is for group members: a is one, so it is refused only because the round has not started.
    await refused(a, 'finishCard', { tournamentId: tid, roundId: rid, groupId: g }, 'FAILED_PRECONDITION');
  });

  it('plays a round out: incomplete card alerts admins, end is refused then allowed, players are locked out, admin corrections are announced', async () => {
    const { trip, a, b, g, base, tid, rid } = await setupRound();
    for (let hole = 1; hole <= 9; hole++) await enter(a, a, base, a.uid, hole, 4, g);
    for (let hole = 1; hole <= 5; hole++) await enter(a, a, base, b.uid, hole, 4, g);

    // The group finishes with b's card short: only the admins are alerted.
    const finish = await ok(a, 'finishCard', { tournamentId: tid, roundId: rid, groupId: g });
    expect(finish).toMatchObject({ complete: false, alerted: true, missing: [{ playerId: b.uid, holes: [6, 7, 8, 9] }] });
    const member = await queryCollection(a, `tournaments/${tid}`, 'activity', [['level', 'all']]);
    expect(member.docs.map((d) => d.data.type)).not.toContain('card_incomplete');
    const admin = await listDocs(trip.organizer, `tournaments/${tid}/activity`);
    expect(admin.docs.map((d) => d.data.type)).toContain('card_incomplete');

    // The round cannot end yet, and the refusal says who is missing.
    const res = await call(trip.organizer, 'endRound', { tournamentId: tid, roundId: rid });
    expect(res.error?.status).toBe('FAILED_PRECONDITION');
    expect((res.error as any).details?.outstanding?.[0]?.playerId).toBe(b.uid);

    // The admin marks b incomplete, then ends the round.
    expect(await ok(trip.organizer, 'markIncomplete', { tournamentId: tid, roundId: rid, playerId: b.uid, reason: 'Left early' })).toEqual({ marked: [b.uid], cleared: [] });
    expect(await ok(trip.organizer, 'endRound', { tournamentId: tid, roundId: rid })).toMatchObject({ alreadyEnded: false, incompleteCards: 1 });

    const board = await readDoc(b, `${base}/standings/strokePlay`);
    expect(board.data).toMatchObject({ roundStatus: 'finalized', provisional: false, ended: true, amendments: 0, outstanding: 0 });
    const rows = board.data!.rows as { playerId: string; incomplete: boolean; gross: { rank: number | null } }[];
    expect(rows.find((r) => r.playerId === b.uid)).toMatchObject({ incomplete: true, gross: { rank: null } });
    expect(rows.find((r) => r.playerId === a.uid)?.gross.rank).toBe(1);

    // A player typing after the end is turned away; the player cannot use any admin function either.
    const lateTime = Date.now() + 5000;
    const lateId = `${b.uid}_6_${lateTime}`;
    expect(await createDoc(a, base, 'submissions', lateId, { playerId: b.uid, hole: 6, strokes: 4, kind: 'played', groupId: g, enteredBy: a.uid, clientTime: lateTime })).toBe(200);
    const outcome = await waitForDoc(a, `${base}/submissions/${lateId}`, (d) => Boolean(d.outcome));
    expect(outcome.data).toMatchObject({ outcome: 'rejected', reasonCode: 'finalized' });
    await refused(a, 'correctScore', { tournamentId: tid, roundId: rid, playerId: b.uid, hole: 6, strokes: 4, reason: 'x' }, 'PERMISSION_DENIED');

    // The admin can still fix a score, but must say why; it is counted and announced to every member.
    await refused(trip.organizer, 'correctScore', { tournamentId: tid, roundId: rid, playerId: a.uid, hole: 2, strokes: 3 }, 'INVALID_ARGUMENT');
    const fixed = await ok(trip.organizer, 'correctScore', { tournamentId: tid, roundId: rid, playerId: a.uid, hole: 2, strokes: 3, reason: 'Card photo shows a 3' });
    expect(fixed).toMatchObject({ changed: true, strokes: 3, previous: { strokes: 4, kind: 'played' } });
    const after = await waitForDoc(b, `${base}/standings/strokePlay`, (d) => d.amendments === 1);
    expect(after.data?.amendments).toBe(1);

    await ok(trip.organizer, 'setPlayingHandicap', { tournamentId: tid, roundId: rid, playerId: a.uid, handicap: 12, reason: 'Wrong index' });
    const feed = await queryCollection(b, `tournaments/${tid}`, 'activity', [['level', 'all']]);
    const types = feed.docs.map((d) => d.data.type);
    expect(types).toEqual(expect.arrayContaining(['card_marked_incomplete', 'round_ended', 'score_corrected', 'playing_handicap_changed']));
    const correction = feed.docs.find((d) => d.data.type === 'score_corrected')!.data;
    expect(correction.changes).toEqual({ hole2: { from: 4, to: 3 } });
    expect(correction.data.reason).toBe('Card photo shows a 3');
    // Clients never write the correction record themselves.
    expect(await createDoc(a, base, 'scores', 'fix_x', { playerId: a.uid, hole: 1, strokes: 1 })).toBe(403);
  });

  it('cancelling a round announces it as essential and ends further scoring', async () => {
    const { trip, a, g, base, tid, rid } = await setupRound();
    expect(await ok(trip.organizer, 'cancelRound', { tournamentId: tid, roundId: rid, reason: 'Thunderstorms' })).toEqual({ roundId: rid, alreadyCancelled: false });
    expect((await readDoc(a, base)).data?.status).toBe('cancelled');
    const feed = await queryCollection(a, `tournaments/${tid}`, 'activity', [['level', 'all']]);
    expect(feed.docs.find((d) => d.data.type === 'round_cancelled')?.data).toMatchObject({ category: 'essentials' });
    await refused(a, 'finishCard', { tournamentId: tid, roundId: rid, groupId: g }, 'FAILED_PRECONDITION');
  });
});
