// Team points (docs/team-competition-design.md): the pure rules. No database here, so they are unit tested with plain data.
// Two sources turn a round into points for the teams:
//   match      every match part the sides settle is worth its value to the team of the side that won it
//   aggregate  each team's N best scores of the round are added up and the best total wins the round's points. The scores
//              are stroke play to par (lowest wins) or Stableford totals (highest wins), chosen per round.
// A round uses one source. The tournament's team score is the sum over its rounds.

export type TeamSource = 'none' | 'match' | 'aggregate';

export interface AggregateSettings {
  // How many of a team's player scores count (the team's N best).
  count: number;
  scoring: 'net' | 'gross';
  // Whose scores are added up: stroke play (to par, lowest total wins) or the round's Stableford (points plus handicap as that
  // round's setting says, highest total wins). `scoring` only applies to stroke play: Stableford says gross or net itself.
  format: 'strokePlay' | 'stableford';
  // Points for 1st place, 2nd place and so on (lowest team total first). Teams below the end of the list get nothing. Teams
  // that tie share the points of the places they span, so two teams tied for the lead split 1st and 2nd.
  places: number[];
}

export interface TeamPointsSettings {
  source: TeamSource;
  aggregate: AggregateSettings;
}

export const AGGREGATE_DEFAULT: AggregateSettings = { count: 4, scoring: 'net', format: 'strokePlay', places: [1] };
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
    format: agg.format === 'stableford' ? 'stableford' : 'strokePlay',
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
  // The holes of the part in play order, and how a part that was played out ended ("3&2"); for crediting the hole that sealed it.
  holes?: number[];
  margin?: string | null;
}

// One hole of a match as the match results record it.
export interface MatchHoleIn {
  hole: number;
  winner?: 0 | 1 | null;
  // Whose ball counted for each side on the hole.
  counted: [string | null, string | null];
}

export interface MatchIn {
  groupId: string;
  matchId: string;
  sides: [{ playerIds: string[] }, { playerIds: string[] }];
  // Null when the match is blocked (no course, mixed tables) or the round has not started.
  segments: MatchSegmentIn[] | null;
  holeResults?: MatchHoleIn[];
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
  // The parts settled so far, with who won each and, for a part played out, the hole that sealed it and whose score won it.
  settled: SettledPart[];
}

