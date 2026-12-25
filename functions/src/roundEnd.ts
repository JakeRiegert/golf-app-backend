import { DocumentData, DocumentReference, FieldValue, Firestore, Transaction } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';

import { CATEGORY_OF_TYPE, logActivity } from './activity';
import { cleanHandicap } from './assignment';
import { assertAdmin, isAdminOf, readActiveTournament, requireId, requireTournamentId } from './authz';
import { getDb } from './firestore';
import { MAX_REASON_LENGTH, MAX_STROKES } from './limits';
import { evaluateRoundMatches, pendingParts, readMatchData } from './match';
import { Decision, matchSettingsOf } from './matchRules';
import { playRange } from './roundRules';
import { ROUND_STATUS } from './rounds';
import { strokesReceivedOn } from './holeStrokes';
import { maxScoreFor, pickupValue, REJECTION_REASONS } from './scoreRules';
import { groupSkinsImpact, readGroupGame } from './groupSkins';
import { evaluateSkins, readSkinsData, skinsImpact, SkinsImpact, skinsSettingsOf } from './skins';
import { sideStrokesOn } from './sideBoard';
import { planSideCorrection } from './sideScores';
import { recomputeStandings } from './standings';
import { callable, UsageTracker } from './usage';

// Ending a round and fixing it afterwards (docs/r4-lifecycle-proposal.md, Jake 2026-12-11).
//
//   "Round ended" locks the players out. The organizer or co-admin can always go back and correct a score or a handicap,
//   with no unlock step, and every such change is posted to the whole tournament in the activity feed. The line for
//   ending is that every card is accounted for: each player's holes are all in, or an admin marked the card incomplete.
//
// Six callables, all in this module:
//   finishCard           a group member says the group is done; if holes are missing the admins are alerted
//   markIncomplete       admin: mark a card incomplete (or clear the mark), one player or everyone outstanding
//   endRound             admin: live -> ended (status `finalized`); refused until every card is accounted for
//   correctScore         admin: set one player's score on one hole, on a live or ended round
//   setPlayingHandicap   admin: override one player's handicap index for this round only
//   cancelRound          admin: the rainout, scheduled or live -> cancelled
// Every change that moves the numbers rebuilds the standings afterwards (recomputeStandings is idempotent).

// ---- the pure part: who still needs attention --------------------------------------------------------------------

// The holes a round counts: its range minus skipped holes.
export function countedHoles(round: { firstHole: number; holesPlanned: number; skippedHoles?: number[] }): number[] {
  const range = playRange(round.firstHole, round.holesPlanned);
  const skipped = new Set(round.skippedHoles ?? []);
  const holes: number[] = [];
  for (let hole = range.first; hole <= range.last; hole++) if (!skipped.has(hole)) holes.push(hole);
  return holes;
}

// The counted holes a card has no score for.
export function missingHoles(counted: number[], card: DocumentData | undefined): number[] {
  const holes = (card?.holes ?? {}) as Record<string, { strokes?: unknown } | undefined>;
  return counted.filter((hole) => typeof holes[String(hole)]?.strokes !== 'number');
}

export interface CardStatus {
  playerId: string;
  groupId: string | null;
  missing: number[];
  // An organizer marked this card incomplete.
  marked: boolean;
}

// Everyone in the field (in a group, or holding a card) except withdrawn players, with what is missing. The same field
// the leaderboard uses.
export function cardStatuses(input: {
  counted: number[];
  groups: { id: string; playerIds: string[] }[];
  cards: Map<string, DocumentData>;
  incomplete: Record<string, unknown>;
  withdrawn: ReadonlySet<string>;
}): CardStatus[] {
  const groupOf = new Map<string, string>();
  for (const group of input.groups) for (const id of group.playerIds) groupOf.set(id, group.id);
  const field = new Set<string>([...groupOf.keys(), ...input.cards.keys()]);
  return [...field]
    .filter((playerId) => !input.withdrawn.has(playerId))
    .sort()
    .map((playerId) => ({
      playerId,
      groupId: groupOf.get(playerId) ?? null,
      missing: missingHoles(input.counted, input.cards.get(playerId)),
      marked: input.incomplete[playerId] !== undefined,
    }));
}

// Cards with holes missing and no incomplete mark: what stops the round from ending.
export const outstandingOf = (statuses: CardStatus[]): CardStatus[] => statuses.filter((s) => s.missing.length > 0 && !s.marked);

