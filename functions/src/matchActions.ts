import { FieldValue, Firestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { assertNoSideFormat } from './sideBoard';

import { announce, logActivity } from './activity';
import { assertAdmin, isAdminOf, readActiveTournament, requireId, requireTournamentId } from './authz';
import { getDb } from './firestore';
import { refreshTeamPointsSafely } from './teamPoints';
import { decisionKey, evaluateRoundMatches, readMatchData, refreshMatchSafely } from './match';
import { Decision, MATCH_OFF, MAX_STAKE_CENTS, MatchSettings, matchSettingsOf, SegmentKey, SideIndex } from './matchRules';
import { playRange, sameValue } from './roundRules';
import { ROUND_STATUS } from './rounds';
import { recomputeStandings } from './standings';
import { callable, UsageTracker } from './usage';

// Match play: the callables around the engine (docs/match-play-design.md).
//   setRoundMatch     admin: turn match play on or off for a round, and set how it is scored
//   concedeHole       a player in the group, or an admin: a side concedes a hole
//   undoConcession    the same people: take it back
//   setMatchDecision  admin: decide how an unfinished part counts, after the round has ended
// The matches themselves are part of a group (setGroups). The results are rebuilt by match.ts.

const MAX_VALUE = 10;
const PARTS: readonly SegmentKey[] = ['front', 'back', 'total'];
const DECISIONS: readonly Decision[] = ['leader', 'halve', 'drop'];

function rejectUnknownKeys(input: object, allowed: string[]): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new HttpsError('invalid-argument', `${key} is not a match setting`);
  }
}

// ---- setRoundMatch ---------------------------------------------------------------------------------------

export interface SetRoundMatchInput {
  tournamentId?: string;
  roundId?: string;
  enabled?: boolean;
  scoring?: string;
  pointsMode?: string;
  values?: { front?: number; back?: number; total?: number };
  allowance?: number;
  // Cents from each player for every point of every settled part; 0 turns the money off. Locked once the round has started.
  stakeCents?: number;
}

function cleanValue(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_VALUE || value * 2 !== Math.round(value * 2)) {
    throw new HttpsError('invalid-argument', `${name} must be a number from 0 to ${MAX_VALUE}, in steps of one half`);
  }
  return value;
}

