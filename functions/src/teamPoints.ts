import { DocumentData, DocumentReference, FieldValue, Firestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { assertNoSideFormat, matchesOfGroup } from './sideBoard';
import * as logger from 'firebase-functions/logger';

import { announce, logActivity } from './activity';
import { assertAdmin, requireId, requireTournamentId } from './authz';
import { getDb } from './firestore';
import { MATCH_STANDINGS } from './match';
import { matchSettingsOf } from './matchRules';
import { sameValue } from './roundRules';
import { ROUND_STATUS } from './rounds';
import {
  AGGREGATE_DEFAULT,
  CupAnnounced,
  cupAnnouncements,
  cupState,
  SettledPart,
  MAX_PLACES,
  validPlaces,
  aggregatePoints,
  aggregateRoundPool,
  aggregateRound,
  AggregateRow,
  MatchIn,
  matchRoundPool,
  matchTeamLines,
  partValues,
  RoundTeamTotals,
  sumMatchLines,
  TeamPointsSettings,
  teamSettingsOf,
  tournamentTeams,
  TeamPointsTotals,
} from './teamRules';
import { refreshTeamPotSafely } from './teamPot';
import { callable, UsageTracker } from './usage';

// The team competition (docs/team-competition-design.md). Three documents:
//   tournaments/{id}.teamCompetition              { enabled }  the organizer's switch
//   tournaments/{id}/rounds/{rid}.teamPoints      { source, aggregate }  what the round does for the teams
//   tournaments/{id}/rounds/{rid}/standings/teams  one round's team points, with the matches or scores behind them
//   tournaments/{id}/standings/teams               the tournament's team score: every round added up
// All derived, written only here, and rebuilt after every change that moves a number (see recomputeStandings and the
// match actions). No money in any of it, so the audience is the leaderboard's, spectators of a public tournament included.
// A player's team is the one they had when the round started (round.teamsAtStart); before that, the roster's.

export const TEAM_STANDINGS = 'teams';
export const TEAM_VERSION = 2;
const MAX_COUNT = 20;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ---- the pieces ----------------------------------------------------------------------------------------------------

interface TeamInfo {
  id: string;
  name: string;
  color: string | null;
}

async function readTeams(tournamentRef: DocumentReference, usage: UsageTracker): Promise<{ teams: TeamInfo[]; basisMs: number }> {
  const snap = await tournamentRef.collection('teams').get();
  usage.read(snap.size);
  let basisMs = 0;
  for (const d of snap.docs) basisMs = Math.max(basisMs, d.updateTime.toMillis());
  return {
    teams: snap.docs
      .map((d) => ({ id: d.id, name: (d.data().name as string) ?? d.id, color: (d.data().color as string | null) ?? null }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    basisMs,
  };
}

// ---- one round -------------------------------------------------------------------------------------------------------

export async function refreshTeamPointsSafely(db: Firestore, tournamentId: string, roundId: string, usage: UsageTracker): Promise<void> {
  try {
    await refreshTeamPoints(db, tournamentId, roundId, usage);
  } catch (error) {
    logger.error('team_points_failed', { event: 'team_points_failed', tournamentId, roundId, error: String(error) });
  }
}

export async function refreshAllTeamPointsSafely(db: Firestore, tournamentId: string, usage: UsageTracker): Promise<void> {
  try {
    const tournamentRef = db.collection('tournaments').doc(tournamentId);
    const t = await tournamentRef.get();
    usage.read();
    if (t.data()?.teamCompetition?.enabled !== true) {
      // Switched off: the scoreboard says so (and drops the teams), rather than keeping the last numbers.
      if (t.exists) await refreshTournamentTeams(db, tournamentId, usage);
      return;
    }
    const rounds = await tournamentRef.collection('rounds').get();
    usage.read(rounds.size);
    for (const r of rounds.docs) await refreshTeamPoints(db, tournamentId, r.id, usage, { tournamentLater: true });
    await refreshTournamentTeams(db, tournamentId, usage);
  } catch (error) {
    logger.error('team_points_failed', { event: 'team_points_failed', tournamentId, error: String(error) });
  }
}

export async function refreshTeamPoints(db: Firestore, tournamentId: string, roundId: string, usage: UsageTracker, opts: { tournamentLater?: boolean } = {}): Promise<boolean> {
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const standingsRef = roundRef.collection('standings').doc(TEAM_STANDINGS);

  const [tournamentSnap, roundSnap] = await Promise.all([tournamentRef.get(), roundRef.get()]);
  usage.read(2);
  const round = roundSnap.data();
  if (!round || tournamentSnap.data()?.teamCompetition?.enabled !== true) return false;
  const settings = teamSettingsOf(round);
  let wrote = false;
  if (settings.source === 'none' || round.status === ROUND_STATUS.CANCELLED) {
    // Nothing counts from this round: a document left from an earlier setting must not.
    const existing = await standingsRef.get();
    usage.read();
    if (existing.exists) {
      await standingsRef.delete();
      usage.wrote();
      wrote = true;
    }
  } else {
    wrote = await buildRound(db, tournamentRef, roundRef, standingsRef, round, roundSnap.updateTime?.toMillis() ?? 0, settings, usage);
  }
  if (!opts.tournamentLater) await refreshTournamentTeams(db, tournamentId, usage);
  return wrote;
}

async function buildRound(
  db: Firestore,
  tournamentRef: DocumentReference,
  roundRef: DocumentReference,
  standingsRef: DocumentReference,
  round: DocumentData,
  roundMs: number,
  settings: TeamPointsSettings,
  usage: UsageTracker,
): Promise<boolean> {
  const started = round.status !== ROUND_STATUS.SCHEDULED;
  const ended = round.status === ROUND_STATUS.FINALIZED;
  const wantsStableford = settings.source === 'aggregate' && settings.aggregate.format === 'stableford';
  const [{ teams, basisMs: teamsMs }, roster, groups, matchDoc, strokeDoc, stablefordDoc] = await Promise.all([
    readTeams(tournamentRef, usage),
    tournamentRef.collection('players').get(),
    roundRef.collection('groups').get(),
    roundRef.collection('standings').doc(MATCH_STANDINGS).get(),
    roundRef.collection('standings').doc('strokePlay').get(),
    wantsStableford ? roundRef.collection('standings').doc('stableford').get() : Promise.resolve(null),
  ]);
  usage.read(roster.size + groups.size + (wantsStableford ? 3 : 2));
  let basisMs = Math.max(roundMs, teamsMs);
  for (const d of [...roster.docs, ...groups.docs]) basisMs = Math.max(basisMs, d.updateTime.toMillis());
  if (matchDoc.exists) basisMs = Math.max(basisMs, matchDoc.updateTime?.toMillis() ?? 0);
  if (strokeDoc.exists) basisMs = Math.max(basisMs, strokeDoc.updateTime?.toMillis() ?? 0);
  if (stablefordDoc?.exists) basisMs = Math.max(basisMs, stablefordDoc.updateTime?.toMillis() ?? 0);

  const frozen = (started ? (round.teamsAtStart ?? {}) : {}) as Record<string, string>;
  const rosterTeam = new Map(roster.docs.map((d) => [d.id, (d.data().teamId as string | null) ?? null]));
  const teamIds = teams.map((t) => t.id);
  const teamOf = (id: string): string | null => {
    const team = frozen[id] ?? rosterTeam.get(id) ?? null;
    return team !== null && teamIds.includes(team) ? team : null;
  };

  const totals: Record<string, TeamPointsTotals> = Object.fromEntries(teamIds.map((id) => [id, { points: 0, projected: 0, remaining: 0 }]));
  const doc: Record<string, unknown> = {
    formatId: TEAM_STANDINGS,
    version: TEAM_VERSION,
    source: settings.source,
    roundStatus: round.status,
    provisional: !ended,
    ended,
    totals,
    matches: [],
    aggregate: null,
    playersInMatches: {},
    basisMs,
    updatedAt: FieldValue.serverTimestamp(),
  };

  if (settings.source === 'match') {
    const match = matchSettingsOf(round);
    const fromDoc = new Map<string, { segments: MatchIn['segments']; holeResults: MatchIn['holeResults'] }>();
    for (const m of ((matchDoc.data()?.matches ?? []) as { matchId: string; result?: { segments?: MatchIn['segments']; holes?: MatchIn['holeResults'] } }[])) {
      fromDoc.set(m.matchId, { segments: m.result?.segments ?? null, holeResults: m.result?.holes });
    }
    const inputs: MatchIn[] = [];
    for (const g of groups.docs) {
      for (const m of matchesOfGroup(round, g.data()) as { id?: string | null; sides: MatchIn['sides'] }[]) {
        if (typeof m.id !== 'string') continue;
        inputs.push({ groupId: g.id, matchId: m.id, sides: m.sides, segments: fromDoc.get(m.id)?.segments ?? null, holeResults: fromDoc.get(m.id)?.holeResults });
      }
    }
    const lines = matchTeamLines(inputs, teamOf, partValues(round.holesPlanned, match.pointsMode, match.values));
    Object.assign(totals, sumMatchLines(lines, teamIds));
    doc.matches = lines;
    doc.pool = matchRoundPool(lines);
    const inMatches: Record<string, number> = Object.fromEntries(teamIds.map((id) => [id, 0]));
    for (const m of inputs) {
      for (const side of m.sides) for (const id of side.playerIds) if (teamOf(id) !== null) inMatches[teamOf(id) as string] += 1;
    }
    doc.playersInMatches = inMatches;
  } else {
    const agg = settings.aggregate;
    const stableford = agg.format === 'stableford';
    const source = stableford ? stablefordDoc?.data() : strokeDoc.data();
    const rows: AggregateRow[] = ((source?.rows ?? []) as DocumentData[]).map((r) => ({
      playerId: r.playerId as string,
      teamId: teamOf(r.playerId as string),
      // Stroke play: the score to par. Stableford: the round's total (points plus handicap, as that round's setting says).
      toPar: stableford ? num(r.total) : num(r[agg.scoring]?.toPar),
      thru: num(r.thru) ?? 0,
      withdrawn: r.withdrawn === true,
      incomplete: r.incomplete === true,
    }));
    const result = aggregateRound(rows, teamIds, agg.count, stableford);
    const split = aggregatePoints(result, agg.places);
    doc.pool = aggregateRoundPool(agg.places, teamIds.length, ended, split);
    for (const id of teamIds) {
      totals[id] = { points: ended ? split[id] : 0, projected: split[id], remaining: ended ? 0 : agg.places[0] };
    }
    doc.aggregate = {
      ...agg,
      ...result,
      // The round was set to count Stableford but does not play it: nothing can be counted.
      missingFormat: stableford && !stablefordDoc?.exists,
      noHandicap: rows.filter((r) => r.teamId !== null && r.toPar === null && !r.withdrawn).map((r) => r.playerId),
    };
  }

  return db.runTransaction(async (tx) => {
    const existing = (await tx.get(standingsRef)).data();
    usage.read();
    // Nothing newer than what is stored (the settings live in the round document, whose time is in the basis). A deleted
    // team leaves no time behind, so the list of teams is compared as well.
    if (existing && existing.version === TEAM_VERSION && num(existing.basisMs) !== null && existing.basisMs >= basisMs && sameValue(Object.keys(existing.totals ?? {}).sort(), [...teamIds].sort())) return false;
    tx.set(standingsRef, doc);
    usage.wrote();
    return true;
  });
}

// ---- the tournament ----------------------------------------------------------------------------------------------------

export async function refreshTournamentTeams(db: Firestore, tournamentId: string, usage: UsageTracker): Promise<void> {
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const standingsRef = tournamentRef.collection('standings').doc(TEAM_STANDINGS);
  const tournament = (await tournamentRef.get()).data();
  usage.read();
  if (!tournament) return;
  if (tournament.teamCompetition?.enabled !== true) {
    // What was already announced is kept, so turning the competition back on does not announce the same cup again.
    const before = (await standingsRef.get()).data();
    usage.read();
    await standingsRef.set({
      version: TEAM_VERSION,
      enabled: false,
      teams: [],
      rounds: [],
      provisional: true,
      tied: false,
      ...(before?.cup ? { cup: before.cup } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    });
    usage.wrote();
    await refreshTeamPotSafely(db, tournamentId, usage);
    return;
  }
  const { teams } = await readTeams(tournamentRef, usage);
  const rounds = await tournamentRef.collection('rounds').get();
  usage.read(rounds.size);
  const roundInfo: { roundId: string; number: number | null; name: string | null; status: string; source: string; pool: number | null; totals: Record<string, TeamPointsTotals> | null }[] = [];
  const totals: RoundTeamTotals[] = [];
  // Every part settled so far, to see which ones a refresh has just settled; and whether a round still to play has no figures yet.
  const settledNow = new Map<string, SettledPart & { roundId: string; number: number | null; matchId: string }>();
  let unknownRound = false;
  for (const r of rounds.docs) {
    const data = r.data();
    const source = teamSettingsOf(data).source;
    if (source === 'none' || data.status === ROUND_STATUS.CANCELLED) continue;
    const snap = await r.ref.collection('standings').doc(TEAM_STANDINGS).get();
    usage.read();
    const info = { roundId: r.id, number: num(data.number), name: (data.name as string | null) ?? null, status: data.status as string, source, pool: null as number | null, totals: null as Record<string, TeamPointsTotals> | null };
    roundInfo.push(info);
    if (snap.exists) {
      const roundTotals = (snap.data()?.totals ?? {}) as Record<string, TeamPointsTotals>;
      totals.push({ roundId: r.id, status: data.status as string, totals: roundTotals });
      info.totals = roundTotals;
      // A round from before pools were recorded: once it has ended everything is settled, so the pool is what was handed out.
      const stored = num(snap.data()?.pool);
      info.pool = stored ?? (data.status === ROUND_STATUS.FINALIZED ? Object.values(roundTotals).reduce((a, t) => a + t.points, 0) : null);
      for (const line of (snap.data()?.matches ?? []) as { matchId: string; settled?: SettledPart[] }[]) {
        for (const part of line.settled ?? []) settledNow.set(`${r.id}/${line.matchId}/${part.key}`, { ...part, roundId: r.id, number: num(data.number), matchId: line.matchId });
      }
    } else if (data.status !== ROUND_STATUS.FINALIZED) {
      unknownRound = true;
    } else {
      info.pool = 0;
    }
  }
  roundInfo.sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
  const lines = tournamentTeams(teams.map((t) => t.id), totals);
  const byId = new Map(teams.map((t) => [t.id, t]));
  const tied = lines.length > 1 && lines[0].points === lines[1].points;
  const nameOf = (id: string | null) => (id === null ? null : byId.get(id)?.name ?? id);
  // With a round still to play whose figures are not there yet, nobody can be sure of anything: the cup stays open.
  const cup = unknownRound || roundInfo.length === 0 ? { state: 'open' as const, leaderTeamId: null } : cupState(lines);
  await db.runTransaction(async (tx) => {
    const prev = (await tx.get(standingsRef)).data();
    usage.read();
    const prevCup = prev?.cup as { announced?: CupAnnounced; settledKeys?: string[] } | undefined;
    // A tournament from before the cup announcements: start from where it stands, silently.
    const legacy = prev !== undefined && prev.enabled === true && prevCup === undefined;
    const before: CupAnnounced = prevCup?.announced ?? { dormant: legacy && cup.state !== 'open' ? cup.leaderTeamId : null, decided: legacy && (cup.state === 'won' || cup.state === 'tied') ? (cup.state === 'tied' ? 'tie' : cup.leaderTeamId) : null };
    const known = new Set(prevCup?.settledKeys ?? []);
    const fresh = [...settledNow.entries()].filter(([key]) => !known.has(key)).map(([, part]) => part);
    const { announce: toAnnounce, announced } = cupAnnouncements(cup, before);
    const standings = lines.map((l) => ({ teamId: l.teamId, name: nameOf(l.teamId), points: l.points }));
    let banner: unknown = prev?.cup && (cup.state === 'dormant' || cup.state === 'won' || cup.state === 'tied') ? (prev.cup as { banner?: unknown }).banner ?? null : null;
    for (const a of toAnnounce) {
      const sealed = fresh
        .filter((p) => (a.leaderTeamId === null ? p.winnerTeamId !== null : p.winnerTeamId === a.leaderTeamId))
        .map((p) => ({ roundId: p.roundId, number: p.number, matchId: p.matchId, key: p.key, hole: p.hole, margin: p.margin, playerId: p.playerId, winnerIds: p.winnerIds, loserIds: p.loserIds, winnerTeamName: nameOf(p.winnerTeamId) }));
      const data = { leaderTeamId: a.leaderTeamId, leaderName: nameOf(a.leaderTeamId), tiedNames: a.leaderTeamId === null ? lines.filter((l) => l.points === lines[0].points).map((l) => nameOf(l.teamId)) : [], standings, sealed };
      logActivity(tx, tournamentRef, usage, { type: a.kind === 'dormant' ? 'cup_dormant' : 'cup_decided', actorId: 'system', level: 'all', data });
      banner = { kind: a.kind, ...data };
    }
    tx.set(standingsRef, {
      version: TEAM_VERSION,
      enabled: true,
      provisional: roundInfo.some((r) => r.status !== ROUND_STATUS.FINALIZED) || roundInfo.length === 0,
      tied,
      teams: lines.map((l) => ({ ...l, name: byId.get(l.teamId)?.name ?? l.teamId, color: byId.get(l.teamId)?.color ?? null })),
      rounds: roundInfo,
      // Every point the cup can hand out, settled and to play; null while a round's figures are not there yet.
      pool: roundInfo.every((r) => r.pool !== null) ? roundInfo.reduce((a, r) => a + (r.pool as number), 0) : null,
      cup: { state: cup.state, leaderTeamId: cup.leaderTeamId, announced, settledKeys: [...settledNow.keys()].sort(), banner: cup.state === 'open' ? null : banner },
      updatedAt: FieldValue.serverTimestamp(),
    });
    usage.wrote();
  });
  await refreshTeamPotSafely(db, tournamentId, usage);
}

// ---- the organizer's two settings ----------------------------------------------------------------------------------------

export interface SetTeamCompetitionInput {
  tournamentId?: string;
  enabled?: boolean;
}

// Admin: turn the team competition on or off for the tournament. It needs at least two teams.
export async function setTeamCompetition(db: Firestore, uid: string, input: SetTeamCompetitionInput, usage: UsageTracker): Promise<{ enabled: boolean }> {
  const tournamentId = requireTournamentId(input.tournamentId);
  if (typeof input.enabled !== 'boolean') throw new HttpsError('invalid-argument', 'enabled must be true or false');
  const enabled = input.enabled;
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const changed = await db.runTransaction(async (tx) => {
    const tournament = await assertAdmin(tx, tournamentRef, uid, usage);
    const before = tournament.teamCompetition?.enabled === true;
    if (before === enabled) return false;
    if (enabled) {
      const teams = await tx.get(tournamentRef.collection('teams'));
      usage.read(teams.size);
      if (teams.size < 2) throw new HttpsError('failed-precondition', 'Make at least two teams first.');
    }
    tx.update(tournamentRef, { teamCompetition: { enabled }, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote();
    logActivity(tx, tournamentRef, usage, {
      type: 'team_competition_changed',
      actorId: uid,
      level: announce(Boolean(tournament.startedAt), 'admins'),
      data: { enabled },
    });
    return true;
  });
  if (changed) await refreshAllTeamPointsSafely(db, tournamentId, usage);
  return { enabled };
}

export interface SetRoundTeamPointsInput {
  tournamentId?: string;
  roundId?: string;
  source?: string;
  count?: number;
  scoring?: string;
  // 'strokePlay' (default) or 'stableford': whose scores the teams' best scores are taken from.
  format?: string;
  // Points for 1st, 2nd, 3rd place and so on, highest first.
  places?: number[];
}

// Admin: say where a round's team points come from. Only the fields sent change. Until the round ends.
export async function setRoundTeamPoints(db: Firestore, uid: string, input: SetRoundTeamPointsInput, usage: UsageTracker): Promise<TeamPointsSettings> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  for (const key of Object.keys(input)) {
    if (!['tournamentId', 'roundId', 'source', 'count', 'scoring', 'format', 'places'].includes(key)) throw new HttpsError('invalid-argument', `${key} is not a team points setting`);
  }
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const next = await db.runTransaction(async (tx) => {
    const tournament = await assertAdmin(tx, tournamentRef, uid, usage);
    const snap = await tx.get(roundRef);
    usage.read();
    const round = snap.data();
    if (!round) throw new HttpsError('not-found', 'Round not found in this tournament');
    if (round.status !== ROUND_STATUS.SCHEDULED && round.status !== ROUND_STATUS.LIVE) {
      throw new HttpsError('failed-precondition', `This round is ${round.status}, so its team points can no longer be changed`);
    }
    const before = teamSettingsOf(round);
    let source = before.source;
    if (input.source !== undefined) {
      if (input.source !== 'none' && input.source !== 'match' && input.source !== 'aggregate') throw new HttpsError('invalid-argument', "source must be 'none', 'match' or 'aggregate'");
      source = input.source;
    }
    if (source === 'aggregate') assertNoSideFormat(round, 'team points from the best scores');
    const aggregate = { ...before.aggregate };
    if (input.count !== undefined) {
      if (!Number.isInteger(input.count) || input.count < 1 || input.count > MAX_COUNT) throw new HttpsError('invalid-argument', `count must be a whole number from 1 to ${MAX_COUNT}`);
      aggregate.count = input.count;
    }
    if (input.scoring !== undefined) {
      if (input.scoring !== 'net' && input.scoring !== 'gross') throw new HttpsError('invalid-argument', "scoring must be 'net' or 'gross'");
      aggregate.scoring = input.scoring;
    }
    if (input.format !== undefined) {
      if (input.format !== 'strokePlay' && input.format !== 'stableford') throw new HttpsError('invalid-argument', "format must be 'strokePlay' or 'stableford'");
      if (input.format === 'stableford' && !((round.formats ?? []) as { formatId?: string }[]).some((f) => f.formatId === 'stableford')) {
        throw new HttpsError('failed-precondition', 'Turn Stableford on for this round first (round card, Stableford box), then count it for the teams.');
      }
      aggregate.format = input.format;
    }
    if (input.places !== undefined) {
      if (!validPlaces(input.places)) {
        throw new HttpsError('invalid-argument', `places must be a list of 1 to ${MAX_PLACES} numbers from 0 to 10 in steps of one half, highest first (points for 1st place, 2nd place and so on)`);
      }
      aggregate.places = [...input.places];
    }
    const value: TeamPointsSettings = { source, aggregate: { ...AGGREGATE_DEFAULT, ...aggregate } };
    if (round.teamPoints !== undefined && sameValue(before, value)) return before;
    if (round.teamPoints === undefined && sameValue(before, value) && input.source === undefined) return before;
    tx.update(roundRef, { teamPoints: value, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote();
    logActivity(tx, tournamentRef, usage, {
      type: 'round_team_points_changed',
      actorId: uid,
      level: announce(Boolean(tournament.startedAt), 'admins'),
      data: { roundId, number: round.number ?? null, from: before, to: value },
    });
    return value;
  });
  await refreshTeamPointsSafely(db, tournamentId, roundId, usage);
  return next;
}

export const setTeamCompetitionCallable = callable<SetTeamCompetitionInput, { enabled: boolean }>('setTeamCompetition', async (request, usage, uid) =>
  setTeamCompetition(getDb(), uid, request.data ?? {}, usage),
);

export const setRoundTeamPointsCallable = callable<SetRoundTeamPointsInput, TeamPointsSettings>('setRoundTeamPoints', async (request, usage, uid) =>
  setRoundTeamPoints(getDb(), uid, request.data ?? {}, usage),
);