// ---- shared reading ------------------------------------------------------------------------------------------

const ENDED = ROUND_STATUS.FINALIZED;
const isLive = (status: string) => status === ROUND_STATUS.LIVE || status === ROUND_STATUS.PENDING_REVIEW;

function cleanReason(value: unknown, required: boolean): string | null {
  if (value === undefined || value === null) {
    if (required) throw new HttpsError('invalid-argument', 'Add a short reason: everyone in the tournament will see this change');
    return null;
  }
  if (typeof value !== 'string') throw new HttpsError('invalid-argument', 'reason must be text');
  const text = value.trim();
  if (text.length > MAX_REASON_LENGTH) throw new HttpsError('invalid-argument', `reason can be at most ${MAX_REASON_LENGTH} characters`);
  if (!text && required) throw new HttpsError('invalid-argument', 'Add a short reason: everyone in the tournament will see this change');
  return text || null;
}

async function readRound(tx: Transaction, roundRef: DocumentReference, usage: UsageTracker): Promise<DocumentData> {
  const snap = await tx.get(roundRef);
  usage.read();
  const round = snap.data();
  if (!round) throw new HttpsError('not-found', 'Round not found in this tournament');
  return round;
}

interface RoundCards {
  groups: { id: string; playerIds: string[] }[];
  cards: Map<string, DocumentData>;
  withdrawn: Set<string>;
}

// The groups, cards and roster of a round, read in the caller's transaction (before any of its writes).
async function readRoundCards(tx: Transaction, tournamentRef: DocumentReference, roundRef: DocumentReference, usage: UsageTracker): Promise<RoundCards> {
  const [groups, cards, roster] = await Promise.all([
    tx.get(roundRef.collection('groups')),
    tx.get(roundRef.collection('cards')),
    tx.get(tournamentRef.collection('players')),
  ]);
  usage.read(groups.size + cards.size + roster.size);
  return {
    groups: groups.docs.map((d) => ({ id: d.id, playerIds: (d.data().playerIds ?? []) as string[] })),
    cards: new Map(cards.docs.map((d) => [d.id, d.data()])),
    withdrawn: new Set(roster.docs.filter((d) => d.data().withdrawn === true).map((d) => d.id)),
  };
}

const roundRefOf = (db: Firestore, tournamentId: string, roundId: string) =>
  db.collection('tournaments').doc(tournamentId).collection('rounds').doc(roundId);

// After an admin changes an ended round, count it so the leaderboard can say "Final, amended N times".
const amendedFields = (round: DocumentData) =>
  round.status === ENDED ? { amendments: FieldValue.increment(1), lastAmendedAt: FieldValue.serverTimestamp() } : {};

// ---- finishCard ----------------------------------------------------------------------------------------------

export interface FinishCardInput {
  tournamentId?: string;
  roundId?: string;
  groupId?: string;
}

export interface FinishedCard {
  complete: boolean;
  // True when this call alerted the admins (a repeat with the same holes missing does not alert them again).
  alerted: boolean;
  missing: { playerId: string; holes: number[] }[];
}

