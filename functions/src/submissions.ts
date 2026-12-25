import { FieldValue, Firestore, Timestamp } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';

import { getDb } from './firestore';
import { strokesReceivedOn } from './holeStrokes';
import { planLateScoreNotice } from './roundEnd';
import { planRoundStart } from './roundStart';
import { ROUND_STATUS } from './rounds';
import { planGroupSkinsLock } from './groupSkins';
import { processSideSubmission, readSideFields } from './sideScores';
import { planEarlierLock } from './skins';
import { lockTimeFor } from './skinsRules';
import {
  CLOCK_SKEW_ALLOWANCE_MS,
  Decision,
  decideSubmission,
  DecisionContext,
  pickupValue,
  REJECTION_REASONS,
  SubmissionFields,
} from './scoreRules';
import { recomputeStandings } from './standings';
import { runWithUsage, UsageTracker } from './usage';

// The score inbox (docs/rounds-data-model.md, sections 2.3 and 10). A phone writes a submission under
//   tournaments/{tid}/rounds/{rid}/submissions/{playerId}_{hole}_{clientTime}
// through Firestore's offline queue. This function runs when one is created, checks it against the round, and
// either writes the official entry
//   tournaments/{tid}/rounds/{rid}/scores/{same id}
// or marks the submission rejected with a reason the phone shows. A score is never dropped silently: every
// submission ends up with an `outcome` ('accepted', 'accepted_late' or 'rejected'), `reasonCode` and `reason`
// (plain words), and `processedAt`.
//
// Safe to run twice for the same submission (the platform delivers at least once): a submission that already has
// an outcome is left alone, and the official entry has the same id, so a retry cannot make a second one. Racing
// entries for the same player and hole are kept side by side; the current score is the one with the latest
// `clientTime` (the cards step reads it that way, ties broken by id).
//
// A phone clock running more than five minutes ahead is pulled back to the server's clock on the official entry
// (the original is kept as `clientTimeRaw`), so one wrong clock cannot win every later race.

export interface ProcessResult {
  // 'gone' / 'already' mean nothing was done; otherwise the decision that was recorded.
  result: 'gone' | 'already' | 'recorded';
  decision?: Decision;
  startedRound?: boolean;
}

const FIELD_NAMES = ['playerId', 'hole', 'strokes', 'kind', 'groupId', 'enteredBy', 'clientTime'] as const;
// A side's score (see sideScores.ts) adds two optional fields: side (true) and credits (whose shots were used).

// The security rule only lets well-formed submissions in, but this function must not trust that: a malformed
// one (written by an admin tool, or from before a rule change) is rejected rather than crashing the trigger.
function readFields(data: FirebaseFirestore.DocumentData | undefined): SubmissionFields | null {
  if (!data) return null;
  for (const name of FIELD_NAMES) if (data[name] === undefined) return null;
  const { playerId, hole, strokes, kind, groupId, enteredBy, clientTime } = data;
  if (typeof playerId !== 'string' || typeof groupId !== 'string' || typeof enteredBy !== 'string') return null;
  if (!Number.isInteger(hole) || !Number.isInteger(strokes) || !Number.isInteger(clientTime)) return null;
  if (kind !== 'played' && kind !== 'pickup') return null;
  return { playerId, hole, strokes, kind, groupId, enteredBy, clientTime };
}

