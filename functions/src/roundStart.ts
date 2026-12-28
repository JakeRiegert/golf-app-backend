import * as logger from 'firebase-functions/logger';
import { DocumentData, DocumentReference, FieldValue, Firestore, Transaction } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';

import { logActivity } from './activity';
import { assertAdmin, requireId, requireTournamentId } from './authz';
import { getDb } from './firestore';
import { ROUND_STATUS } from './rounds';
import { planSkinsStart } from './skins';
import { refreshSkinsBoardSafely } from './skinsBoard';
import { recomputeStandings } from './standings';
import { refreshTeamPointsSafely } from './teamPoints';
import { callable, UsageTracker } from './usage';

// Starting a round: scheduled -> live (docs/rounds-data-model.md, sections 2.1 and 4).
//   - takes the handicap snapshot, `playingHandicaps` { uid: handicap } from the roster at this moment, so a
//     later change to the roster handicap does not rewrite a round that is under way (an admin can still
//     override one player for a round later);
//   - stamps `startedAt` on the round, and on the tournament too if it had not been started (the first round
//     going live starts the tournament, which is also what locks teams and handicaps for players);
//   - leaves one `round_started` event (everyone is told), plus `tournament_started` when that happened.
// An organizer can start a round with startRound; if nobody does, the first score entered for a round that is
// still scheduled starts it automatically (a round must never refuse a real score because the organizer forgot).

// Reads happen here, in the caller's transaction and before any of its writes; the returned apply() does the
// writes. `auto` marks a start caused by the first score rather than by an organizer.
export async function planRoundStart(
  tx: Transaction,
  tournamentRef: DocumentReference,
  tournament: DocumentData,
  roundRef: DocumentReference,
  round: DocumentData,
  usage: UsageTracker,
  // The Start button requires every skins answer (the organizer may give the missing ones); a first score does not.
  skinsOptions: { requireAll: boolean; answers?: Record<string, boolean> } = { requireAll: false },
): Promise<{ apply: (actorId: string, auto: boolean, lockAtMs?: number) => void }> {
  const roster = await tx.get(tournamentRef.collection('players'));
  usage.read(roster.size);
  const playingHandicaps: Record<string, number> = {};
  const eligible = new Map<string, number | null>();
  // Who was on which team when the round started: the team competition scores the round for these, whatever changes later.
  const teamsAtStart: Record<string, string> = {};
  for (const entry of roster.docs) {
    const data = entry.data();
    if (data.withdrawn === true) continue;
    eligible.set(entry.id, typeof data.handicap === 'number' ? data.handicap : null);
    if (typeof data.handicap === 'number') playingHandicaps[entry.id] = data.handicap;
    if (typeof data.teamId === 'string') teamsAtStart[entry.id] = data.teamId;
  }

  const skins = await planSkinsStart(tx, tournamentRef, roundRef, round, eligible, skinsOptions, usage);

  return {
    apply(actorId: string, auto: boolean, lockAtMs: number = Date.now()) {
      const skinsFields = skins.apply(actorId, lockAtMs);
      tx.update(roundRef, {
        ...skinsFields,
        status: ROUND_STATUS.LIVE,
        startedAt: FieldValue.serverTimestamp(),
        playingHandicaps,
        teamsAtStart,
        updatedAt: FieldValue.serverTimestamp(),
      });
      usage.wrote();
      if (!tournament.startedAt) {
        tx.update(tournamentRef, { startedAt: FieldValue.serverTimestamp() });
        usage.wrote();
        logActivity(tx, tournamentRef, usage, { type: 'tournament_started', actorId, level: 'all', data: { byRound: roundRef.id } });
      }
      logActivity(tx, tournamentRef, usage, {
        type: 'round_started',
        actorId,
        level: 'all',
        data: { roundId: roundRef.id, number: round.number, auto, withHandicaps: Object.keys(playingHandicaps).length },
      });
    },
  };
}

export interface StartRoundInput {
  tournamentId?: string;
  roundId?: string;
  // The organizer's answers for players who have not answered for skins: { uid: true (in) | false (out) }.
  skinsAnswers?: Record<string, boolean>;
}

function cleanSkinsAnswers(value: unknown): Record<string, boolean> | undefined {
  if (value === undefined || value === null) return undefined;
  const entries = typeof value === 'object' && !Array.isArray(value) ? Object.entries(value as Record<string, unknown>) : null;
  if (!entries || entries.length > 400 || entries.some(([, v]) => typeof v !== 'boolean')) {
    throw new HttpsError('invalid-argument', 'skinsAnswers must be a map of player id to true (in) or false (out)');
  }
  for (const [id] of entries) requireId('skinsAnswers player id', id);
  return Object.fromEntries(entries) as Record<string, boolean>;
}

export interface StartedRound {
  roundId: string;
  alreadyLive: boolean;
}

// Admin: start a round now. Idempotent on a round that is already live.
export async function startRound(db: Firestore, uid: string, input: StartRoundInput, usage: UsageTracker): Promise<StartedRound> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  const answers = cleanSkinsAnswers(input.skinsAnswers);
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);

  let hasSkins = false;
  const started = await db.runTransaction(async (tx) => {
    hasSkins = false;
    const tournament = await assertAdmin(tx, tournamentRef, uid, usage);
    const snap = await tx.get(roundRef);
    usage.read();
    const round = snap.data();
    if (!round) throw new HttpsError('not-found', 'Round not found in this tournament');
    if (round.status === ROUND_STATUS.LIVE) return { roundId, alreadyLive: true };
    if (round.status !== ROUND_STATUS.SCHEDULED) {
      throw new HttpsError('failed-precondition', `This round is ${round.status} and cannot be started`);
    }
    const plan = await planRoundStart(tx, tournamentRef, tournament, roundRef, round, usage, { requireAll: true, answers });
    plan.apply(uid, false);
    hasSkins = (round.skins as { enabled?: unknown } | undefined)?.enabled === true || round.hasGroupSkins === true;
    return { roundId, alreadyLive: false };
  });
  // The money board lists each round with its status, so a round that goes live needs the board to say so now, not at the first score.
  if (hasSkins && !started.alreadyLive) await refreshSkinsBoardSafely(db, tournamentId, usage);
  if (!started.alreadyLive) await refreshTeamPointsSafely(db, tournamentId, roundId, usage);
  // Build the leaderboard document now, so the playing handicaps (which round mode uses to suggest each score) exist
  // before the first score. It is derived data: a failure here must not undo the start; the first score rebuilds it.
  if (!started.alreadyLive) {
    try {
      await recomputeStandings(db, tournamentId, roundId, usage, { leaderboardOnly: true });
    } catch (error) {
      logger.error('standings_failed_at_start', { event: 'standings_failed_at_start', tournamentId, roundId, error: String(error) });
    }
  }
  return started;
}

export const startRoundCallable = callable<StartRoundInput, StartedRound>('startRound', async (request, usage, uid) =>
  startRound(getDb(), uid, request.data ?? {}, usage),
);
