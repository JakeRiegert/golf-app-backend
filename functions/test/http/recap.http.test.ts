import { describe, expect, it } from 'vitest';

import { createDoc, joinedPlayer, newTrip, ok, readDoc, refused, signUp, waitForDoc } from './helpers';

// The round recap over HTTP with real sign-in tokens and the real security rules: built when the round ends, read by the
// roster, and shown to a spectator of a public tournament in part only.

const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));
const TIME = Date.now() - 30_000;

describe('the round recap', { timeout: 120_000 }, () => {
  it('is built when the round ends; the roster reads all of it, a spectator only the summary', async () => {
    const trip = await newTrip({ visibility: 'public' });
    const a = await joinedPlayer(trip, 'a');
    const b = await joinedPlayer(trip, 'b');
    const stranger = await signUp('watcher');
    const tid = trip.tournamentId;
    const round = await ok(trip.organizer, 'createRound', { tournamentId: tid, date: '2026-11-14', holesPlanned: 9, course: { name: 'C', holes } });
    const set = await ok(trip.organizer, 'setGroups', { tournamentId: tid, roundId: round.id, groups: [{ playerIds: [a.uid, b.uid] }] });
    const g = set.groups[0].id as string;
    const base = `tournaments/${tid}/rounds/${round.id}`;

    for (let hole = 1; hole <= 9; hole++) {
      for (const [who, strokes] of [[a, 4], [b, hole === 3 ? 6 : 5]] as const) {
        const id = `${who.uid}_${hole}_${TIME + hole}`;
        expect(await createDoc(a, base, 'submissions', id, { playerId: who.uid, hole, strokes, kind: 'played', groupId: g, enteredBy: a.uid, clientTime: TIME + hole })).toBe(200);
        await waitForDoc(a, `${base}/scores/${id}`);
      }
    }
    // Nothing yet while the round is live.
    expect((await readDoc(a, `${base}/recap/summary`)).http).toBe(404);

    // Only an admin can rebuild, and not a live round.
    await refused(a, 'rebuildRecap', { tournamentId: tid, roundId: round.id }, 'PERMISSION_DENIED');
    await refused(trip.organizer, 'rebuildRecap', { tournamentId: tid, roundId: round.id }, 'FAILED_PRECONDITION');

    await ok(trip.organizer, 'endRound', { tournamentId: tid, roundId: round.id });

    const summary = await readDoc(b, `${base}/recap/summary`);
    expect(summary.http).toBe(200);
    expect(summary.data).toMatchObject({ players: 2, finished: 2, holesInPlay: 9 });
    expect((summary.data!.winner as any).gross.playerIds).toEqual([a.uid]);
    expect(summary.data!.toughest).toEqual([3]);

    for (const path of [`${base}/recap/hole_3`, `${base}/recap/player_${a.uid}`, `${base}/recap/player_${b.uid}`]) {
      expect((await readDoc(a, path)).http).toBe(200);
      expect((await readDoc(trip.organizer, path)).http).toBe(200);
      expect((await readDoc(stranger, path)).http).toBeGreaterThanOrEqual(400);
    }
    // The spectator sees the summary of the public tournament.
    expect((await readDoc(stranger, `${base}/recap/summary`)).http).toBe(200);
    expect((await readDoc(null, `${base}/recap/summary`)).http).toBeGreaterThanOrEqual(400);

    // An admin can rebuild it on demand.
    expect(await ok(trip.organizer, 'rebuildRecap', { tournamentId: tid, roundId: round.id })).toMatchObject({ roundId: round.id, documents: 12 });
  });
});
