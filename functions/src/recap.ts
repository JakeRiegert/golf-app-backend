import { DocumentReference, Firestore, FieldValue } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { HttpsError } from 'firebase-functions/v2/https';

import { assertAdmin, requireId, requireTournamentId } from './authz';
import { getDb } from './firestore';
import { buildHoleTable } from './golfRules';
// The status a round has once it has ended (rounds.ts FINALIZED; not imported, to keep this module free of cycles).
const FINALIZED = 'finalized';
import {
  buildFieldRecap,
  buildHoleDetail,
  buildHoleRecaps,
  buildPersonalRecap,
  RECAP_VERSION,
  RecapHoleInfo,
  RecapInput,
  RecapPlayerInput,
} from './recapRules';
import { Course, parForTable, playRange, RatingTable } from './roundRules';
import { refreshSkinsRecap } from './skinsRecap';
import { refreshStablefordRecapSafely } from './stablefordRecap';
import { cardScores, STROKE_PLAY } from './standings';
import { callable, UsageTracker } from './usage';

// The round recap, stored (docs/user-and-admin-guide.md, "Recaps"). Built when a round ends and rebuilt whenever an
// admin corrects it afterwards, so it never goes stale.
//
//   tournaments/{id}/rounds/{roundId}/recap/summary         the field recap: winner, the 18-hole breakdown, highlights.
//                                                           Readable by everyone who can see the tournament, spectators
//                                                           of a public tournament included
//   tournaments/{id}/rounds/{roundId}/recap/hole_{n}        every player's score on hole n (the tap-into-a-hole view)
//   tournaments/{id}/rounds/{roundId}/recap/player_{uid}    that player's own recap and their playing group
//                                                           The last two: roster members and admins only
//
// Written only here, rebuilt from the cards and the stroke-play standings, so it is idempotent. Listeners read the
// one small document a screen needs, never the whole round. This is the stroke-play section; a game added later (skins
// first) writes its own documents beside these and leaves them alone.

