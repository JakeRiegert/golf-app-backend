// Team points (docs/team-competition-design.md): the pure rules. No database here, so they are unit tested with plain data.
// Two sources turn a round into points for the teams:
//   match      every match part the sides settle is worth its value to the team of the side that won it
//   aggregate  each team's N best scores of the round are added up, the lowest total wins the round's points
// A round uses one source. The tournament's team score is the sum over its rounds.

export type TeamSource = 'none' | 'match' | 'aggregate';

export interface AggregateSettings {
  // How many of a team's player scores count (the team's N best).
  count: number;
  scoring: 'net' | 'gross';
  // Points for 1st place, 2nd place and so on (lowest team total first). Teams below the end of the list get nothing. Teams
  // that tie share the points of the places they span, so two teams tied for the lead split 1st and 2nd.
  places: number[];
}

export interface TeamPointsSettings {
  source: TeamSource;
  aggregate: AggregateSettings;
}

export const AGGREGATE_DEFAULT: AggregateSettings = { count: 4, scoring: 'net', places: [1] };
export const MAX_PLACES = 8;

export function validPlaces(value: unknown): value is number[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= MAX_PLACES && value.every((v, i) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10 && v * 2 === Math.round(v * 2) && (i === 0 || v <= value[i - 1]));
}

// What a round does for the teams. Left alone, a round with match play on scores its matches for the teams and any other
// round scores nothing, so turning match play on is all an organizer has to do.
export function teamSettingsOf(round: { teamPoints?: unknown; match?: { enabled?: unknown } | null }): TeamPointsSettings {
  const raw = (round.teamPoints ?? {}) as { source?: unknown; aggregate?: Partial<AggregateSettings> };
  const agg = raw.aggregate ?? {};
  const aggregate: AggregateSettings = {
    count: typeof agg.count === 'number' && Number.isInteger(agg.count) && agg.count >= 1 ? agg.count : AGGREGATE_DEFAULT.count,
    scoring: agg.scoring === 'gross' ? 'gross' : 'net',
    places: validPlaces(agg.places) ? [...agg.places] : [...AGGREGATE_DEFAULT.places],
  };
  const source: TeamSource =
    raw.source === 'match' || raw.source === 'aggregate' || raw.source === 'none' ? raw.source : round.match?.enabled === true ? 'match' : 'none';
  return { source, aggregate };
}

// ---- match source ------------------------------------------------------------------------------------------------

export interface MatchSegmentIn {
  key: string;
  value: number;
  state: string;
  leader: 0 | 1 | null;
  thru: number;
  // Settled points for [side 0, side 1]; null until the part is settled (played out, or decided by the organizer).
  points: [number, number] | null;
}

export interface MatchIn {
  groupId: string;
  matchId: string;
  sides: [{ playerIds: string[] }, { playerIds: string[] }];
  // Null when the match is blocked (no course, mixed tables) or the round has not started.
  segments: MatchSegmentIn[] | null;
}

export type MatchProblem = 'noTeam' | 'sameTeam' | 'mixedSide' | null;

export interface TeamMatchLine {
  groupId: string;
  matchId: string;
  // The team of side 0 and of side 1; null when the match cannot count.
  teams: [string, string] | null;
  problem: MatchProblem;
  // Points settled, and what they would be if every part ended as it stands now. Per team of the match.
  points: [number, number];
  projected: [number, number];
  // The value of the parts not settled yet.
  unsettled: number;
}

// The parts of a match, by value, when the match has no results yet (a round that has not started).
export function partValues(holesPlanned: number, pointsMode: 'one' | 'three', values: { front: number; back: number; total: number }): number[] {
  if (pointsMode === 'one' || holesPlanned <= 9) return [values.total];
  return [values.front, values.back, values.total];
}

// The one team a side belongs to, or why it has none.
function teamOfSide(playerIds: string[], teamOf: (id: string) => string | null): { team: string | null; problem: MatchProblem } {
  const teams = new Set(playerIds.map((id) => teamOf(id)));
  if (teams.has(null)) return { team: null, problem: 'noTeam' };
  if (teams.size > 1) return { team: null, problem: 'mixedSide' };
  return { team: [...teams][0] as string, problem: null };
}

export function matchTeamLines(matches: MatchIn[], teamOf: (id: string) => string | null, fallbackValues: number[]): TeamMatchLine[] {
  return matches.map((m) => {
    const a = teamOfSide(m.sides[0].playerIds, teamOf);
    const b = teamOfSide(m.sides[1].playerIds, teamOf);
    const problem: MatchProblem = a.problem ?? b.problem ?? (a.team === b.team ? 'sameTeam' : null);
    const empty = { groupId: m.groupId, matchId: m.matchId, teams: null, problem, points: [0, 0] as [number, number], projected: [0, 0] as [number, number], unsettled: 0 };
    if (problem || a.team === null || b.team === null) return empty;
    const segments = m.segments;
    const points: [number, number] = [0, 0];
    const projected: [number, number] = [0, 0];
    let unsettled = 0;
    if (segments === null) {
      unsettled = fallbackValues.reduce((s, v) => s + v, 0);
    } else {
      for (const s of segments) {
        if (s.points) {
          points[0] += s.points[0];
          points[1] += s.points[1];
          projected[0] += s.points[0];
          projected[1] += s.points[1];
          continue;
        }
        unsettled += s.value;
        if (s.state === 'notStarted' || s.thru === 0) continue;
        // Level counts as half each; the leader takes the whole part.
        if (s.leader === null) {
          projected[0] += s.value / 2;
          projected[1] += s.value / 2;
        } else {
          projected[s.leader] += s.value;
        }
      }
    }
    return { groupId: m.groupId, matchId: m.matchId, teams: [a.team, b.team], problem: null, points, projected, unsettled };
  });
}