// Any member of the group (or an admin) says the group is done. A complete card is silent; one with holes missing
// leaves a feed event only the admins read, naming each player and the holes they lack.
export async function finishCard(db: Firestore, uid: string, input: FinishCardInput, usage: UsageTracker): Promise<FinishedCard> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  const groupId = requireId('groupId', input.groupId);
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);

  return db.runTransaction(async (tx) => {
    const tournament = await readActiveTournament(tx, tournamentRef, usage);
    const round = await readRound(tx, roundRef, usage);
    const groupSnap = await tx.get(roundRef.collection('groups').doc(groupId));
    usage.read();
    const group = groupSnap.data();
    if (!group) throw new HttpsError('not-found', 'Group not found in this round');
    const playerIds = (group.playerIds ?? []) as string[];
    if (!playerIds.includes(uid) && !isAdminOf(tournament, uid)) {
      throw new HttpsError('permission-denied', 'Only a player in this group, or the organizer, can finish its card');
    }
    if (round.status === ROUND_STATUS.SCHEDULED) throw new HttpsError('failed-precondition', 'This round has not started yet');
    if (!isLive(round.status)) throw new HttpsError('failed-precondition', `This round is ${round.status}, so its cards can no longer be finished`);

    const cardSnaps = await Promise.all(playerIds.map((id) => tx.get(roundRef.collection('cards').doc(id))));
    const rosterSnaps = await Promise.all(playerIds.map((id) => tx.get(tournamentRef.collection('players').doc(id))));
    usage.read(cardSnaps.length + rosterSnaps.length);
    const counted = countedHoles(round as never);
    const incomplete = (round.incomplete ?? {}) as Record<string, unknown>;
    const missing = playerIds
      .map((playerId, i) => ({ playerId, holes: missingHoles(counted, cardSnaps[i].data()), withdrawn: rosterSnaps[i].data()?.withdrawn === true }))
      .filter((p) => !p.withdrawn && p.holes.length > 0 && incomplete[p.playerId] === undefined)
      .map(({ playerId, holes }) => ({ playerId, holes }));
    if (missing.length === 0) return { complete: true, alerted: false, missing: [] };

    // The same shortfall reported again (a second tap, a second phone) does not alert the admins again.
    const key = missing.map((p) => `${p.playerId}:${p.holes.join(',')}`).join('|');
    const previous = (round.cardFinish ?? {})[groupId] as { key?: string } | undefined;
    if (previous?.key === key) return { complete: false, alerted: false, missing };

    tx.update(roundRef, { [`cardFinish.${groupId}`]: { key, by: uid, at: FieldValue.serverTimestamp() } });
    usage.wrote();
    logActivity(tx, tournamentRef, usage, {
      type: 'card_incomplete',
      actorId: uid,
      level: 'admins',
      data: { roundId, groupId, number: round.number ?? null, players: missing },
    });
    return { complete: false, alerted: true, missing };
  });
}

export const finishCardCallable = callable<FinishCardInput, FinishedCard>('finishCard', async (request, usage, uid) =>
  finishCard(getDb(), uid, request.data ?? {}, usage),
);

// ---- markIncomplete ------------------------------------------------------------------------------------------

export interface MarkIncompleteInput {
  tournamentId?: string;
  roundId?: string;
  // One player, or `allMissing: true` for everyone whose card has holes missing and no mark yet.
  playerId?: string;
  allMissing?: boolean;
  // false clears the mark. Default true.
  incomplete?: boolean;
  reason?: string | null;
}

export interface MarkedIncomplete {
  marked: string[];
  cleared: string[];
}

export async function markIncomplete(db: Firestore, uid: string, input: MarkIncompleteInput, usage: UsageTracker): Promise<MarkedIncomplete> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  const bulk = input.allMissing === true;
  if (bulk === (input.playerId !== undefined)) throw new HttpsError('invalid-argument', 'Give either playerId or allMissing: true');
  const playerId = bulk ? null : requireId('playerId', input.playerId);
  const setMark = input.incomplete !== false;
  if (bulk && !setMark) throw new HttpsError('invalid-argument', 'allMissing can only mark cards incomplete');
  const reason = cleanReason(input.reason, false);
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);

  const outcome = await db.runTransaction(async (tx) => {
    await assertAdmin(tx, tournamentRef, uid, usage);
    const round = await readRound(tx, roundRef, usage);
    if (!isLive(round.status) && round.status !== ENDED) {
      throw new HttpsError('failed-precondition', `This round is ${round.status}, so cards cannot be marked incomplete`);
    }
    const { groups, cards, withdrawn } = await readRoundCards(tx, tournamentRef, roundRef, usage);
    const incomplete = (round.incomplete ?? {}) as Record<string, unknown>;
    const statuses = cardStatuses({ counted: countedHoles(round as never), groups, cards, incomplete, withdrawn });

    let marked: string[] = [];
    let cleared: string[] = [];
    if (bulk) {
      marked = outstandingOf(statuses).map((s) => s.playerId);
    } else if (setMark) {
      const status = statuses.find((s) => s.playerId === playerId);
      if (!status) throw new HttpsError('failed-precondition', 'That player is not in this round');
      if (status.missing.length === 0) throw new HttpsError('failed-precondition', "That player's card is complete");
      if (!status.marked) marked = [status.playerId];
    } else if (incomplete[playerId!] !== undefined) {
      cleared = [playerId!];
    }
    if (marked.length === 0 && cleared.length === 0) return { marked, cleared, changed: false };

    const updates: Record<string, unknown> = { ...amendedFields(round), updatedAt: FieldValue.serverTimestamp() };
    for (const id of marked) updates[`incomplete.${id}`] = { by: uid, at: FieldValue.serverTimestamp(), reason };
    for (const id of cleared) updates[`incomplete.${id}`] = FieldValue.delete();
    tx.update(roundRef, updates);
    usage.wrote();
    logActivity(tx, tournamentRef, usage, {
      type: 'card_marked_incomplete',
      actorId: uid,
      level: 'all',
      targetPlayerId: bulk ? null : playerId,
      data: { roundId, number: round.number ?? null, marked, cleared, reason, afterEnd: round.status === ENDED },
    });
    return { marked, cleared, changed: true };
  });
  if (outcome.changed) await recomputeStandings(db, tournamentId, roundId, usage);
  return { marked: outcome.marked, cleared: outcome.cleared };
}