export interface SettledPart {
  key: string;
  // The side that won the part; null when it was halved or dropped.
  winnerSide: 0 | 1 | null;
  winnerTeamId: string | null;
  margin: string | null;
  // The hole that ended a part played out, and the player whose score won that hole; null when it was decided otherwise.
  hole: number | null;
  playerId: string | null;
  winnerIds: string[];
  loserIds: string[];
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
    const empty = { groupId: m.groupId, matchId: m.matchId, teams: null, problem, points: [0, 0] as [number, number], projected: [0, 0] as [number, number], unsettled: 0, settled: [] as SettledPart[] };
    if (problem || a.team === null || b.team === null) return empty;
    const segments = m.segments;
    const points: [number, number] = [0, 0];
    const projected: [number, number] = [0, 0];
    let unsettled = 0;
    const settled: SettledPart[] = [];
    if (segments === null) {
      unsettled = fallbackValues.reduce((s, v) => s + v, 0);
    } else {
      for (const s of segments) {
        if (s.points) {
          const winnerSide: 0 | 1 | null = s.points[0] > s.points[1] ? 0 : s.points[1] > s.points[0] ? 1 : null;
          const hole = s.state === 'won' && s.holes && s.thru > 0 ? (s.holes[s.thru - 1] ?? null) : null;
          const result = hole === null ? undefined : m.holeResults?.find((h) => h.hole === hole);
          settled.push({
            key: s.key,
            winnerSide,
            winnerTeamId: winnerSide === null ? null : winnerSide === 0 ? a.team : b.team,
            margin: s.state === 'won' ? s.margin ?? null : null,
            hole,
            playerId: winnerSide === null || !result ? null : result.counted[winnerSide],
            winnerIds: winnerSide === null ? [] : [...m.sides[winnerSide].playerIds],
            loserIds: winnerSide === null ? [] : [...m.sides[winnerSide === 0 ? 1 : 0].playerIds],
          });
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
    return { groupId: m.groupId, matchId: m.matchId, teams: [a.team, b.team], problem: null, points, projected, unsettled, settled };
  });
}

// The most points a round of matches can hand out: what is settled plus what is still to play. A match that cannot count adds nothing.
export function matchRoundPool(lines: TeamMatchLine[]): number {
  return lines.reduce((sum, l) => (l.teams ? sum + l.points[0] + l.points[1] + l.unsettled : sum), 0);
}

// The most points a round counted by score can hand out: the places that can be paid to these teams (what was paid once it has ended).
export function aggregateRoundPool(places: number[], teamCount: number, ended: boolean, split: Record<string, number>): number {
  return ended ? Object.values(split).reduce((a, b) => a + b, 0) : places.slice(0, teamCount).reduce((a, b) => a + b, 0);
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
  // The player's score over the holes played, for the scoring chosen: to par for stroke play, the Stableford total for
  // Stableford; null when there is none (no handicap for net, or none the format needs).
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
  // The team(s) with the best total once everyone competing has scored; empty before that.
  leaders: string[];
  // True for Stableford: the highest total is best (stroke play: the lowest).
  higherIsBetter: boolean;
}

export function aggregateRound(rows: AggregateRow[], teamIds: string[], count: number, higherIsBetter = false): AggregateResult {
  // Everything is compared as `s * value`, so the lowest is always the best.
  const s = higherIsBetter ? -1 : 1;
  const eligible = rows.filter((r) => r.teamId !== null && !r.withdrawn && !r.incomplete && r.toPar !== null && r.thru > 0);
  const worst = eligible.reduce((w, r) => Math.max(w, s * (r.toPar as number)), Number.NEGATIVE_INFINITY);
  const fill = Number.isFinite(worst) ? s * worst + 0 : Number.NEGATIVE_INFINITY;
  const teams: AggregateTeamLine[] = teamIds.map((teamId) => {
    const mine = eligible
      .filter((r) => r.teamId === teamId)
      .sort((x, y) => s * ((x.toPar as number) - (y.toPar as number)) || x.playerId.localeCompare(y.playerId))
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
  const best = comparable ? Math.min(...scored.map((t) => s * (t.total as number))) : null;
  return {
    teams,
    fill: Number.isFinite(fill) ? fill : 0,
    leaders: best === null ? [] : scored.filter((t) => s * (t.total as number) === best).map((t) => t.teamId),
    higherIsBetter,
  };
}

// The round's points from an aggregate, by place. Only meaningful once the round has ended; before that it is what the
// points would be. Nothing is awarded until every team has a score.
export function aggregatePoints(result: AggregateResult, places: number[]): Record<string, number> {
  const out: Record<string, number> = Object.fromEntries(result.teams.map((t) => [t.teamId, 0]));
  if (result.leaders.length === 0) return out;
  const s = result.higherIsBetter ? -1 : 1;
  const ranked = result.teams.filter((t) => t.total !== null).sort((a, b) => s * ((a.total as number) - (b.total as number)) || a.teamId.localeCompare(b.teamId));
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

// ---- the cup: dormant, won -------------------------------------------------------------------------------------------

export type CupState = 'open' | 'dormant' | 'won' | 'tied';

export interface CupResult {
  state: CupState;
  // The team in front; null while open.
  leaderTeamId: string | null;
}

// Where the whole team competition stands, from each team's settled points and the most it can still add.
//   open     someone behind can still pass the leader, or the leader is not alone in front
//   dormant  the leader can no longer lose, but a rival can still tie it (it has not won yet)
//   won      no rival can reach the leader's points, whatever is still to play
//   tied     everything is played and the top teams are level
// Points only ever go up as parts settle, so the leader's final total is at least what it has now.
export function cupState(teams: { teamId: string; points: number; remaining: number }[]): CupResult {
  const open: CupResult = { state: 'open', leaderTeamId: null };
  if (teams.length < 2) return open;
  const ranked = [...teams].sort((a, b) => b.points - a.points || (a.teamId < b.teamId ? -1 : 1));
  const [leader, second] = ranked;
  const rivals = ranked.slice(1);
  const best = (t: { points: number; remaining: number }) => t.points + t.remaining;
  const finished = ranked.every((t) => t.remaining === 0);
  if (finished) {
    if (leader.points <= 0) return open;
    return leader.points > second.points ? { state: 'won', leaderTeamId: leader.teamId } : { state: 'tied', leaderTeamId: null };
  }
  if (leader.points <= second.points) return open;
  if (rivals.every((r) => leader.points > best(r))) return { state: 'won', leaderTeamId: leader.teamId };
  if (rivals.every((r) => leader.points >= best(r))) return { state: 'dormant', leaderTeamId: leader.teamId };
  return open;
}

export interface CupAnnounced {
  dormant: string | null;
  decided: string | null;
}

export interface CupAnnouncement {
  kind: 'dormant' | 'decided';
  // The team in front, or null when the cup finished level.
  leaderTeamId: string | null;
}

// What to announce now, given what has been announced before. Each announcement is made once for a given team: a correction
// that takes a result back and then a score that restores it announces it again, because it is news again.
export function cupAnnouncements(result: CupResult, announced: CupAnnounced): { announce: CupAnnouncement[]; announced: CupAnnounced } {
  const next: CupAnnounced = { ...announced };
  const out: CupAnnouncement[] = [];
  if (result.state === 'open') {
    next.dormant = null;
    next.decided = null;
  } else if (result.state === 'dormant') {
    next.decided = null;
    if (announced.dormant !== result.leaderTeamId) out.push({ kind: 'dormant', leaderTeamId: result.leaderTeamId });
    next.dormant = result.leaderTeamId;
  } else {
    const key = result.state === 'tied' ? 'tie' : result.leaderTeamId;
    if (announced.decided !== key) out.push({ kind: 'decided', leaderTeamId: result.leaderTeamId });
    next.decided = key;
    // Having won, there is nothing left to say about not being able to lose.
    next.dormant = result.leaderTeamId;
  }
  return { announce: out, announced: next };
}