export interface RecapResult {
  written: boolean;
  skipped?: 'noRound' | 'notEnded' | 'noCourse' | 'noStandings' | 'noScores' | 'upToDate';
  documents: number;
  docsRead: number;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export async function refreshRoundRecap(
  db: Firestore,
  tournamentId: string,
  roundId: string,
  usage: UsageTracker,
  options: { force?: boolean } = {},
): Promise<RecapResult> {
  usage.forTournament(tournamentId);
  const roundRef = db.collection('tournaments').doc(tournamentId).collection('rounds').doc(roundId);
  const recapRef = roundRef.collection('recap');

  const [roundSnap, standingsSnap, cards, groups, summarySnap] = await Promise.all([
    roundRef.get(),
    roundRef.collection('standings').doc(STROKE_PLAY).get(),
    roundRef.collection('cards').get(),
    roundRef.collection('groups').get(),
    recapRef.doc('summary').get(),
  ]);
  const docsRead = 3 + cards.size + groups.size;
  usage.read(docsRead);
  const round = roundSnap.data();
  const skip = (skipped: NonNullable<RecapResult['skipped']>): RecapResult => ({ written: false, skipped, documents: 0, docsRead });
  if (!round) return skip('noRound');
  if (round.status !== FINALIZED) return skip('notEnded');
  const course = (round.course ?? null) as Course | null;
  if (!course) return skip('noCourse');
  const standings = standingsSnap.data();
  if (!standings || standings.ready !== true) return skip('noStandings');

  // Nothing changed since the last build: the standings record the newest input they were built from.
  const basisMs = num(standings.basisMs) ?? 0;
  const stored = summarySnap.data();
  if (!options.force && stored && stored.version === RECAP_VERSION && num(stored.basisMs) !== null && (stored.basisMs as number) >= basisMs) {
    return skip('upToDate');
  }

  const range = playRange(round.firstHole, round.holesPlanned);
  const skipped = new Set<number>((round.skippedHoles ?? []) as number[]);
  const inPlay: number[] = [];
  for (let h = range.first; h <= range.last; h++) if (!skipped.has(h)) inPlay.push(h);
  const defaultTee = course.tees.find((t) => t.id === round.defaultTeeId) ?? course.tees[0] ?? null;
  const holesInPlay: RecapHoleInfo[] = inPlay.map((hole) => ({
    hole,
    par: parForTable(course, hole, null) ?? 0,
    strokeIndex: course.holes[hole - 1]?.strokeIndex ?? null,
    yards: defaultTee?.yards[hole - 1] ?? null,
  }));

  const groupOf = new Map<string, string>();
  for (const g of groups.docs) for (const id of (g.data().playerIds ?? []) as string[]) groupOf.set(id, g.id);
  const cardsById = new Map(cards.docs.map((d) => [d.id, d.data()]));

  const players: RecapPlayerInput[] = [];
  for (const row of (standings.rows ?? []) as Record<string, unknown>[]) {
    const playerId = String(row.playerId);
    const scores = cardScores(cardsById.get(playerId));
    if (scores.size === 0) continue;
    const playing = num(row.playingHandicap);
    const holes = buildHoleTable(course, (row.table ?? null) as RatingTable | null, playing, inPlay, scores);
    players.push({
      playerId,
      groupId: groupOf.get(playerId) ?? null,
      teamId: typeof row.teamId === 'string' ? row.teamId : null,
      holes,
      pickups: num(row.pickups) ?? 0,
      incomplete: row.incomplete === true,
      playingHandicap: playing,
      gross: (row.gross ?? null) as RecapPlayerInput['gross'],
      net: (row.net ?? null) as RecapPlayerInput['net'],
    });
  }
  players.sort((a, b) => a.playerId.localeCompare(b.playerId));
  if (players.length === 0) return skip('noScores');

  const input: RecapInput = { holesInPlay, players };
  const holeRecaps = buildHoleRecaps(input);
  const field = buildFieldRecap(input, holeRecaps);

  const stamp = {
    roundId,
    number: round.number ?? null,
    date: round.date ?? null,
    courseName: course.name,
    amendments: typeof round.amendments === 'number' ? round.amendments : 0,
    hasHandicaps: players.some((p) => p.net !== null),
    basisMs,
    updatedAt: FieldValue.serverTimestamp(),
  };
  const writes = new Map<string, Record<string, unknown>>();
  writes.set('summary', { ...field, ...stamp });
  for (const info of holesInPlay) writes.set(`hole_${info.hole}`, { ...buildHoleDetail(input, info), roundId, updatedAt: FieldValue.serverTimestamp() });
  for (const p of players) writes.set(`player_${p.playerId}`, { ...buildPersonalRecap(input, p), roundId, updatedAt: FieldValue.serverTimestamp() });

  // Documents of an earlier build that no longer belong (a player whose scores were all removed) are deleted.
  const existing = await recapRef.listDocuments();
  usage.read();
  // The skins documents (skinsRecap.ts) live beside these and are written by their own build, so they are left alone.
  // Likewise the Stableford ones (stablefordRecap.ts).
  const stale = existing.filter((ref) => !writes.has(ref.id) && !ref.id.startsWith('skins') && !ref.id.startsWith('stableford'));

  const operations: { ref: DocumentReference; data?: Record<string, unknown> }[] = [
    ...[...writes].map(([id, data]) => ({ ref: recapRef.doc(id), data })),
    ...stale.map((ref) => ({ ref })),
  ];
  // A batch holds 500 operations; a 400-player round needs more than one.
  for (let i = 0; i < operations.length; i += 400) {
    const batch = db.batch();
    for (const op of operations.slice(i, i + 400)) {
      if (op.data) batch.set(op.ref, op.data);
      else batch.delete(op.ref);
    }
    await batch.commit();
  }
  usage.wrote(operations.length);
  return { written: true, documents: writes.size, docsRead };
}

// The recap is derived data: a failure here must never fail the score or the admin change that triggered it. It is
// logged as an error (so it reaches error reporting) and the next rebuild repairs it.
export async function refreshRoundRecapSafely(db: Firestore, tournamentId: string, roundId: string, usage: UsageTracker): Promise<void> {
  try {
    await refreshRoundRecap(db, tournamentId, roundId, usage);
    await refreshStablefordRecapSafely(db, tournamentId, roundId, usage);
  } catch (error) {
    logger.error('recap_failed', { event: 'recap_failed', tournamentId, roundId, error: String(error) });
  }
}

// ---- rebuild by hand -----------------------------------------------------------------------------------------

export interface RebuildRecapInput {
  tournamentId?: unknown;
  roundId?: unknown;
}

export interface RebuiltRecap {
  roundId: string;
  documents: number;
}

// Admin: rebuild a round's recap now. For a round that ended before recaps existed, and for any time something looks
// wrong. The round must have ended: a live round has no recap yet.
export async function rebuildRecap(db: Firestore, uid: string, input: RebuildRecapInput, usage: UsageTracker): Promise<RebuiltRecap> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const status = await db.runTransaction(async (tx) => {
    await assertAdmin(tx, tournamentRef, uid, usage);
    const snap = await tx.get(roundRef);
    usage.read();
    const round = snap.data();
    if (!round) throw new HttpsError('not-found', 'Round not found in this tournament');
    return round.status as string;
  });
  if (status !== FINALIZED) {
    throw new HttpsError('failed-precondition', 'The recap is built when the round has ended. End the round first.');
  }
  const result = await refreshRoundRecap(db, tournamentId, roundId, usage, { force: true });
  // A round that ended with skins gets its skins recap rebuilt too (it does nothing when the round had none).
  await refreshSkinsRecap(db, tournamentId, roundId, usage, { force: true });
  await refreshStablefordRecapSafely(db, tournamentId, roundId, usage, { force: true });
  if (!result.written) {
    throw new HttpsError('failed-precondition', 'This round has no leaderboard to build a recap from yet (it needs a course and at least one score).');
  }
  return { roundId, documents: result.documents };
}

export const rebuildRecapCallable = callable<RebuildRecapInput, RebuiltRecap>('rebuildRecap', async (request, usage, uid) =>
  rebuildRecap(getDb(), uid, request.data ?? {}, usage),
);