export async function processSubmission(
  db: Firestore,
  tournamentId: string,
  roundId: string,
  submissionId: string,
  usage: UsageTracker,
  nowMs: () => number = Date.now,
): Promise<ProcessResult & { submissionToEntryMs: number | null }> {
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const submissionRef = roundRef.collection('submissions').doc(submissionId);
  const scoreRef = roundRef.collection('scores').doc(submissionId);

  return db.runTransaction(async (tx) => {
    const subSnap = await tx.get(submissionRef);
    usage.read();
    if (!subSnap.exists) return { result: 'gone', submissionToEntryMs: null };
    const raw = subSnap.data()!;
    if (raw.outcome) return { result: 'already', submissionToEntryMs: null };

    const fields = readFields(raw);
    const now = nowMs();
    const createdMs = subSnap.createTime ? subSnap.createTime.toMillis() : null;

    // A submission this function cannot even read is rejected with the generic reason, so the phone still hears.
    if (!fields) {
      tx.update(submissionRef, {
        outcome: 'rejected',
        reasonCode: 'malformed',
        reason: 'This score could not be read. Enter it again.',
        processedAt: FieldValue.serverTimestamp(),
      });
      usage.wrote();
      return { result: 'recorded', decision: { outcome: 'rejected' }, submissionToEntryMs: createdMs === null ? null : now - createdMs };
    }

    // A side's score (scramble, alternate shot): its own path, which also copies the score to each member's card.
    if (raw.side === true) {
      const sideFields = readSideFields(raw);
      if (sideFields) return processSideSubmission(tx, tournamentRef, roundRef, submissionRef, scoreRef, submissionId, sideFields, createdMs, now, usage);
    }

    const cardRef = roundRef.collection('cards').doc(fields.playerId);
    const [tournamentSnap, roundSnap, groupSnap, playerSnap, cardSnap] = await Promise.all([
      tx.get(tournamentRef),
      tx.get(roundRef),
      tx.get(roundRef.collection('groups').doc(fields.groupId)),
      tx.get(tournamentRef.collection('players').doc(fields.playerId)),
      tx.get(cardRef),
    ]);
    usage.read(5);
    const tournament = tournamentSnap.data();
    const round = roundSnap.data();
    const group = groupSnap.data();
    const player = playerSnap.data();
    const card = cardSnap.data();

    // A net double bogey maximum depends on the handicap strokes this player gets on the hole.
    let received: number | null | undefined;
    if (round?.scoring?.maxScore?.mode === 'netDoubleBogey') {
      const pickSnap = await tx.get(roundRef.collection('roundPlayers').doc(fields.playerId));
      usage.read();
      received = strokesReceivedOn(round as never, fields.playerId, player?.handicap, pickSnap.data(), fields.hole);
    }

    // Pull a clock that runs ahead back to the server's.
    const skewed = fields.clientTime > now + CLOCK_SKEW_ALLOWANCE_MS;
    const clientTime = skewed ? now : fields.clientTime;
    const submission = { ...fields, clientTime };

    const reviewStarted = round?.reviewStartedAt as Timestamp | undefined;
    const ctx: DecisionContext = {
      submission,
      received,
      tournament: {
        suspended: !tournament || tournament.status !== 'active',
        organizerId: tournament?.organizerId ?? null,
        coAdminId: tournament?.coAdminId ?? null,
      },
      round: round
        ? {
            status: round.status,
            firstHole: round.firstHole,
            holesPlanned: round.holesPlanned,
            skippedHoles: round.skippedHoles ?? [],
            course: round.course ?? null,
            scoring: round.scoring,
            reviewStartedAtMs: reviewStarted ? reviewStarted.toMillis() : null,
          }
        : null,
      group: group ? { playerIds: group.playerIds as string[] } : null,
      player: player ? { withdrawn: player.withdrawn === true } : null,
    };
    const decision = decideSubmission(ctx);

    // The first score of a round that has not started starts it (handicap snapshot included). Reads first.
    const starts = decision.outcome !== 'rejected' && round?.status === ROUND_STATUS.SCHEDULED && tournament !== undefined;
    const startPlan = starts ? await planRoundStart(tx, tournamentRef, tournament!, roundRef, round!, usage) : null;
    // A score typed before the round ended but delivered after it is announced to the group (one collapsed notice per
    // person, see roundEnd.ts), so a late score never moves the leaderboard silently.
    const lateNotice = decision.outcome === 'accepted_late' ? await planLateScoreNotice(tx, tournamentRef, roundId, fields.enteredBy, usage) : null;

    // Skins lock at the time the first score was typed, so a score that was typed earlier than the current lock and
    // is only arriving now moves it back (skins.ts).
    const lockAtMs = lockTimeFor(clientTime, now);
    const earlierLock =
      decision.outcome !== 'rejected' && !starts && round
        ? await planEarlierLock(tx, tournamentRef, roundRef, round, lockAtMs, usage)
        : null;

    // A group's own skins game locks when that group's first score was typed (groupSkins.ts).
    const groupLock =
      decision.outcome !== 'rejected' && round && group
        ? await planGroupSkinsLock(tx, tournamentRef, roundRef, round, fields.groupId, group.playerIds as string[], lockAtMs, usage)
        : null;

    if (decision.outcome === 'rejected') {
      tx.update(submissionRef, {
        outcome: 'rejected',
        reasonCode: decision.reason,
        reason: REJECTION_REASONS[decision.reason!],
        processedAt: FieldValue.serverTimestamp(),
      });
      usage.wrote();
    } else {
      startPlan?.apply(fields.enteredBy, true, lockAtMs);
      earlierLock?.apply(fields.enteredBy);
      groupLock?.apply(fields.enteredBy);
      lateNotice?.apply(fields.playerId, fields.hole);
      // A pickup is recorded as the round's maximum for the hole, and the phone's own number is kept beside it.
      const pickup = fields.kind === 'pickup' ? pickupValue(round!.scoring, round!.course?.holes[fields.hole - 1]?.par ?? null, received === undefined ? 0 : received) : null;
      const strokes = pickup ?? fields.strokes;
      tx.set(scoreRef, {
        playerId: fields.playerId,
        hole: fields.hole,
        strokes,
        ...(strokes !== fields.strokes ? { strokesEntered: fields.strokes } : {}),
        kind: fields.kind,
        groupId: fields.groupId,
        enteredBy: fields.enteredBy,
        clientTime,
        ...(skewed ? { clientTimeRaw: fields.clientTime } : {}),
        status: decision.outcome === 'accepted_late' ? 'late' : 'accepted',
        submissionId,
        at: FieldValue.serverTimestamp(),
      });
      tx.update(submissionRef, {
        outcome: decision.outcome,
        ...(decision.outcome === 'accepted_late'
          ? { reasonCode: 'late', reason: 'Saved. It arrived after review began, so the organizer will check it.' }
          : {}),
        processedAt: FieldValue.serverTimestamp(),
      });
      // The player's card holds their current score on each hole: the entry with the latest phone time wins, ties
      // broken by id (the same rule the official entries follow), so an older entry that arrives late cannot replace
      // a newer one. The standings are built from cards, never from the raw entries.
      const holes = { ...((card?.holes ?? {}) as Record<string, { clientTime: number; id: string }>) };
      const current = holes[String(fields.hole)];
      if (!current || clientTime > current.clientTime || (clientTime === current.clientTime && submissionId > current.id)) {
        holes[String(fields.hole)] = { strokes, kind: fields.kind, clientTime, id: submissionId } as never;
      }
      tx.set(cardRef, { playerId: fields.playerId, holes, thru: Object.keys(holes).length, updatedAt: FieldValue.serverTimestamp() });
      usage.wrote(3);
    }
    return {
      result: 'recorded',
      decision,
      startedRound: Boolean(startPlan),
      submissionToEntryMs: createdMs === null ? null : now - createdMs,
    };
  });
}