export const markIncompleteCallable = callable<MarkIncompleteInput, MarkedIncomplete>('markIncomplete', async (request, usage, uid) =>
  markIncomplete(getDb(), uid, request.data ?? {}, usage),
);

// ---- endRound ------------------------------------------------------------------------------------------------

export interface EndRoundInput {
  tournamentId?: string;
  roundId?: string;
  // Match play: what happens to each part of a match that is not finished (keyed `${matchId}_${part}`), or one answer for
  // all of them. Ending a round with an unfinished match part and no answer for it is refused: the organizer must choose.
  matchDecisions?: Record<string, string>;
  matchDecisionAll?: string;
}

const MATCH_DECISIONS: readonly string[] = ['leader', 'halve', 'drop'];

export interface EndedRound {
  roundId: string;
  alreadyEnded: boolean;
  // Cards that ended marked incomplete.
  incompleteCards: number;
}

export async function endRound(db: Firestore, uid: string, input: EndRoundInput, usage: UsageTracker): Promise<EndedRound> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);

  const outcome = await db.runTransaction(async (tx) => {
    await assertAdmin(tx, tournamentRef, uid, usage);
    const round = await readRound(tx, roundRef, usage);
    if (round.status === ENDED) return { alreadyEnded: true, incompleteCards: 0 };
    if (round.status === ROUND_STATUS.SCHEDULED) throw new HttpsError('failed-precondition', 'This round has not started, so there is nothing to end');
    if (!isLive(round.status)) throw new HttpsError('failed-precondition', `This round is ${round.status}, so it cannot be ended`);

    const { groups, cards, withdrawn } = await readRoundCards(tx, tournamentRef, roundRef, usage);
    const statuses = cardStatuses({
      counted: countedHoles(round as never),
      groups,
      cards,
      incomplete: (round.incomplete ?? {}) as Record<string, unknown>,
      withdrawn,
    });
    const outstanding = outstandingOf(statuses);
    if (outstanding.length > 0) {
      throw new HttpsError(
        'failed-precondition',
        `${outstanding.length} ${outstanding.length === 1 ? 'card is' : 'cards are'} not finished. Enter the missing scores or mark each one incomplete first.`,
        { outstanding: outstanding.map((s) => ({ playerId: s.playerId, groupId: s.groupId, missing: s.missing })) },
      );
    }
    const incompleteCards = statuses.filter((s) => s.marked && s.missing.length > 0).length;

    // Match play: every part of a match that was not played out needs the organizer's decision before the round can end.
    const decisionFields: Record<string, unknown> = {};
    const decided: { matchId: string; part: string; decision: string }[] = [];
    if (matchSettingsOf(round).enabled) {
      const data = await readMatchData(tx, tournamentRef, roundRef, usage);
      const pending = data ? pendingParts(evaluateRoundMatches(data, { ended: true })) : [];
      const chosen = (key: string): Decision | null => {
        const value = input.matchDecisions?.[key] ?? input.matchDecisionAll;
        if (value === undefined) return null;
        if (!MATCH_DECISIONS.includes(value)) throw new HttpsError('invalid-argument', "A match decision must be 'leader', 'halve' or 'drop'");
        return value as Decision;
      };
      const missing = pending.filter((part) => chosen(part.key) === null);
      if (missing.length > 0) {
        throw new HttpsError(
          'failed-precondition',
          `${missing.length} match ${missing.length === 1 ? 'part is' : 'parts are'} not finished. Choose what happens to ${missing.length === 1 ? 'it' : 'each'} before ending the round: the point to the leader, split, or dropped.`,
          { matchPending: missing },
        );
      }
      for (const part of pending) {
        const decision = chosen(part.key) as Decision;
        decisionFields[`matchDecisions.${part.key}`] = { decision, by: uid, at: FieldValue.serverTimestamp() };
        decided.push({ matchId: part.matchId, part: part.part, decision });
      }
    }
    // `reviewStartedAt` is what the score inbox compares a phone's entry time with: an entry typed before the round
    // ended is kept (flagged late), one typed after is refused.
    tx.update(roundRef, {
      status: ENDED,
      endedAt: FieldValue.serverTimestamp(),
      finalizedAt: FieldValue.serverTimestamp(),
      reviewStartedAt: FieldValue.serverTimestamp(),
      amendments: 0,
      ...decisionFields,
      updatedAt: FieldValue.serverTimestamp(),
    });
    usage.wrote();
    logActivity(tx, tournamentRef, usage, {
      type: 'round_ended',
      actorId: uid,
      level: 'all',
      data: { roundId, number: round.number ?? null, incompleteCards, ...(decided.length > 0 ? { matchDecisions: decided } : {}) },
    });
    return { alreadyEnded: false, incompleteCards };
  });
  if (!outcome.alreadyEnded) await recomputeStandings(db, tournamentId, roundId, usage);
  return { roundId, ...outcome };
}

