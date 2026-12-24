import { FieldValue, Firestore } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { HttpsError } from 'firebase-functions/v2/https';

import { announce, logActivity } from './activity';
import { assertAdmin, requireTournamentId } from './authz';
import { getDb } from './firestore';
import { ROUND_STATUS } from './rounds';
import { refreshSkinsBoardSafely } from './skinsBoard';
import { PotSettings, teamPot, validPotPlaces, MAX_POT_PLACES, PotTeam } from './teamPotRules';
import { callable, UsageTracker } from './usage';

// The team pot (docs/team-competition-design.md, "The team pot").
//   tournaments/{id}.wagerPotAmount           the entry per player, in dollars (the organizer's Team pot field; locked once a round starts)
//   tournaments/{id}.teamPot                  { places, tie, tiebreak } the organizer's choices
//   tournaments/{id}/teamPot/current          the result: pot, each team's share, each player's net, whether it is final
// The result is derived and written only here. It feeds the money board (skinsBoard.ts) as one more line, so settling up
// nets it with the skins. Nothing here moves money.

export const TEAM_POT_VERSION = 1;
const MAX_NOTE = 120;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export interface TeamPotSettings {
  places: number[];
  tie: 'split' | 'tiebreak';
  tiebreak: { teamId: string; note: string | null; byId: string; atMs: number } | null;
}

export const POT_DEFAULTS: TeamPotSettings = { places: [100], tie: 'split', tiebreak: null };

export function teamPotSettingsOf(tournament: Record<string, unknown> | undefined): TeamPotSettings {
  const raw = (tournament?.teamPot ?? {}) as Partial<TeamPotSettings>;
  const tb = raw.tiebreak;
  return {
    places: validPotPlaces(raw.places) ? [...raw.places] : [...POT_DEFAULTS.places],
    tie: raw.tie === 'tiebreak' ? 'tiebreak' : 'split',
    tiebreak: tb && typeof tb.teamId === 'string' ? { teamId: tb.teamId, note: typeof tb.note === 'string' ? tb.note : null, byId: String(tb.byId ?? ''), atMs: num(tb.atMs) ?? 0 } : null,
  };
}

// ---- building the result -------------------------------------------------------------------------------------------------

// Rebuild the pot from the team standings and the scores, then the money board. Safe to run any number of times.
export async function refreshTeamPot(db: Firestore, tournamentId: string, usage: UsageTracker): Promise<void> {
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const potRef = tournamentRef.collection('teamPot').doc('current');
  const tournament = (await tournamentRef.get()).data();
  usage.read();
  if (!tournament) return;
  const entryCents = Math.round((num(tournament.wagerPotAmount) ?? 0) * 100);
  const on = tournament.teamCompetition?.enabled === true && entryCents > 0;
  const existing = await potRef.get();
  usage.read();
  if (!on) {
    if (existing.exists) {
      await potRef.delete();
      usage.wrote();
      await refreshSkinsBoardSafely(db, tournamentId, usage);
    }
    return;
  }

  const [standings, roster, rounds] = await Promise.all([
    tournamentRef.collection('standings').doc('teams').get(),
    tournamentRef.collection('players').get(),
    tournamentRef.collection('rounds').get(),
  ]);
  usage.read(2 + roster.size + rounds.size);
  const counted = rounds.docs.filter((r) => r.data().status !== ROUND_STATUS.CANCELLED);
  const final0 = counted.length > 0 && counted.every((r) => r.data().status === ROUND_STATUS.FINALIZED);

  // Who has scored anywhere: they are in the pot.
  const scored = new Set<string>();
  const boards = await Promise.all(counted.map((r) => r.ref.collection('standings').doc('strokePlay').get()));
  usage.read(boards.length);
  for (const b of boards) {
    for (const row of (b.data()?.rows ?? []) as { playerId?: string; thru?: number }[]) {
      if (typeof row.playerId === 'string' && (row.thru ?? 0) > 0) scored.add(row.playerId);
    }
  }
  const teamOf = new Map(roster.docs.map((d) => [d.id, (d.data().teamId as string | null) ?? null]));
  const rows = (standings.data()?.teams ?? []) as { teamId: string; points?: number; projected?: number }[];
  const teams: PotTeam[] = rows.map((t) => ({
    teamId: t.teamId,
    points: (final0 ? t.points : t.projected) ?? 0,
    playerIds: [...scored].filter((id) => teamOf.get(id) === t.teamId),
  }));

  const settings = teamPotSettingsOf(tournament);
  const potSettings: PotSettings = { entryCents, places: settings.places, tie: settings.tie, tiebreakTeamId: settings.tiebreak?.teamId ?? null };
  const result = teamPot(teams, potSettings);
  const final = final0 && !result.pending && standings.exists && standings.data()?.enabled === true;

  const doc = {
    version: TEAM_POT_VERSION,
    entryCents,
    potCents: result.potCents,
    playerCount: result.playerCount,
    places: settings.places,
    tie: settings.tie,
    tiebreak: settings.tiebreak,
    returned: result.returned,
    pending: result.pending,
    final,
    teams: result.teams,
    nets: result.nets,
    updatedAt: FieldValue.serverTimestamp(),
  };
  const { updatedAt: _a, ...compare } = doc;
  const { updatedAt: _b, ...before } = (existing.data() ?? {}) as Record<string, unknown>;
  if (existing.exists && JSON.stringify(sortKeys(compare)) === JSON.stringify(sortKeys(before))) return;
  await potRef.set(doc);
  usage.wrote();
  await refreshSkinsBoardSafely(db, tournamentId, usage);
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sortKeys(x)]));
  return v;
}

