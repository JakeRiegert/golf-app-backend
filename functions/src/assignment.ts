import { FieldValue, Firestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';

import { announce, logActivity } from './activity';
import { assertAdmin, readActiveTournament, requireId, requireTournamentId } from './authz';
import { getDb } from './firestore';
import { MAX_HANDICAP, MIN_HANDICAP } from './limits';
import { callable, UsageTracker } from './usage';
import { refreshAllTeamPointsSafely } from './teamPoints';

export type AssignedBy = 'player' | 'admin' | null;

export interface RosterAssignment {
  playerId: string;
  teamId: string | null;
  handicap: number | null;
  teamAssignedBy: AssignedBy;
  handicapSetBy: AssignedBy;
}

export interface AssignPlayerInput {
  tournamentId?: string;
  playerId?: string;
  // undefined = leave unchanged, null = clear.
  teamId?: string | null;
  handicap?: number | null;
}

export interface ChooseTeamInput {
  tournamentId?: string;
  // null = leave my team.
  teamId?: string | null;
}

function cleanTeamId(value: unknown): string | null {
  if (value === null) return null;
  return requireId('teamId', value);
}

export function cleanHandicap(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_HANDICAP || value > MAX_HANDICAP) {
    throw new HttpsError('invalid-argument', `handicap must be a number from ${MIN_HANDICAP} to ${MAX_HANDICAP}`);
  }
  return Math.round(value * 10) / 10;
}

// Two ways to put a player on a team, one record. Who set it is stored on the roster entry
// (teamAssignedBy) so the rules between them are simple:
//   - a player may choose or change their own team until an admin has assigned them, and only
//     before the tournament starts (team standings must not shift mid-event);
//   - an admin (organizer or co-admin) can assign anyone at any time, which locks the player's
//     choice; clearing the team (teamId: null) hands control back to the player.
// Handicap follows the same start rule (see setMyHandicap in handicap.ts): before the tournament
// starts both the player and the admins can set it; once an admin starts it only admins can.
// The roster handicap is the tournament-wide default; per-round overrides will live on Round.

// Admin: set a roster member's team and/or handicap.
export async function assignTournamentPlayer(
  db: Firestore,
  uid: string,
  input: AssignPlayerInput,
  usage: UsageTracker,
): Promise<RosterAssignment> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const playerId = requireId('playerId', input.playerId);
  const teamId = input.teamId === undefined ? undefined : cleanTeamId(input.teamId);
  const handicap = input.handicap === undefined ? undefined : cleanHandicap(input.handicap);
  if (teamId === undefined && handicap === undefined) {
    throw new HttpsError('invalid-argument', 'provide a teamId or a handicap to change');
  }

  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const memberRef = tournamentRef.collection('players').doc(playerId);

  let teamsOn = false;
  const result = await db.runTransaction(async (tx) => {
    const tournament = await assertAdmin(tx, tournamentRef, uid, usage);
    teamsOn = tournament.teamCompetition?.enabled === true;
    const member = await tx.get(memberRef);
    usage.read();
    if (!member.exists) {
      throw new HttpsError('not-found', 'That player is not on this tournament\'s roster');
    }
    // Nobody gives themselves strokes: after the start another organizer has to change an organizer's handicap.
    if (tournament.startedAt && playerId === uid && handicap !== undefined && (member.data()?.handicap ?? null) !== handicap) {
      throw new HttpsError('permission-denied', 'You cannot change your own handicap once play has started. Another organizer has to do it.');
    }
    let teamName: string | null = null;
    if (typeof teamId === 'string') {
      const team = await tx.get(tournamentRef.collection('teams').doc(teamId));
      usage.read();
      if (!team.exists) {
        throw new HttpsError('not-found', 'Team not found in this tournament');
      }
      teamName = (team.data()?.name as string | undefined) ?? null;
    }

    const updates: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp() };
    if (teamId !== undefined) {
      updates.teamId = teamId;
      updates.teamAssignedBy = teamId === null ? null : 'admin';
    }
    if (handicap !== undefined) {
      updates.handicap = handicap;
      updates.handicapSetBy = handicap === null ? null : 'admin';
    }
    tx.update(memberRef, updates);
    usage.wrote();

    const current = member.data() ?? {};
    // Only real changes leave a record. Before the start these concern the player and the admins;
    // after it, everyone is told.
    const level = announce(Boolean(tournament.startedAt), 'affected');
    if (teamId !== undefined && (current.teamId ?? null) !== teamId) {
      logActivity(tx, tournamentRef, usage, {
        type: 'team_assigned',
        actorId: uid,
        targetPlayerId: playerId,
        level,
        changes: { teamId: { from: current.teamId ?? null, to: teamId } },
        data: teamName ? { teamName } : {},
      });
    }
    if (handicap !== undefined && (current.handicap ?? null) !== handicap) {
      logActivity(tx, tournamentRef, usage, {
        type: 'handicap_changed',
        actorId: uid,
        targetPlayerId: playerId,
        level,
        changes: { handicap: { from: current.handicap ?? null, to: handicap } },
      });
    }
    return {
      playerId,
      teamId: teamId !== undefined ? teamId : (current.teamId ?? null),
      handicap: handicap !== undefined ? handicap : (current.handicap ?? null),
      teamAssignedBy:
        teamId !== undefined ? (teamId === null ? null : 'admin') : ((current.teamAssignedBy as AssignedBy) ?? null),
      handicapSetBy:
        handicap !== undefined ? (handicap === null ? null : 'admin') : ((current.handicapSetBy as AssignedBy) ?? null),
    };
  });
  // The team scoreboard names and counts teams, so it follows every change to them.
  if (teamsOn) await refreshAllTeamPointsSafely(db, tournamentId, usage);
  return result;
}