export interface TeamPointsTotals {
  points: number;
  projected: number;
  remaining: number;
}

export function sumMatchLines(lines: TeamMatchLine[], teamIds: string[]): Record<string, TeamPointsTotals> {
  const out: Record<string, TeamPointsTotals> = Object.fromEntries(teamIds.map((id) => [id, { points: 0, projected: 0, remaining: 0 }]));
  for (const line of lines) {
    if (!line.teams) continue;
    for (const side of [0, 1] as const) {
      const t = (out[line.teams[side]] ??= { points: 0, projected: 0, remaining: 0 });
      t.points += line.points[side];
      t.projected += line.projected[side];
      t.remaining += line.unsettled;
    }
  }
  return out;
}

// ---- aggregate source --------------------------------------------------------------------------------------------

export interface AggregateRow {
  playerId: string;
  teamId: string | null;
  // The player's score to par over the holes played, for the scoring chosen; null when there is none (no handicap for net).
  toPar: number | null;
  thru: number;
  withdrawn: boolean;
  incomplete: boolean;
}

export interface AggregateTeamLine {
  teamId: string;
  // Total to par of the team's counted scores, missing places included; null before any of the team has a score.
  total: number | null;
  counted: { playerId: string; toPar: number }[];
  // How many of the N places nobody filled (each counts as the worst score in the round).
  missing: number;
}

export interface AggregateResult {
  teams: AggregateTeamLine[];
  // The score a missing place counts as: the worst to-par in the round's field.
  fill: number;
  // The team(s) with the lowest total once anyone has scored; empty before that.
  leaders: string[];
}

export function aggregateRound(rows: AggregateRow[], teamIds: string[], count: number): AggregateResult {
  const eligible = rows.filter((r) => r.teamId !== null && !r.withdrawn && !r.incomplete && r.toPar !== null && r.thru > 0);
  const fill = eligible.reduce((worst, r) => Math.max(worst, r.toPar as number), Number.NEGATIVE_INFINITY);
  const teams: AggregateTeamLine[] = teamIds.map((teamId) => {
    const mine = eligible
      .filter((r) => r.teamId === teamId)
      .sort((x, y) => (x.toPar as number) - (y.toPar as number) || x.playerId.localeCompare(y.playerId))
      .slice(0, count)
      .map((r) => ({ playerId: r.playerId, toPar: r.toPar as number }));
    const missing = count - mine.length;
    if (mine.length === 0) return { teamId, total: null, counted: mine, missing };
    return { teamId, total: mine.reduce((s, c) => s + c.toPar, 0) + missing * fill, counted: mine, missing };
  });
  const scored = teams.filter((t) => t.total !== null);
  // Every team that has players needs a total to be compared: a team with nobody scoring yet is not ahead of one that
  // has. A team with nobody on it at all is not in the competition this round.
  const fielded = new Set(rows.filter((r) => r.teamId !== null && !r.withdrawn).map((r) => r.teamId));
  const competing = teams.filter((t) => fielded.has(t.teamId));
  const comparable = competing.length > 0 && competing.every((t) => t.total !== null);
  const best = comparable ? Math.min(...scored.map((t) => t.total as number)) : null;
  return { teams, fill: Number.isFinite(fill) ? fill : 0, leaders: best === null ? [] : scored.filter((t) => t.total === best).map((t) => t.teamId) };
}

// The round's points from an aggregate, by place. Only meaningful once the round has ended; before that it is what the
// points would be. Nothing is awarded until every team has a score.
export function aggregatePoints(result: AggregateResult, places: number[]): Record<string, number> {
  const out: Record<string, number> = Object.fromEntries(result.teams.map((t) => [t.teamId, 0]));
  if (result.leaders.length === 0) return out;
  const ranked = result.teams.filter((t) => t.total !== null).sort((a, b) => (a.total as number) - (b.total as number) || a.teamId.localeCompare(b.teamId));
  let i = 0;
  while (i < ranked.length) {
    let j = i;
    while (j + 1 < ranked.length && ranked[j + 1].total === ranked[i].total) j += 1;
    let sum = 0;
    for (let k = i; k <= j; k++) sum += places[k] ?? 0;
    for (let k = i; k <= j; k++) out[ranked[k].teamId] = sum / (j - i + 1);
    i = j + 1;
  }
  return out;
}

// ---- the tournament ----------------------------------------------------------------------------------------------

export interface RoundTeamTotals {
  roundId: string;
  status: string;
  totals: Record<string, TeamPointsTotals>;
}

export interface TournamentTeamLine {
  teamId: string;
  points: number;
  projected: number;
  remaining: number;
  rounds: Record<string, number>;
}

// Adds the rounds up. A cancelled round never counts, and a scheduled round only adds points still to play.
export function tournamentTeams(teamIds: string[], rounds: RoundTeamTotals[]): TournamentTeamLine[] {
  const out = new Map<string, TournamentTeamLine>(teamIds.map((id) => [id, { teamId: id, points: 0, projected: 0, remaining: 0, rounds: {} }]));
  for (const round of rounds) {
    if (round.status === 'cancelled') continue;
    for (const [teamId, t] of Object.entries(round.totals)) {
      const line = out.get(teamId);
      if (!line) continue;
      line.points += t.points;
      line.projected += t.projected;
      line.remaining += round.status === 'finalized' ? 0 : t.remaining;
      line.rounds[round.roundId] = t.points;
    }
  }
  return [...out.values()].sort((a, b) => b.points - a.points || b.projected - a.projected || a.teamId.localeCompare(b.teamId));
}
