import { DocumentData, DocumentReference, FieldValue, Timestamp, Transaction } from 'firebase-admin/firestore';

import { ActivityLevel, logActivity } from './activity';
import { planLateScoreNotice } from './lateScoreNotice';
import { planRoundStart } from './roundStart';
import { Course, TeamSide } from './roundRules';
import { CLOCK_SKEW_ALLOWANCE_MS, Decision, decideSubmission, DecisionContext, pickupValue, REJECTION_REASONS } from './scoreRules';
import { holesInPlayOf, indexFor, sideCardHoles, SideCardHole, sideFormatOf, SideMemberInfo, sidePlayingHandicap, sideStrokesOn } from './sideBoard';
import { SCRAMBLE, ScrambleConfig, cleanCredits } from './sideScoreRules';
import { lockTimeFor } from './skinsRules';
import { UsageTracker } from './usage';

// A side's score through the score inbox, and an admin's correction of it (docs/team-formats-design.md, step 2). The board these
// feed is in sideBoard.ts.

// ---- A side's score through the inbox ----------------------------------------------------------------------------

export const SIDE_REJECTIONS = {
  noSide: 'This group has no side for these players. Ask the organizer to set the sides.',
} as const;

export interface SideSubmission {
  sideId: string;
  hole: number;
  strokes: number;
  kind: 'played' | 'pickup';
  groupId: string;
  enteredBy: string;
  clientTime: number;
  credits: unknown;
}

export function readSideFields(data: DocumentData): SideSubmission | null {
  const { playerId, hole, strokes, kind, groupId, enteredBy, clientTime } = data;
  if (typeof playerId !== 'string' || typeof groupId !== 'string' || typeof enteredBy !== 'string') return null;
  if (!Number.isInteger(hole) || !Number.isInteger(strokes) || !Number.isInteger(clientTime)) return null;
  if (kind !== 'played' && kind !== 'pickup') return null;
  return { sideId: playerId, hole, strokes, kind, groupId, enteredBy, clientTime, credits: data.credits };
}

// What the inbox needs back.
export interface SideProcessResult {
  result: 'recorded';
  decision: Decision;
  startedRound: boolean;
  submissionToEntryMs: number | null;
}