// Player: choose (or leave) my own team. Only while no admin has assigned me.
export async function chooseTeam(
  db: Firestore,
  uid: string,
  input: ChooseTeamInput,
  usage: UsageTracker,
): Promise<RosterAssignment> {
  const tournamentId = requireTournamentId(input.tournamentId);
  if (input.teamId === undefined) {
    throw new HttpsError('invalid-argument', 'teamId is required (use null to leave your team)');
  }
  const teamId = cleanTeamId(input.teamId);

  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const memberRef = tournamentRef.collection('players').doc(uid);

  let teamsOn = false;
  const result = await db.runTransaction(async (tx) => {
    const tournament = await readActiveTournament(tx, tournamentRef, usage);
    teamsOn = tournament.teamCompetition?.enabled === true;
    const member = await tx.get(memberRef);
    usage.read();
    const current = member.data();
    if (!current) {
      throw new HttpsError('permission-denied', 'Join this tournament before choosing a team');
    }
    if (current.withdrawn === true) {
      throw new HttpsError('permission-denied', 'You have been removed from this tournament');
    }
    if (tournament.startedAt) {
      throw new HttpsError(
        'permission-denied',
        'The tournament has started. Ask the organizer if your team needs changing.',
      );
    }
    if (current.teamAssignedBy === 'admin') {
      throw new HttpsError(
        'permission-denied',
        'The organizer has set your team. Ask them if you need it changed.',
      );
    }
    if (teamId !== null) {
      const team = await tx.get(tournamentRef.collection('teams').doc(teamId));
      usage.read();
      if (!team.exists) {
        throw new HttpsError('not-found', 'Team not found in this tournament');
      }
    }

    const teamAssignedBy: AssignedBy = teamId === null ? null : 'player';
    tx.update(memberRef, { teamId, teamAssignedBy, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote();
    return {
      playerId: uid,
      teamId,
      handicap: current.handicap ?? null,
      teamAssignedBy,
      handicapSetBy: (current.handicapSetBy as AssignedBy) ?? null,
    };
  });
  // The team scoreboard names and counts teams, so it follows every change to them.
  if (teamsOn) await refreshAllTeamPointsSafely(db, tournamentId, usage);
  return result;
}

export const assignTournamentPlayerCallable = callable<AssignPlayerInput, RosterAssignment>(
  'assignTournamentPlayer',
  async (request, usage, uid) => assignTournamentPlayer(getDb(), uid, request.data ?? {}, usage),
);

export const chooseTeamCallable = callable<ChooseTeamInput, RosterAssignment>(
  'chooseTeam',
  async (request, usage, uid) => chooseTeam(getDb(), uid, request.data ?? {}, usage),
);