// The trigger. At-least-once delivery is fine (see the note at the top), and `retry` makes a transient failure
// try again instead of losing the score. One structured `submission_processed` line per submission feeds the
// thresholds in docs/rounds-data-model.md section 10.
export const onSubmissionCreated = onDocumentCreated(
  { document: 'tournaments/{tournamentId}/rounds/{roundId}/submissions/{submissionId}', retry: true },
  async (event) => {
    const { tournamentId, roundId, submissionId } = event.params;
    const enteredBy = event.data?.data()?.enteredBy;
    await runWithUsage('onSubmissionCreated', typeof enteredBy === 'string' ? enteredBy : undefined, async (usage) => {
      const outcome = await processSubmission(getDb(), tournamentId, roundId, submissionId, usage);
      // An accepted score changes the leaderboard. A retry ('already') runs it again too: the first run may have
      // recorded the score and then failed before the leaderboard was rebuilt, and rebuilding is idempotent.
      const changesStandings = outcome.result === 'already' || (outcome.result === 'recorded' && outcome.decision?.outcome !== 'rejected');
      if (changesStandings) {
        const started = Date.now();
        const standings = await recomputeStandings(getDb(), tournamentId, roundId, usage);
        logger.info('standings_recomputed', {
          event: 'standings_recomputed',
          tournamentId,
          roundId,
          written: standings.written,
          skipped: standings.skipped ?? null,
          rows: standings.rows,
          docsRead: standings.docsRead,
          recomputeMs: Date.now() - started,
          // Phone to leaderboard: from the submission being created to the standings being written.
          submissionToStandingsMs: event.data?.createTime ? Date.now() - event.data.createTime.toMillis() : null,
        });
      }
      if (outcome.result === 'recorded') {
        logger.info('submission_processed', {
          event: 'submission_processed',
          tournamentId,
          roundId,
          outcome: outcome.decision?.outcome ?? 'rejected',
          reasonCode: outcome.decision?.reason ?? (outcome.decision?.late ? 'late' : null),
          startedRound: outcome.startedRound ?? false,
          submissionToEntryMs: outcome.submissionToEntryMs,
        });
      }
      return outcome;
    });
  },
);