// Like every derived document: a failure must not fail the change that triggered it.
export async function refreshTeamPotSafely(db: Firestore, tournamentId: string, usage: UsageTracker): Promise<void> {
  try {
    await refreshTeamPot(db, tournamentId, usage);
  } catch (error) {
    logger.error('team_pot_failed', { event: 'team_pot_failed', tournamentId, error: String(error) });
  }
}

// ---- the organizer's choices --------------------------------------------------------------------------------------------

export interface SetTeamPotInput {
  tournamentId?: string;
  // Percent of the pot for 1st, 2nd and so on, whole numbers adding to 100, highest first. Locked once a round has started.
  places?: number[];
  // What a tie for first does: split the money of the places it spans, or wait for a tiebreaker the organizer enters.
  tie?: string;
}

// Admin: how the team pot pays. Only the fields sent change. The split by place locks when the first round starts, like the entry.
export async function setTeamPot(db: Firestore, uid: string, input: SetTeamPotInput, usage: UsageTracker): Promise<TeamPotSettings> {
  const tournamentId = requireTournamentId(input.tournamentId);
  for (const key of Object.keys(input)) {
    if (!['tournamentId', 'places', 'tie'].includes(key)) throw new HttpsError('invalid-argument', `${key} is not a team pot setting`);
  }
  if (input.places === undefined && input.tie === undefined) throw new HttpsError('invalid-argument', 'provide places or tie');
  if (input.places !== undefined && !validPotPlaces(input.places)) {
    throw new HttpsError('invalid-argument', `places must be 1 to ${MAX_POT_PLACES} whole percents adding up to 100, highest first (the share of the pot for 1st place, 2nd place and so on)`);
  }
  if (input.tie !== undefined && input.tie !== 'split' && input.tie !== 'tiebreak') throw new HttpsError('invalid-argument', "tie must be 'split' or 'tiebreak'");
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const next = await db.runTransaction(async (tx) => {
    const tournament = await assertAdmin(tx, tournamentRef, uid, usage);
    const rounds = await tx.get(tournamentRef.collection('rounds'));
    usage.read(rounds.size);
    const before = teamPotSettingsOf(tournament);
    const value: TeamPotSettings = {
      places: input.places !== undefined ? [...input.places] : before.places,
      tie: input.tie !== undefined ? (input.tie as 'split' | 'tiebreak') : before.tie,
      // Going back to a plain split forgets who was named.
      tiebreak: input.tie === 'split' ? null : before.tiebreak,
    };
    if (JSON.stringify(value.places) !== JSON.stringify(before.places) && rounds.docs.some((r) => r.data().status !== ROUND_STATUS.SCHEDULED)) {
      throw new HttpsError('failed-precondition', 'The split of the team pot is locked once a round has started.');
    }
    if (JSON.stringify(value) === JSON.stringify(before)) return before;
    tx.update(tournamentRef, { teamPot: value, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote();
    logActivity(tx, tournamentRef, usage, {
      type: 'team_pot_changed',
      actorId: uid,
      level: announce(Boolean(tournament.startedAt), 'admins'),
      data: { from: { places: before.places, tie: before.tie }, to: { places: value.places, tie: value.tie } },
    });
    return value;
  });
  await refreshTeamPotSafely(db, tournamentId, usage);
  return next;
}

export interface SetTeamPotTiebreakInput {
  tournamentId?: string;
  // The team that won the tiebreaker; null takes the choice back.
  teamId?: string | null;
  note?: string | null;
}

// Admin: name the winner of the tiebreaker for first place, with an optional description ("longest putt made").
export async function setTeamPotTiebreak(db: Firestore, uid: string, input: SetTeamPotTiebreakInput, usage: UsageTracker): Promise<TeamPotSettings> {
  const tournamentId = requireTournamentId(input.tournamentId);
  if (input.teamId !== null && typeof input.teamId !== 'string') throw new HttpsError('invalid-argument', 'teamId must be a team, or null to take the choice back');
  let note: string | null = null;
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== 'string') throw new HttpsError('invalid-argument', 'note must be text');
    note = input.note.trim() === '' ? null : input.note.trim();
    if (note !== null && note.length > MAX_NOTE) throw new HttpsError('invalid-argument', `note can be at most ${MAX_NOTE} characters`);
  }
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const next = await db.runTransaction(async (tx) => {
    const tournament = await assertAdmin(tx, tournamentRef, uid, usage);
    const before = teamPotSettingsOf(tournament);
    if (before.tie !== 'tiebreak') throw new HttpsError('failed-precondition', 'Choose "settle ties with a tiebreaker" first.');
    let tiebreak: TeamPotSettings['tiebreak'] = null;
    let teamName: string | null = null;
    if (input.teamId) {
      const team = await tx.get(tournamentRef.collection('teams').doc(input.teamId));
      usage.read();
      if (!team.exists) throw new HttpsError('not-found', 'That team is not in this tournament');
      teamName = (team.data()?.name as string | undefined) ?? null;
      tiebreak = { teamId: input.teamId, note, byId: uid, atMs: Date.now() };
    }
    const value: TeamPotSettings = { ...before, tiebreak };
    if (JSON.stringify(before.tiebreak && { t: before.tiebreak.teamId, n: before.tiebreak.note }) === JSON.stringify(tiebreak && { t: tiebreak.teamId, n: tiebreak.note })) return before;
    tx.update(tournamentRef, { teamPot: value, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote();
    logActivity(tx, tournamentRef, usage, {
      type: 'team_pot_tiebreak_set',
      actorId: uid,
      level: 'all',
      data: { teamId: tiebreak?.teamId ?? null, teamName, note: tiebreak?.note ?? null, from: before.tiebreak?.teamId ?? null },
    });
    return value;
  });
  await refreshTeamPotSafely(db, tournamentId, usage);
  return next;
}

export const setTeamPotCallable = callable<SetTeamPotInput, TeamPotSettings>('setTeamPot', async (request, usage, uid) =>
  setTeamPot(getDb(), uid, request.data ?? {}, usage),
);

export const setTeamPotTiebreakCallable = callable<SetTeamPotTiebreakInput, TeamPotSettings>('setTeamPotTiebreak', async (request, usage, uid) =>
  setTeamPotTiebreak(getDb(), uid, request.data ?? {}, usage),
);