// Admin: turn match play on or off for a round, and say how it is scored. Only the fields sent change. Allowed until the
// round ends; once it has started, a change is announced to everyone, with the old and new settings.
export async function setRoundMatch(db: Firestore, uid: string, input: SetRoundMatchInput, usage: UsageTracker): Promise<MatchSettings> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  rejectUnknownKeys(input, ['tournamentId', 'roundId', 'enabled', 'scoring', 'pointsMode', 'values', 'allowance', 'stakeCents']);
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);

  const settings = await db.runTransaction(async (tx) => {
    const tournament = await assertAdmin(tx, tournamentRef, uid, usage);
    const snap = await tx.get(roundRef);
    usage.read();
    const round = snap.data();
    if (!round) throw new HttpsError('not-found', 'Round not found in this tournament');
    if (round.status !== ROUND_STATUS.SCHEDULED && round.status !== ROUND_STATUS.LIVE) {
      throw new HttpsError('failed-precondition', `This round is ${round.status}, so its match play can no longer be changed`);
    }
    if (input.enabled !== false) assertNoSideFormat(round, 'match play');
    const before = matchSettingsOf(round);
    const base = before.enabled ? before : { ...MATCH_OFF };

    let scoring = base.scoring;
    if (input.scoring !== undefined) {
      if (input.scoring !== 'net' && input.scoring !== 'gross') throw new HttpsError('invalid-argument', "scoring must be 'net' or 'gross'");
      scoring = input.scoring;
    }
    let pointsMode = base.pointsMode;
    if (input.pointsMode !== undefined) {
      if (input.pointsMode !== 'one' && input.pointsMode !== 'three') throw new HttpsError('invalid-argument', "pointsMode must be 'one' or 'three'");
      pointsMode = input.pointsMode;
    }
    const values = { ...base.values };
    if (input.values !== undefined) {
      if (typeof input.values !== 'object' || input.values === null) throw new HttpsError('invalid-argument', 'values must be an object');
      rejectUnknownKeys(input.values, ['front', 'back', 'total']);
      for (const part of PARTS) if (input.values[part] !== undefined) values[part] = cleanValue(`values.${part}`, input.values[part]);
    }
    let allowance = base.allowance;
    if (input.allowance !== undefined) {
      if (typeof input.allowance !== 'number' || !(input.allowance >= 0.5 && input.allowance <= 1)) {
        throw new HttpsError('invalid-argument', 'allowance must be a number from 0.5 to 1 (1 means the full difference between handicaps)');
      }
      allowance = input.allowance;
    }
    let stakeCents = base.stakeCents;
    if (input.stakeCents !== undefined) {
      if (typeof input.stakeCents !== 'number' || !Number.isInteger(input.stakeCents) || input.stakeCents < 0 || input.stakeCents > MAX_STAKE_CENTS) {
        throw new HttpsError('invalid-argument', `stakeCents must be a whole number of cents from 0 to ${MAX_STAKE_CENTS}`);
      }
      if (input.stakeCents !== before.stakeCents && round.status !== ROUND_STATUS.SCHEDULED) {
        throw new HttpsError('failed-precondition', 'The match stake is locked once the round has started.');
      }
      stakeCents = input.stakeCents;
    }
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new HttpsError('invalid-argument', 'enabled must be true or false');
    const enabled = input.enabled === undefined ? before.enabled : input.enabled;
    const next: MatchSettings = { enabled, scoring, pointsMode, values, allowance, stakeCents };
    if (sameValue(before, next)) return before;

    tx.update(roundRef, { match: next, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote();
    logActivity(tx, tournamentRef, usage, {
      type: 'match_settings_changed',
      actorId: uid,
      level: announce(Boolean(tournament.startedAt), 'admins'),
      data: { roundId, number: round.number ?? null, from: before, to: next },
    });
    return next;
  });
  await refreshMatchSafely(db, tournamentId, roundId, usage);
  await refreshTeamPointsSafely(db, tournamentId, roundId, usage);
  return settings;
}

export const setRoundMatchCallable = callable<SetRoundMatchInput, MatchSettings>('setRoundMatch', async (request, usage, uid) =>
  setRoundMatch(getDb(), uid, request.data ?? {}, usage),
);

// ---- concessions -----------------------------------------------------------------------------------------

export interface ConcessionInput {
  tournamentId?: string;
  roundId?: string;
  groupId?: string;
  matchId?: string;
  hole?: number;
  // The side that concedes the hole (0 or 1, in the order the sides are listed in the match).
  side?: number;
}

export interface ConcessionResult {
  roundId: string;
  matchId: string;
  hole: number;
  // false when there was nothing to change (already conceded, or nothing to take back).
  changed: boolean;
}

// A concession is a statement by the side that loses the hole, so any player in the group may record it for the match
// (the same trust as entering scores for the group), and an organizer always may. It gives the hole to the other side
// whatever the scores say, and leaves every card as it is. Players can do it while the round is live; after it has ended
// only an organizer can, and that is counted as an amendment.
async function setConcession(db: Firestore, uid: string, input: ConcessionInput, usage: UsageTracker, undo: boolean): Promise<ConcessionResult> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  const groupId = requireId('groupId', input.groupId);
  const matchId = requireId('matchId', input.matchId);
  const hole = input.hole;
  if (!Number.isInteger(hole)) throw new HttpsError('invalid-argument', 'hole must be a whole number');
  if (!undo && input.side !== 0 && input.side !== 1) throw new HttpsError('invalid-argument', 'side must be 0 or 1');
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const concessionRef = roundRef.collection('concessions').doc(`${matchId}_${hole}`);

  const outcome = await db.runTransaction(async (tx) => {
    const tournament = await readActiveTournament(tx, tournamentRef, usage);
    const [roundSnap, groupSnap, existingSnap] = await Promise.all([
      tx.get(roundRef),
      tx.get(roundRef.collection('groups').doc(groupId)),
      tx.get(concessionRef),
    ]);
    usage.read(3);
    const round = roundSnap.data();
    if (!round) throw new HttpsError('not-found', 'Round not found in this tournament');
    const group = groupSnap.data();
    if (!group) throw new HttpsError('not-found', 'That group is not in this round');
    const admin = isAdminOf(tournament, uid);
    const inGroup = ((group.playerIds ?? []) as string[]).includes(uid);
    if (!admin && !inGroup) throw new HttpsError('permission-denied', 'Only a player in this group, or an organizer, can concede a hole');
    if (!matchSettingsOf(round).enabled) throw new HttpsError('failed-precondition', 'Match play is not turned on for this round');
    if (round.status === ROUND_STATUS.FINALIZED) {
      if (!admin) throw new HttpsError('failed-precondition', 'This round has ended, so only an organizer can change a concession');
    } else if (round.status !== ROUND_STATUS.LIVE) {
      throw new HttpsError('failed-precondition', `This round is ${round.status}, so a hole cannot be conceded`);
    }
    const match = ((group.matches ?? []) as { id: string; sides: { playerIds: string[] }[] }[]).find((m) => m.id === matchId);
    if (!match) throw new HttpsError('not-found', 'That match is not in this group');
    const range = playRange(round.firstHole, round.holesPlanned);
    if (!Number.isInteger(hole) || (hole as number) < range.first || (hole as number) > range.last || ((round.skippedHoles ?? []) as number[]).includes(hole as number)) {
      throw new HttpsError('invalid-argument', `hole must be a hole in play, from ${range.first} to ${range.last}`);
    }

    const existing = existingSnap.data();
    const amended = round.status === ROUND_STATUS.FINALIZED ? { amendments: FieldValue.increment(1), lastAmendedAt: FieldValue.serverTimestamp() } : {};
    if (undo) {
      if (!existing) return { changed: false, finalized: round.status === ROUND_STATUS.FINALIZED };
      tx.delete(concessionRef);
      // The round is touched too: a deleted document leaves no newer update time for the rebuild to notice.
      tx.update(roundRef, { ...amended, updatedAt: FieldValue.serverTimestamp() });
      usage.wrote(2);
      logActivity(tx, tournamentRef, usage, {
        type: 'concession_undone',
        actorId: uid,
        level: 'all',
        data: { roundId, number: round.number ?? null, groupId, matchId, hole, side: existing.side, playerIds: match.sides[existing.side as SideIndex]?.playerIds ?? [] },
      });
      return { changed: true, finalized: round.status === ROUND_STATUS.FINALIZED };
    }

    if (existing) {
      if (existing.side === input.side) return { changed: false, finalized: round.status === ROUND_STATUS.FINALIZED };
      throw new HttpsError('failed-precondition', 'The other side already conceded this hole. Take that back first.');
    }
    tx.create(concessionRef, { groupId, matchId, hole, side: input.side, by: uid, at: FieldValue.serverTimestamp() });
    tx.update(roundRef, { ...amended, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote(2);
    logActivity(tx, tournamentRef, usage, {
      type: 'hole_conceded',
      actorId: uid,
      level: 'all',
      data: { roundId, number: round.number ?? null, groupId, matchId, hole, side: input.side, playerIds: match.sides[input.side as SideIndex].playerIds },
    });
    return { changed: true, finalized: round.status === ROUND_STATUS.FINALIZED };
  });

  if (outcome.changed) {
    // An ended round's recap and tournament leaderboard are rebuilt like after a correction; a live one only needs the match results.
    if (outcome.finalized) await recomputeStandings(db, tournamentId, roundId, usage);
    else {
      await refreshMatchSafely(db, tournamentId, roundId, usage);
      await refreshTeamPointsSafely(db, tournamentId, roundId, usage);
    }
  }
  return { roundId, matchId, hole: hole as number, changed: outcome.changed };
}

export const concedeHole = (db: Firestore, uid: string, input: ConcessionInput, usage: UsageTracker) => setConcession(db, uid, input, usage, false);
export const undoConcession = (db: Firestore, uid: string, input: ConcessionInput, usage: UsageTracker) => setConcession(db, uid, input, usage, true);

export const concedeHoleCallable = callable<ConcessionInput, ConcessionResult>('concedeHole', async (request, usage, uid) =>
  concedeHole(getDb(), uid, request.data ?? {}, usage),
);
export const undoConcessionCallable = callable<ConcessionInput, ConcessionResult>('undoConcession', async (request, usage, uid) =>
  undoConcession(getDb(), uid, request.data ?? {}, usage),
);

// ---- setMatchDecision ---------------------------------------------------------------------------------------

export interface MatchDecisionInput {
  tournamentId?: string;
  roundId?: string;
  matchId?: string;
  part?: string;
  decision?: string;
}

// Admin: change how an unfinished part of a match counts, after the round has ended (the same three choices as when the
// round was ended: the point to the leader, split, or dropped). Counted as an amendment and announced to everyone.
export async function setMatchDecision(db: Firestore, uid: string, input: MatchDecisionInput, usage: UsageTracker): Promise<{ key: string; decision: Decision }> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  const matchId = requireId('matchId', input.matchId);
  if (!PARTS.includes(input.part as SegmentKey)) throw new HttpsError('invalid-argument', "part must be 'front', 'back' or 'total'");
  if (!DECISIONS.includes(input.decision as Decision)) throw new HttpsError('invalid-argument', "decision must be 'leader', 'halve' or 'drop'");
  const part = input.part as SegmentKey;
  const decision = input.decision as Decision;
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const key = decisionKey(matchId, part);

  await db.runTransaction(async (tx) => {
    await assertAdmin(tx, tournamentRef, uid, usage);
    const data = await readMatchData(tx, tournamentRef, roundRef, usage);
    if (!data) throw new HttpsError('not-found', 'Round not found in this tournament');
    if (data.round.status !== ROUND_STATUS.FINALIZED) {
      throw new HttpsError('failed-precondition', 'The round has not ended. Unfinished matches are decided when the round is ended.');
    }
    const match = evaluateRoundMatches(data).find((m) => m.matchId === matchId);
    const segment = match?.result?.segments.find((s) => s.key === part);
    if (!match || !segment) throw new HttpsError('not-found', 'That match part is not in this round');
    if (segment.state !== 'unfinished') throw new HttpsError('failed-precondition', 'That part was played to a result, so there is nothing to decide');
    const before = ((data.round.matchDecisions ?? {}) as Record<string, { decision?: string }>)[key]?.decision ?? null;
    if (before === decision) return;
    tx.update(roundRef, {
      [`matchDecisions.${key}`]: { decision, by: uid, at: FieldValue.serverTimestamp() },
      amendments: FieldValue.increment(1),
      lastAmendedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    usage.wrote();
    logActivity(tx, tournamentRef, usage, {
      type: 'match_decision_set',
      actorId: uid,
      level: 'all',
      data: { roundId, number: data.round.number ?? null, groupId: match.groupId, matchId, part, from: before, to: decision, thru: segment.thru, of: segment.holes.length, playerIds: match.sides.flatMap((s) => s.playerIds) },
    });
  });
  await recomputeStandings(db, tournamentId, roundId, usage);
  return { key, decision };
}

export const setMatchDecisionCallable = callable<MatchDecisionInput, { key: string; decision: Decision }>('setMatchDecision', async (request, usage, uid) =>
  setMatchDecision(getDb(), uid, request.data ?? {}, usage),
);