export const endRoundCallable = callable<EndRoundInput, EndedRound>('endRound', async (request, usage, uid) =>
  endRound(getDb(), uid, request.data ?? {}, usage),
);

// ---- correctScore --------------------------------------------------------------------------------------------

export interface CorrectScoreInput {
  tournamentId?: string;
  roundId?: string;
  playerId?: string;
  hole?: number;
  strokes?: number;
  kind?: 'played' | 'pickup';
  // Required once the round has ended (everyone sees it); optional while it is live.
  reason?: string | null;
}

export interface CorrectedScore {
  changed: boolean;
  strokes: number;
  kind: 'played' | 'pickup';
  previous: { strokes: number; kind: string } | null;
}

export async function correctScore(
  db: Firestore,
  uid: string,
  input: CorrectScoreInput,
  usage: UsageTracker,
  nowMs: () => number = Date.now,
): Promise<CorrectedScore> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  const playerId = requireId('playerId', input.playerId);
  const { hole, strokes, kind = 'played' } = input;
  if (!Number.isInteger(hole)) throw new HttpsError('invalid-argument', 'hole must be a whole number');
  if (!Number.isInteger(strokes) || (strokes as number) < 1 || (strokes as number) > MAX_STROKES) {
    throw new HttpsError('invalid-argument', `strokes must be a whole number from 1 to ${MAX_STROKES}`);
  }
  if (kind !== 'played' && kind !== 'pickup') throw new HttpsError('invalid-argument', "kind must be 'played' or 'pickup'");
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const cardRef = roundRef.collection('cards').doc(playerId);

  const outcome = await db.runTransaction(async (tx) => {
    await assertAdmin(tx, tournamentRef, uid, usage);
    const round = await readRound(tx, roundRef, usage);
    if (!isLive(round.status) && round.status !== ENDED) {
      throw new HttpsError('failed-precondition', `This round is ${round.status}, so its scores cannot be corrected`);
    }
    // Changing your own score is allowed, but never quietly: it needs a reason and is announced as such.
    const ownScore = playerId === uid;
    const reason = cleanReason(input.reason, ownScore || round.status === ENDED);
    if (!countedHoles(round as never).includes(hole as number)) throw new HttpsError('invalid-argument', REJECTION_REASONS.outOfRange);

    const par = round.course?.holes?.[(hole as number) - 1]?.par ?? null;
    if (kind === 'pickup' && round.scoring.maxScore.mode === 'none') throw new HttpsError('invalid-argument', REJECTION_REASONS.noPickups);
    // Scramble and alternate shot: one score for the whole side, so a correction changes the side's score (and each member's card).
    const side = await planSideCorrection(tx, tournamentRef, roundRef, round, playerId, usage);
    if (side) {
      const received = side.playing === null || !round.course ? 0 : sideStrokesOn(round, round.course, side.playing, hole as number);
      const pickup = kind === 'pickup' ? pickupValue(round.scoring, par, received) : null;
      if (pickup === null && (strokes as number) > maxScoreFor(round.scoring, par, received)) throw new HttpsError('invalid-argument', REJECTION_REASONS.overMax);
      const recorded = pickup ?? (strokes as number);
      const existing = side.sideHoles[String(hole)];
      const previous = existing ? { strokes: existing.strokes, kind: existing.kind } : null;
      if (existing && existing.strokes === recorded && existing.kind === kind) return { changed: false, strokes: recorded, previous };
      const clientTime = Math.max(nowMs(), (existing?.clientTime ?? 0) + 1);
      const id = `fix_${side.sideId}_${hole}_${clientTime}`;
      const entry = { strokes: recorded, kind, clientTime, id };
      tx.set(roundRef.collection('scores').doc(id), {
        playerId: side.sideId,
        side: true,
        memberIds: side.memberIds,
        hole,
        strokes: recorded,
        ...(recorded !== strokes ? { strokesEntered: strokes } : {}),
        kind,
        ...(existing?.credits ? { credits: existing.credits } : {}),
        groupId: side.groupId,
        enteredBy: uid,
        clientTime,
        status: 'correction',
        correction: true,
        reason,
        previous,
        submissionId: null,
        at: FieldValue.serverTimestamp(),
      });
      const sideHoles = { ...side.sideHoles, [String(hole)]: { ...entry, ...(existing?.credits ? { credits: existing.credits } : {}) } };
      tx.set(side.sideCardRef, { sideId: side.sideId, groupId: side.groupId, playerIds: side.memberIds, holes: sideHoles, thru: Object.keys(sideHoles).length, updatedAt: FieldValue.serverTimestamp() });
      side.memberCards.forEach((card, i) => {
        if (side.withdrawn[i]) return;
        const memberHoles = { ...((card.data?.holes ?? {}) as Record<string, unknown>), [String(hole)]: entry };
        tx.set(card.ref, { playerId: side.memberIds[i], holes: memberHoles, thru: Object.keys(memberHoles).length, updatedAt: FieldValue.serverTimestamp() });
      });
      usage.wrote(2 + side.memberCards.length);
      const sideAmended = amendedFields(round);
      if (Object.keys(sideAmended).length > 0) {
        tx.update(roundRef, sideAmended);
        usage.wrote();
      }
      logActivity(tx, tournamentRef, usage, {
        type: ownScore ? 'own_score_corrected' : 'score_corrected',
        actorId: uid,
        level: 'all',
        targetPlayerId: playerId,
        changes: { [`hole${hole}`]: { from: previous ? previous.strokes : null, to: recorded } },
        data: { roundId, number: round.number ?? null, hole, kind, previousKind: previous?.kind ?? null, reason, afterEnd: round.status === ENDED, sideId: side.sideId, ...(ownScore ? { flagged: true } : {}) },
      });
      return { changed: true, strokes: recorded, previous };
    }
    // A net double bogey maximum depends on the handicap strokes this player gets on the hole.
    let received: number | null = 0;
    if (round.scoring.maxScore.mode === 'netDoubleBogey') {
      const [pickSnap, rosterSnap] = await Promise.all([roundRef.collection('roundPlayers').doc(playerId).get(), tournamentRef.collection('players').doc(playerId).get()]);
      usage.read(2);
      received = strokesReceivedOn(round as never, playerId, rosterSnap.data()?.handicap, pickSnap.data(), hole as number);
    }
    const pickup = kind === 'pickup' ? pickupValue(round.scoring, par, received) : null;
    if (pickup === null && (strokes as number) > maxScoreFor(round.scoring, par, received)) throw new HttpsError('invalid-argument', REJECTION_REASONS.overMax);
    const recorded = pickup ?? (strokes as number);

    const groupQuery = await tx.get(roundRef.collection('groups').where('playerIds', 'array-contains', playerId).limit(1));
    const cardSnap = await tx.get(cardRef);
    usage.read(groupQuery.size + 1);
    if (groupQuery.empty) throw new HttpsError('failed-precondition', 'That player is not in a group for this round');
    const groupId = groupQuery.docs[0].id;

    const fieldSkins = skinsSettingsOf(round).enabled;
    const groupGame = round.hasGroupSkins === true ? await readGroupGame(tx, roundRef, groupId, usage) : null;
    const skinsData = fieldSkins || groupGame ? await readSkinsData(tx, tournamentRef, roundRef, usage) : null;
    let impact: SkinsImpact | null = null;
    let groupImpact: SkinsImpact | null = null;

    const holes = { ...((cardSnap.data()?.holes ?? {}) as Record<string, { strokes: number; kind: string; clientTime: number; id: string }>) };
    const existing = holes[String(hole)];
    const previous = existing ? { strokes: existing.strokes, kind: existing.kind } : null;
    if (existing && existing.strokes === recorded && existing.kind === kind) return { changed: false, strokes: recorded, previous };

    // An admin correction must outrank what is on the card now, whatever the phones' clocks say: it is stamped no
    // earlier than the present and one tick after the entry it replaces.
    const clientTime = Math.max(nowMs(), (existing?.clientTime ?? 0) + 1);
    const id = `fix_${playerId}_${hole}_${clientTime}`;
    tx.set(roundRef.collection('scores').doc(id), {
      playerId,
      hole,
      strokes: recorded,
      ...(recorded !== strokes ? { strokesEntered: strokes } : {}),
      kind,
      groupId,
      enteredBy: uid,
      clientTime,
      status: 'correction',
      correction: true,
      reason,
      previous,
      submissionId: null,
      at: FieldValue.serverTimestamp(),
    });
    holes[String(hole)] = { strokes: recorded, kind, clientTime, id };
    // Who the change moves skins and money between, worked out from the same reads so the notice can say so. Reads
    // must come before writes, so this happens first.
    if (skinsData) {
      const changedCards = new Map(skinsData.cards).set(playerId, { ...cardSnap.data(), holes });
      if (fieldSkins) impact = skinsImpact(evaluateSkins(skinsData), evaluateSkins({ ...skinsData, cards: changedCards }));
      if (groupGame) groupImpact = groupSkinsImpact(groupGame, skinsData, changedCards);
    }
    tx.set(cardRef, { playerId, holes, thru: Object.keys(holes).length, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote(2);
    const amended = amendedFields(round);
    if (Object.keys(amended).length > 0) {
      tx.update(roundRef, amended);
      usage.wrote();
    }
    logActivity(tx, tournamentRef, usage, {
      type: ownScore ? 'own_score_corrected' : 'score_corrected',
      actorId: uid,
      level: 'all',
      targetPlayerId: playerId,
      changes: { [`hole${hole}`]: { from: previous ? previous.strokes : null, to: recorded } },
      data: {
        roundId,
        number: round.number ?? null,
        hole,
        kind,
        previousKind: previous?.kind ?? null,
        reason,
        afterEnd: round.status === ENDED,
        ...(ownScore ? { flagged: true } : {}),
        ...(impact ? { skins: impact } : {}),
      },
    });
    // A group game's money is the group's business: the correction line everyone reads says nothing about it. Each player
    // it moved (and the organizers) gets their own note instead.
    if (groupImpact) {
      const moved = new Set(Object.keys(groupImpact.money));
      if (moved.size === 0) for (const h of groupImpact.holes) for (const id of [h.from, h.to]) if (id) moved.add(id);
      for (const id of [...moved].sort()) {
        logActivity(tx, tournamentRef, usage, {
          type: 'group_skins_moved',
          actorId: uid,
          level: 'affected',
          targetPlayerId: id,
          data: { roundId, number: round.number ?? null, hole, correctedPlayerId: playerId, groupSkins: groupImpact },
        });
      }
    }
    return { changed: true, strokes: recorded, previous };
  });
  if (outcome.changed) await recomputeStandings(db, tournamentId, roundId, usage);
  return { ...outcome, kind };
}

export const correctScoreCallable = callable<CorrectScoreInput, CorrectedScore>('correctScore', async (request, usage, uid) =>
  correctScore(getDb(), uid, request.data ?? {}, usage),
);

// ---- setPlayingHandicap --------------------------------------------------------------------------------------

export interface SetPlayingHandicapInput {
  tournamentId?: string;
  roundId?: string;
  playerId?: string;
  // The handicap index to use for this round only; null removes it (the player is then gross only).
  handicap?: number | null;
  reason?: string | null;
}

export interface PlayingHandicapSet {
  changed: boolean;
  handicap: number | null;
  previous: number | null;
}

export async function setPlayingHandicap(db: Firestore, uid: string, input: SetPlayingHandicapInput, usage: UsageTracker): Promise<PlayingHandicapSet> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  const playerId = requireId('playerId', input.playerId);
  if (input.handicap === undefined) throw new HttpsError('invalid-argument', 'handicap is required (use null to remove it)');
  const handicap = cleanHandicap(input.handicap);
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);

  const outcome = await db.runTransaction(async (tx) => {
    await assertAdmin(tx, tournamentRef, uid, usage);
    const round = await readRound(tx, roundRef, usage);
    // Before the round starts the snapshot does not exist yet (it is taken from the roster when the round starts),
    // so a handicap is changed on the roster then.
    if (!isLive(round.status) && round.status !== ENDED) {
      throw new HttpsError('failed-precondition', `This round is ${round.status}: change the handicap on the roster before it starts`);
    }
    // Nobody gives themselves strokes: once play has started another organizer has to do it, with a reason. Skins
    // are not affected either way (they keep the handicaps from the start of the round).
    if (playerId === uid) {
      throw new HttpsError('permission-denied', 'You cannot change your own handicap once play has started. Another organizer has to do it.');
    }
    const reason = cleanReason(input.reason, true);
    const member = await tx.get(tournamentRef.collection('players').doc(playerId));
    usage.read();
    if (!member.exists) throw new HttpsError('not-found', 'That player is not in this tournament');

    const snapshot = (round.playingHandicaps ?? {}) as Record<string, number>;
    const previous = typeof snapshot[playerId] === 'number' ? snapshot[playerId] : null;
    if (previous === handicap) return { changed: false, previous };
    tx.update(roundRef, {
      [`playingHandicaps.${playerId}`]: handicap === null ? FieldValue.delete() : handicap,
      ...amendedFields(round),
      updatedAt: FieldValue.serverTimestamp(),
    });
    usage.wrote();
    logActivity(tx, tournamentRef, usage, {
      type: 'playing_handicap_changed',
      actorId: uid,
      level: 'all',
      targetPlayerId: playerId,
      changes: { handicap: { from: previous, to: handicap } },
      data: { roundId, number: round.number ?? null, reason, afterEnd: round.status === ENDED },
    });
    return { changed: true, previous };
  });
  if (outcome.changed) await recomputeStandings(db, tournamentId, roundId, usage);
  return { ...outcome, handicap };
}

