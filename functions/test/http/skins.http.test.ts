import { describe, expect, it } from 'vitest';

import { createDoc, joinedPlayer, newTrip, ok, readDoc, refused, signUp, waitForDoc, writeDoc } from './helpers';

// Field skins over HTTP with real sign-in tokens and the real security rules: set up, opt in, start, score, and who
// gets to see the money.

const holes = Array.from({ length: 18 }, (_, i) => ({ par: 4, strokeIndex: i + 1 }));

describe('field skins', { timeout: 120_000 }, () => {
  it('runs from setup to a paid skin, keeping the money from spectators', async () => {
    const trip = await newTrip({ visibility: 'public' });
    const a = await joinedPlayer(trip, 'a');
    const b = await joinedPlayer(trip, 'b');
    const spectator = await signUp('watcher');
    const tid = trip.tournamentId;
    const round = await ok(trip.organizer, 'createRound', { tournamentId: tid, date: '2026-11-14', holesPlanned: 9, course: { name: 'C', holes } });
    const set = await ok(trip.organizer, 'setGroups', { tournamentId: tid, roundId: round.id, groups: [{ playerIds: [a.uid, b.uid] }] });
    const groupId = set.groups[0].id as string;
    const ids = { tournamentId: tid, roundId: round.id as string };
    const base = `tournaments/${tid}/rounds/${round.id}`;

    await refused(a, 'setRoundSkins', { ...ids, enabled: true, entry: 10, acknowledged: true }, 'PERMISSION_DENIED');
    await refused(trip.organizer, 'setRoundSkins', { ...ids, enabled: true, entry: 10 }, 'FAILED_PRECONDITION');
    await refused(trip.organizer, 'setRoundSkins', { ...ids, enabled: true, entry: -1, acknowledged: true }, 'INVALID_ARGUMENT');
    expect(await ok(trip.organizer, 'setRoundSkins', { ...ids, enabled: true, entry: 10, scoring: 'gross', acknowledged: true })).toMatchObject({ entry: 10 });

    await ok(a, 'setSkinsEntry', { ...ids, in: true });
    await refused(a, 'setSkinsEntry', { ...ids, in: true, playerId: b.uid }, 'PERMISSION_DENIED');
    await refused(spectator, 'setSkinsEntry', { ...ids, in: true }, 'PERMISSION_DENIED');

    // The Start button wants an answer from everyone in a group.
    await refused(trip.organizer, 'startRound', ids, 'FAILED_PRECONDITION');
    await ok(trip.organizer, 'startRound', { ...ids, skinsAnswers: { [b.uid]: true } });
    await refused(a, 'setSkinsEntry', { ...ids, in: false }, 'FAILED_PRECONDITION');

    const time = Date.now();
    for (const [who, strokes] of [[a, 3], [b, 4]] as const) {
      const id = `${who.uid}_1_${time}`;
      expect(await createDoc(who, base, 'submissions', id, { playerId: who.uid, hole: 1, strokes, kind: 'played', groupId, enteredBy: who.uid, clientTime: time })).toBe(200);
    }
    const money = await waitForDoc(a, `${base}/skins/fieldMoney`, (d) => d.potCents === 2000 && d.perSkinCents === 2000);
    expect((money.data!.balances as any)[a.uid].net).toBe(1000);
    expect((money.data!.balances as any)[b.uid].net).toBe(-1000);

    // The spectator sees who won, and nothing about money.
    const field = await readDoc(spectator, `${base}/skins/field`);
    expect(field.http).toBe(200);
    expect((field.data!.holes as any)[0]).toMatchObject({ status: 'won', winnerId: a.uid });
    expect(JSON.stringify(field.data)).not.toMatch(/Cents|balances|entrants/);
    for (const path of [`${base}/skins/fieldMoney`, `${base}/private/skins`, `${base}/skinsEntries/${a.uid}`]) {
      expect((await readDoc(b, path)).http, path).toBe(200);
      expect((await readDoc(spectator, path)).http, path).toBeGreaterThanOrEqual(400);
      expect((await readDoc(null, path)).http, path).toBeGreaterThanOrEqual(400);
    }
    expect(JSON.stringify((await readDoc(spectator, base)).data)).not.toContain('entry');
    // Nobody writes any of it directly.
    for (const path of [`${base}/skins/fieldMoney`, `${base}/skinsEntries/${a.uid}`, `${base}/private/skins`]) {
      expect(await writeDoc(trip.organizer, path)).toBe(403);
    }

    // Settling up: nothing can be marked while the round is still on, then the loser pays the winner.
    const boardPath = `tournaments/${tid}/skinsBoard/current`;
    const open = await waitForDoc(a, boardPath, (d) => d.final === false && d.openRounds === 1);
    expect((open.data!.transfers as any)[0]).toMatchObject({ fromId: b.uid, toId: a.uid, cents: 1000 });
    await refused(a, 'markSkinsPayment', { tournamentId: tid, fromId: b.uid, toId: a.uid }, 'FAILED_PRECONDITION');
    for (const who of [a, b]) await ok(trip.organizer, 'markIncomplete', { ...ids, playerId: who.uid });
    await ok(trip.organizer, 'endRound', ids);
    await waitForDoc(a, boardPath, (d) => d.final === true);
    await refused(b, 'markSkinsPayment', { tournamentId: tid, fromId: b.uid, toId: a.uid }, 'PERMISSION_DENIED');
    await refused(spectator, 'markSkinsPayment', { tournamentId: tid, fromId: b.uid, toId: a.uid }, 'PERMISSION_DENIED');
    const paid = await ok(a, 'markSkinsPayment', { tournamentId: tid, fromId: b.uid, toId: a.uid });
    expect(paid).toMatchObject({ cents: 1000 });
    const settled = await waitForDoc(b, boardPath, (d) => (d.transfers as unknown[]).length === 0);
    expect(settled.data).toMatchObject({ outstandingCents: 0, paidCents: 1000 });

    // Spectators only see the money board once the organizer allows it.
    expect((await readDoc(spectator, boardPath)).http).toBeGreaterThanOrEqual(400);
    await refused(a, 'setSkinsMoneyVisibility', { tournamentId: tid, visible: true }, 'PERMISSION_DENIED');
    await ok(trip.organizer, 'setSkinsMoneyVisibility', { tournamentId: tid, visible: true });
    expect((await readDoc(spectator, boardPath)).http).toBe(200);
    expect((await readDoc(null, boardPath)).http).toBeGreaterThanOrEqual(400);
    expect(await writeDoc(trip.organizer, boardPath)).toBe(403);
    await ok(a, 'undoSkinsPayment', { tournamentId: tid, paymentId: paid.paymentId });
    await waitForDoc(b, boardPath, (d) => (d.transfers as unknown[]).length === 1);
  });
});