// Runs inside the inbox transaction (submissions.ts), in place of the individual path. Reads first, then writes.
export async function processSideSubmission(
  tx: Transaction,
  tournamentRef: DocumentReference,
  roundRef: DocumentReference,
  submissionRef: DocumentReference,
  scoreRef: DocumentReference,
  submissionId: string,
  fields: SideSubmission,
  createdMs: number | null,
  now: number,
  usage: UsageTracker,
): Promise<SideProcessResult> {
  const sideCardRef = roundRef.collection('sideCards').doc(fields.sideId);
  const [tournamentSnap, roundSnap, groupSnap, sideCardSnap] = await Promise.all([
    tx.get(tournamentRef),
    tx.get(roundRef),
    tx.get(roundRef.collection('groups').doc(fields.groupId)),
    tx.get(sideCardRef),
  ]);
  usage.read(4);
  const tournament = tournamentSnap.data();
  const round = roundSnap.data();
  const group = groupSnap.data();
  const format = sideFormatOf(round);
  const side = ((group?.teamSides ?? []) as TeamSide[]).find((s) => s.id === fields.sideId) ?? null;
  const memberIds = side?.playerIds ?? [];
  const memberRefs = memberIds.map((id) => tournamentRef.collection('players').doc(id));
  const pickRefs = memberIds.map((id) => roundRef.collection('roundPlayers').doc(id));
  const cardRefs = memberIds.map((id) => roundRef.collection('cards').doc(id));
  const [playerSnaps, pickSnaps, cardSnaps] = await Promise.all([
    Promise.all(memberRefs.map((r) => tx.get(r))),
    Promise.all(pickRefs.map((r) => tx.get(r))),
    Promise.all(cardRefs.map((r) => tx.get(r))),
  ]);
  usage.read(memberIds.length * 3);
  const withdrawn = playerSnaps.map((s) => s.data()?.withdrawn === true);

  const skewed = fields.clientTime > now + CLOCK_SKEW_ALLOWANCE_MS;
  const clientTime = skewed ? now : fields.clientTime;
  const course = (round?.course ?? null) as Course | null;
  const holes = round ? holesInPlayOf(round) : [];

  // The side's handicap strokes on this hole, for a net double bogey maximum.
  let received: number | null = 0;
  if (round && side && format && course && round.scoring?.maxScore?.mode === 'netDoubleBogey') {
    const members: SideMemberInfo[] = memberIds.map((playerId, i) => ({
      playerId,
      index: indexFor(round, playerId, playerSnaps[i].data()?.handicap),
      pick: (pickSnaps[i].data() as SideMemberInfo['pick']) ?? null,
    }));
    const { playing } = sidePlayingHandicap(round, course, format, members, holes);
    received = sideStrokesOn(round, course, playing, fields.hole);
  }

  const reviewStarted = round?.reviewStartedAt as Timestamp | undefined;
  const ctx: DecisionContext = {
    submission: { playerId: fields.sideId, hole: fields.hole, strokes: fields.strokes, kind: fields.kind, groupId: fields.groupId, enteredBy: fields.enteredBy, clientTime },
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
          course,
          scoring: round.scoring,
          reviewStartedAtMs: reviewStarted ? reviewStarted.toMillis() : null,
        }
      : null,
    // The side's id counts as a member of the group, so the same "is it in this group" check applies.
    group: group ? { playerIds: [...(group.playerIds as string[]), ...(side ? [fields.sideId] : [])] } : null,
    player: side ? { withdrawn: withdrawn.length > 0 && withdrawn.every(Boolean) } : null,
  };
  // A side that is not in this group, or a round that does not play a one-ball format, has nowhere to put the score.
  const noSide = Boolean(round) && (!side || !format);
  const decision: Decision = noSide ? { outcome: 'rejected', reason: 'notInGroup' } : decideSubmission(ctx);
  const reasonText = noSide ? SIDE_REJECTIONS.noSide : decision.reason ? REJECTION_REASONS[decision.reason] : '';

  const starts = decision.outcome !== 'rejected' && round?.status === 'scheduled' && tournament !== undefined;
  const startPlan = starts ? await planRoundStart(tx, tournamentRef, tournament!, roundRef, round!, usage) : null;
  const lateNotice = decision.outcome === 'accepted_late' ? await planLateScoreNotice(tx, tournamentRef, roundRef.id, fields.enteredBy, usage) : null;
  const lockAtMs = lockTimeFor(clientTime, now);
  const toEntry = createdMs === null ? null : now - createdMs;

  if (decision.outcome === 'rejected') {
    tx.update(submissionRef, {
      outcome: 'rejected',
      reasonCode: noSide ? 'noSide' : decision.reason,
      reason: reasonText,
      processedAt: FieldValue.serverTimestamp(),
    });
    usage.wrote();
    return { result: 'recorded', decision, startedRound: false, submissionToEntryMs: toEntry };
  }

  startPlan?.apply(fields.enteredBy, true, lockAtMs);
  lateNotice?.apply(memberIds[0], fields.hole);
  const par = course?.holes[fields.hole - 1]?.par ?? null;
  const pickup = fields.kind === 'pickup' ? pickupValue(round!.scoring, par, received) : null;
  const strokes = pickup ?? fields.strokes;
  // Credits only where the format keeps them; names that are not on the side, a drive on a par 3 and more credited shots
  // than strokes are dropped (the score is kept either way).
  const keepsCredits = format!.formatId === SCRAMBLE && (format!.config as ScrambleConfig).credits;
  const credits = keepsCredits ? cleanCredits(fields.credits, { par, members: memberIds, strokes }) : null;
  const entry = { strokes, kind: fields.kind, clientTime, id: submissionId };
  tx.set(scoreRef, {
    playerId: fields.sideId,
    side: true,
    memberIds,
    hole: fields.hole,
    strokes,
    ...(strokes !== fields.strokes ? { strokesEntered: fields.strokes } : {}),
    kind: fields.kind,
    ...(credits ? { credits } : {}),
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
    ...(decision.outcome === 'accepted_late' ? { reasonCode: 'late', reason: 'Saved. It arrived after review began, so the organizer will check it.' } : {}),
    processedAt: FieldValue.serverTimestamp(),
  });
  usage.wrote(2);

  // The side's card, and a copy on each member's own card. The newest phone time wins on each hole (ties by id).
  const wins = (current: { clientTime: number; id: string } | undefined) =>
    !current || clientTime > current.clientTime || (clientTime === current.clientTime && submissionId > current.id);
  const sideHoles = { ...((sideCardSnap.data()?.holes ?? {}) as Record<string, { clientTime: number; id: string }>) };
  if (wins(sideHoles[String(fields.hole)])) {
    sideHoles[String(fields.hole)] = { ...entry, ...(credits ? { credits } : {}) } as never;
    tx.set(sideCardRef, { sideId: fields.sideId, groupId: fields.groupId, playerIds: memberIds, holes: sideHoles, thru: Object.keys(sideHoles).length, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote();
  }
  memberIds.forEach((playerId, i) => {
    if (withdrawn[i]) return;
    const memberHoles = { ...((cardSnaps[i].data()?.holes ?? {}) as Record<string, { clientTime: number; id: string }>) };
    if (!wins(memberHoles[String(fields.hole)])) return;
    memberHoles[String(fields.hole)] = entry as never;
    tx.set(cardRefs[i], { playerId, holes: memberHoles, thru: Object.keys(memberHoles).length, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote();
  });

  // An eagle or better is worth a line in the feed: who played which shots.
  // (Saving the same score again with other shot credits does not announce it twice.)
  const prior = sideCardHoles(sideCardSnap.data()).get(fields.hole);
  if (credits && par !== null && strokes - par <= -2 && fields.kind === 'played' && decision.outcome === 'accepted' && !(prior && prior.strokes === strokes)) {
    logActivity(tx, tournamentRef, usage, {
      type: 'side_hole_story',
      actorId: fields.enteredBy,
      level: 'all' as ActivityLevel,
      data: { roundId: roundRef.id, number: round!.number ?? null, hole: fields.hole, sideId: fields.sideId, playerIds: memberIds, par, strokes, credits },
    });
  }
  return { result: 'recorded', decision, startedRound: Boolean(startPlan), submissionToEntryMs: toEntry };
}

// ---- An admin correction of a side's score -------------------------------------------------------------------------

// `playerId` is any member of the side; the whole side's score changes. Credits stay as they were. Returns null when the
// round does not play a one-ball format or the player is on no side (the caller carries on with the individual path).
export async function planSideCorrection(
  tx: Transaction,
  tournamentRef: DocumentReference,
  roundRef: DocumentReference,
  round: DocumentData,
  playerId: string,
  usage: UsageTracker,
): Promise<null | {
  groupId: string;
  sideId: string;
  memberIds: string[];
  withdrawn: boolean[];
  // The side's playing handicap (null: not worked out because the round has no net double bogey maximum).
  playing: number | null;
  sideCardRef: DocumentReference;
  sideHoles: Record<string, SideCardHole>;
  memberCards: { ref: DocumentReference; data: DocumentData | undefined }[];
}> {
  const format = sideFormatOf(round);
  if (!format) return null;
  const groupQuery = await tx.get(roundRef.collection('groups').where('playerIds', 'array-contains', playerId).limit(1));
  usage.read(groupQuery.size);
  if (groupQuery.empty) return null;
  const groupId = groupQuery.docs[0].id;
  const side = ((groupQuery.docs[0].data().teamSides ?? []) as TeamSide[]).find((s) => s.id && s.playerIds.includes(playerId));
  if (!side || !side.id) return null;
  const memberIds = side.playerIds;
  const sideCardRef = roundRef.collection('sideCards').doc(side.id);
  const [sideCardSnap, playerSnaps, pickSnaps, cardSnaps] = await Promise.all([
    tx.get(sideCardRef),
    Promise.all(memberIds.map((id) => tx.get(tournamentRef.collection('players').doc(id)))),
    Promise.all(memberIds.map((id) => tx.get(roundRef.collection('roundPlayers').doc(id)))),
    Promise.all(memberIds.map((id) => tx.get(roundRef.collection('cards').doc(id)))),
  ]);
  usage.read(1 + memberIds.length * 3);
  const course = (round.course ?? null) as Course | null;
  let playing: number | null = null;
  if (course && round.scoring?.maxScore?.mode === 'netDoubleBogey') {
    const members: SideMemberInfo[] = memberIds.map((id, i) => ({
      playerId: id,
      index: indexFor(round, id, playerSnaps[i].data()?.handicap),
      pick: (pickSnaps[i].data() as SideMemberInfo['pick']) ?? null,
    }));
    playing = sidePlayingHandicap(round, course, format, members, holesInPlayOf(round)).playing;
  }
  return {
    groupId,
    sideId: side.id,
    memberIds,
    withdrawn: playerSnaps.map((s) => s.data()?.withdrawn === true),
    playing,
    sideCardRef,
    sideHoles: Object.fromEntries([...sideCardHoles(sideCardSnap.data())].map(([h, v]) => [String(h), v])),
    memberCards: memberIds.map((id, i) => ({ ref: roundRef.collection('cards').doc(id), data: cardSnaps[i].data() })),
  };
}

