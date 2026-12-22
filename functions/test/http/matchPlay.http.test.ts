import { describe, expect, it } from 'vitest';

import { createDoc, joinedPlayer, newTrip, ok, readDoc, refused, signUp, waitForDoc, writeDoc } from './helpers';

// Match play over HTTP with real sign-in tokens and the real security rules: set a singles match in a group, play a hole,
// concede it, and see who can read what.

const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));

describe('match play', { timeout: 120_000 }, () => {
  it('runs a singles match with a concession, and keeps the rules for who may do what', async () => {
    const trip = await newTrip({ visibility: 'public' });
    const a = await joinedPlayer(trip, 'a');
    const b = await joinedPlayer(trip, 'b');
    const outsider = await joinedPlayer(trip, 'outsider');
    const spectator = await signUp('watcher');
    const tid = trip.tournamentId;
    const round = await ok(trip.organizer, 'createRound', { tournamentId: tid, date: '2026-11-14', holesPlanned: 18, course: { name: 'C', holes } });
    const ids = { tournamentId: tid, roundId: round.id as string };
    const base = `tournaments/${tid}/rounds/${round.id}`;
    const set = await ok(trip.organizer, 'setGroups', {
      ...ids,
      groups: [{ playerIds: [a.uid, b.uid], matches: [{ sides: [{ playerIds: [a.uid] }, { playerIds: [b.uid] }] }] }, { playerIds: [outsider.uid] }],
    });
    const groupId = set.groups[0].id as string;
    const matchId = set.groups[0].matches[0].id as string;

    await refused(a, 'setRoundMatch', { ...ids, enabled: true }, 'PERMISSION_DENIED');
    await refused(trip.organizer, 'setRoundMatch', { ...ids, enabled: true, scoring: 'best' }, 'INVALID_ARGUMENT');
    expect(await ok(trip.organizer, 'setRoundMatch', { ...ids, enabled: true, scoring: 'gross', pointsMode: 'three' })).toMatchObject({ enabled: true, pointsMode: 'three' });
    await ok(trip.organizer, 'startRound', ids);

    const time = Date.now();
    for (const [who, strokes] of [[a, 3], [b, 6]] as const) {
      const id = `${who.uid}_1_${time}`;
      expect(await createDoc(who, base, 'submissions', id, { playerId: who.uid, hole: 1, strokes, kind: 'played', groupId, enteredBy: who.uid, clientTime: time })).toBe(200);
    }
    const first = await waitForDoc(b, `${base}/standings/match`, (d) => (d.matches as any[]).some((m) => m.result?.holes?.[0]?.complete === true));
    expect(JSON.stringify(first.data)).toContain('"via"');

    // The player who loses the hole concedes it anyway (the other player made 6); it goes to the other side.
    const concession = { ...ids, groupId, matchId, hole: 1, side: 0 };
    await refused(outsider, 'concedeHole', concession, 'PERMISSION_DENIED');
    await refused(spectator, 'concedeHole', concession, 'PERMISSION_DENIED');
    await refused(null, 'concedeHole', concession, 'UNAUTHENTICATED');
    expect(await ok(a, 'concedeHole', concession)).toMatchObject({ changed: true, hole: 1 });
    const after = await waitForDoc(b, `${base}/standings/match`, (d) => (d.matches as any[]).some((m) => m.result?.holes?.[0]?.via === 'concession'));
    expect((after.data!.matches as any[])[0].result.holes[0].winner).toBe(1);

    // The spectator sees the match standing; the concession records stay with the roster.
    expect((await readDoc(spectator, `${base}/standings/match`)).http).toBe(200);
    expect((await readDoc(null, `${base}/standings/match`)).http).toBeGreaterThanOrEqual(400);
    const record = `${base}/concessions/${matchId}_1`;
    expect((await readDoc(b, record)).http).toBe(200);
    expect((await readDoc(spectator, record)).http).toBeGreaterThanOrEqual(400);
    expect(await writeDoc(trip.organizer, record)).toBe(403);

    expect(await ok(b, 'undoConcession', { ...ids, groupId, matchId, hole: 1 })).toMatchObject({ changed: true });
    await refused(b, 'setMatchDecision', { ...ids, matchId, part: 'total', decision: 'leader' }, 'PERMISSION_DENIED');
    // The round cannot end while a part of the match is not finished and nobody has decided what it is worth.
    await ok(trip.organizer, 'markIncomplete', { ...ids, allMissing: true });
    const message = await refused(trip.organizer, 'endRound', ids, 'FAILED_PRECONDITION');
    expect(message).toMatch(/match parts are not finished/);
    await ok(trip.organizer, 'endRound', { ...ids, matchDecisionAll: 'leader' });
    const ended = await waitForDoc(b, `${base}/standings/match`, (d) => d.ended === true);
    expect((ended.data!.matches as any[])[0].result.points).toEqual([2.5, 0.5]); // front and total to the leader, the back nine (never started) split
  });
});