export const setPlayingHandicapCallable = callable<SetPlayingHandicapInput, PlayingHandicapSet>(
  'setPlayingHandicap',
  async (request, usage, uid) => setPlayingHandicap(getDb(), uid, request.data ?? {}, usage),
);

// ---- cancelRound ---------------------------------------------------------------------------------------------

export interface CancelRoundInput {
  tournamentId?: string;
  roundId?: string;
  reason?: string | null;
}

export interface CancelledRound {
  roundId: string;
  alreadyCancelled: boolean;
}

// The rainout. Scores already entered are kept but the round is out. An ended round is fixed with corrections, not
// cancelled.
export async function cancelRound(db: Firestore, uid: string, input: CancelRoundInput, usage: UsageTracker): Promise<CancelledRound> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  const reason = cleanReason(input.reason, false);
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = roundRefOf(db, tournamentId, roundId);

  const outcome = await db.runTransaction(async (tx) => {
    await assertAdmin(tx, tournamentRef, uid, usage);
    const round = await readRound(tx, roundRef, usage);
    if (round.status === ROUND_STATUS.CANCELLED) return { alreadyCancelled: true, wasStarted: false };
    if (round.status === ENDED) throw new HttpsError('failed-precondition', 'This round has ended. Fix scores with a correction instead of cancelling it');
    tx.update(roundRef, { status: ROUND_STATUS.CANCELLED, cancelledAt: FieldValue.serverTimestamp(), cancelReason: reason, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote();
    logActivity(tx, tournamentRef, usage, {
      type: 'round_cancelled',
      actorId: uid,
      level: 'all',
      data: { roundId, number: round.number ?? null, reason, wasStarted: round.status !== ROUND_STATUS.SCHEDULED },
    });
    return { alreadyCancelled: false, wasStarted: round.status !== ROUND_STATUS.SCHEDULED };
  });
  if (outcome.wasStarted) await recomputeStandings(db, tournamentId, roundId, usage);
  return { roundId, alreadyCancelled: outcome.alreadyCancelled };
}

export const cancelRoundCallable = callable<CancelRoundInput, CancelledRound>('cancelRound', async (request, usage, uid) =>
  cancelRound(getDb(), uid, request.data ?? {}, usage),
);

// The late-score notice (used by the score inbox) lives in lateScoreNotice.ts so the inbox modules need not import this one.
export { planLateScoreNotice } from './lateScoreNotice';
