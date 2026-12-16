import { ScoredHole } from './golfRules';
import { ViewResult } from './strokePlay';

// The round recap, the calculation (docs/user-and-admin-guide.md, "Recaps"). Pure functions: from each player's scored
// holes and the round's standings to the three layers a person can open after a round, with no database in sight so
// every rule is unit-tested against plain data.
//
//   field recap     the whole round: winner, the toughest and easiest holes, the 18-hole breakdown (how the field
//                   scored each hole and where the spread falls), highlights
//   group recap     the people you played with, side by side
//   personal recap  your own round, hole by hole, next to what the field did on each hole
//
// This module is the stroke-play section of the recap. A game added later (skins first) brings its own section and
// leaves this one alone.

export const RECAP_VERSION = 1;

// Lists shown in the recap (who made the best score on a hole, the birdies) stop here; the rest is a count.
export const MAX_LISTED = 10;
export const MAX_HIGHLIGHTS = 20;

export type Bucket = 'eagle' | 'birdie' | 'par' | 'bogey' | 'double';
export const BUCKETS: Bucket[] = ['eagle', 'birdie', 'par', 'bogey', 'double'];

// Score against the player's own par: two under or better is "eagle" (the bucket's name for eagle or better), two
// over or worse is "double" (double bogey or worse). A pickup is the score the player was assigned, so it counts here
// like any other high score and is also counted on its own.
export function bucketOf(toPar: number): Bucket {
  if (toPar <= -2) return 'eagle';
  if (toPar === -1) return 'birdie';
  if (toPar === 0) return 'par';
  if (toPar === 1) return 'bogey';
  return 'double';
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);
const emptyBuckets = (): Record<Bucket, number> => ({ eagle: 0, birdie: 0, par: 0, bogey: 0, double: 0 });

// ---- inputs -------------------------------------------------------------------------------------------------

export interface RecapHoleInfo {
  hole: number;
  // The men's (or only) par and hole ranking of the course; a player's own par is on each of their scored holes.
  par: number;
  strokeIndex: number | null;
  yards: number | null;
}

export interface RecapPlayerInput {
  playerId: string;
  groupId: string | null;
  teamId: string | null;
  // Scored holes in play order (see buildHoleTable in golfRules.ts).
  holes: ScoredHole[];
  pickups: number;
  incomplete: boolean;
  playingHandicap: number | null;
  gross: ViewResult | null;
  net: ViewResult | null;
}

export interface RecapInput {
  // The holes the round counts, in play order.
  holesInPlay: RecapHoleInfo[];
  players: RecapPlayerInput[];
}

// ---- the hole breakdown -------------------------------------------------------------------------------------

export interface ListedPlayers {
  strokes: number;
  playerIds: string[];
  // How many more players made the same score and are not listed.
  more: number;
}

export interface HoleRecap {
  hole: number;
  par: number;
  strokeIndex: number | null;
  yards: number | null;
  // How many players have a score on this hole.
  scored: number;
  avgStrokes: number | null;
  // Average score to par, using each player's own par. 1 = the toughest hole of the round.
  avgToPar: number | null;
  rank: number | null;
  // The same on net scores (players with a handicap only).
  netScored: number;
  netAvgToPar: number | null;
  netRank: number | null;
  dist: Record<Bucket, number>;
  pickups: number;
  best: ListedPlayers | null;
  worst: ListedPlayers | null;
}

function listed(entries: { playerId: string; strokes: number }[], pick: 'min' | 'max'): ListedPlayers | null {
  if (entries.length === 0) return null;
  const target = pick === 'min' ? Math.min(...entries.map((e) => e.strokes)) : Math.max(...entries.map((e) => e.strokes));
  const ids = entries.filter((e) => e.strokes === target).map((e) => e.playerId).sort();
  return { strokes: target, playerIds: ids.slice(0, MAX_LISTED), more: Math.max(0, ids.length - MAX_LISTED) };
}

// Competition ranking (1, 2, 2, 4): holes with the same average share a rank. `direction` 'desc' ranks the highest
// value first (the toughest hole has the highest average score to par).
function competitionRanks(values: (number | null)[], direction: 'asc' | 'desc'): (number | null)[] {
  return values.map((v) => {
    if (v === null) return null;
    const better = values.filter((o) => o !== null && (direction === 'desc' ? o > v : o < v)).length;
    return better + 1;
  });
}

export function buildHoleRecaps(input: RecapInput): HoleRecap[] {
  const table = input.holesInPlay.map((info) => {
    const entries: { playerId: string; hole: ScoredHole; hasNet: boolean }[] = [];
    for (const p of input.players) {
      const hole = p.holes.find((h) => h.hole === info.hole);
      if (hole) entries.push({ playerId: p.playerId, hole, hasNet: p.net !== null });
    }
    const dist = emptyBuckets();
    for (const e of entries) dist[bucketOf(e.hole.strokes - e.hole.par)] += 1;
    const net = entries.filter((e) => e.hasNet);
    return {
      info,
      scored: entries.length,
      avgStrokes: entries.length ? round2(sum(entries.map((e) => e.hole.strokes)) / entries.length) : null,
      rawAvgToPar: entries.length ? sum(entries.map((e) => e.hole.strokes - e.hole.par)) / entries.length : null,
      netScored: net.length,
      rawNetAvgToPar: net.length ? sum(net.map((e) => e.hole.net - e.hole.par)) / net.length : null,
      dist,
      pickups: entries.filter((e) => e.hole.kind === 'pickup').length,
      best: listed(entries.map((e) => ({ playerId: e.playerId, strokes: e.hole.strokes })), 'min'),
      worst: listed(entries.map((e) => ({ playerId: e.playerId, strokes: e.hole.strokes })), 'max'),
    };
  });
  // Ranked on the unrounded averages so two holes the rounding makes look level are still told apart.
  const ranks = competitionRanks(table.map((t) => t.rawAvgToPar), 'desc');
  const netRanks = competitionRanks(table.map((t) => t.rawNetAvgToPar), 'desc');
  return table.map(
    (t, i): HoleRecap => ({
      hole: t.info.hole,
      par: t.info.par,
      strokeIndex: t.info.strokeIndex,
      yards: t.info.yards,
      scored: t.scored,
      avgStrokes: t.avgStrokes,
      avgToPar: t.rawAvgToPar === null ? null : round2(t.rawAvgToPar),
      rank: ranks[i],
      netScored: t.netScored,
      netAvgToPar: t.rawNetAvgToPar === null ? null : round2(t.rawNetAvgToPar),
      netRank: netRanks[i],
      dist: t.dist,
      pickups: t.pickups,
      best: t.best,
      worst: t.worst,
    }),
  );
}

// The toughest and easiest holes by the field's average score to par. Only named when at least two holes have scores
// and they do not all play the same: with nothing to tell them apart, "toughest" would be a coin toss. A tie names
// every hole in it.
export function extremeHoles(holes: HoleRecap[]): { toughest: number[]; easiest: number[] } {
  const scored = holes.filter((h) => h.avgToPar !== null && h.rank !== null);
  if (scored.length < 2) return { toughest: [], easiest: [] };
  const hardest = Math.min(...scored.map((h) => h.rank as number));
  const easiestRank = Math.max(...scored.map((h) => h.rank as number));
  if (hardest === easiestRank) return { toughest: [], easiest: [] };
  return {
    toughest: scored.filter((h) => h.rank === hardest).map((h) => h.hole),
    easiest: scored.filter((h) => h.rank === easiestRank).map((h) => h.hole),
  };
}

// ---- the field recap ----------------------------------------------------------------------------------------

export interface Winner {
  playerIds: string[];
  total: number;
  toPar: number;
  // Strokes ahead of the next player; null when nobody else is ranked.
  margin: number | null;
}

function winnerOf(players: RecapPlayerInput[], view: 'gross' | 'net'): Winner | null {
  const ranked = players
    .map((p) => ({ id: p.playerId, v: view === 'gross' ? p.gross : p.net }))
    .filter((e): e is { id: string; v: ViewResult } => e.v !== null && e.v.rank !== null);
  if (ranked.length === 0) return null;
  const top = ranked.filter((e) => e.v.rank === 1);
  if (top.length === 0) return null;
  const others = ranked.filter((e) => e.v.rank !== 1).map((e) => e.v.toPar);
  return {
    playerIds: top.map((e) => e.id).sort(),
    total: top[0].v.total,
    toPar: top[0].v.toPar,
    margin: others.length ? Math.min(...others) - top[0].v.toPar : null,
  };
}

export interface Highlight {
  playerId: string;
  hole: number;
  strokes: number;
  par: number;
  bucket: 'eagle' | 'birdie';
}

export interface FieldRecap {
  version: number;
  // Players with at least one score, and how many of them have every hole.
  players: number;
  finished: number;
  holesInPlay: number;
  winner: { gross: Winner | null; net: Winner | null };
  holes: HoleRecap[];
  toughest: number[];
  easiest: number[];
  // The field's average score to par over the first half and the second half of the holes in play.
  front: number | null;
  back: number | null;
  counts: Record<Bucket, number>;
  pickups: number;
  highlights: Highlight[];
  // Highlights beyond the listed ones.
  moreHighlights: number;
}

export function buildFieldRecap(input: RecapInput, holes: HoleRecap[]): FieldRecap {
  const scoring = input.players.filter((p) => p.holes.length > 0);
  const n = input.holesInPlay.length;
  const finished = scoring.filter((p) => n > 0 && p.holes.length === n).length;
  const counts = emptyBuckets();
  const highlights: Highlight[] = [];
  for (const p of scoring) {
    for (const h of p.holes) {
      const bucket = bucketOf(h.strokes - h.par);
      counts[bucket] += 1;
      if (bucket === 'eagle' || bucket === 'birdie') {
        highlights.push({ playerId: p.playerId, hole: h.hole, strokes: h.strokes, par: h.par, bucket });
      }
    }
  }
  // Eagles first, then birdies; within each, by hole, then by player so the order never wobbles.
  highlights.sort((a, b) => (a.bucket === b.bucket ? 0 : a.bucket === 'eagle' ? -1 : 1) || a.hole - b.hole || a.playerId.localeCompare(b.playerId));
  const half = Math.ceil(n / 2);
  const average = (part: HoleRecap[]): number | null => {
    const withData = part.filter((h) => h.avgToPar !== null);
    return withData.length ? round2(sum(withData.map((h) => h.avgToPar as number))) : null;
  };
  return {
    version: RECAP_VERSION,
    players: scoring.length,
    finished,
    holesInPlay: n,
    winner: { gross: winnerOf(scoring, 'gross'), net: winnerOf(scoring, 'net') },
    holes,
    ...extremeHoles(holes),
    front: average(holes.slice(0, half)),
    back: average(holes.slice(half)),
    counts,
    pickups: sum(scoring.map((p) => p.pickups)),
    highlights: highlights.slice(0, MAX_HIGHLIGHTS),
    moreHighlights: Math.max(0, highlights.length - MAX_HIGHLIGHTS),
  };
}

// ---- the hole documents (one per hole: every player's score on it) --------------------------------------------

export interface HoleScoreRow {
  playerId: string;
  groupId: string | null;
  strokes: number;
  net: number | null;
  toPar: number;
  kind: 'played' | 'pickup';
  received: number;
}

export interface HoleDetail {
  version: number;
  hole: number;
  par: number;
  strokeIndex: number | null;
  yards: number | null;
  // Best score first, then by player so the order is stable.
  scores: HoleScoreRow[];
}

export function buildHoleDetail(input: RecapInput, info: RecapHoleInfo): HoleDetail {
  const scores: HoleScoreRow[] = [];
  for (const p of input.players) {
    const h = p.holes.find((x) => x.hole === info.hole);
    if (!h) continue;
    scores.push({
      playerId: p.playerId,
      groupId: p.groupId,
      strokes: h.strokes,
      net: p.net !== null ? h.net : null,
      toPar: h.strokes - h.par,
      kind: h.kind,
      received: h.received,
    });
  }
  scores.sort((a, b) => a.strokes - b.strokes || a.playerId.localeCompare(b.playerId));
  return { version: RECAP_VERSION, hole: info.hole, par: info.par, strokeIndex: info.strokeIndex, yards: info.yards, scores };
}

// ---- the personal and group recap ---------------------------------------------------------------------------

export interface PersonalHole {
  hole: number;
  par: number;
  strokes: number;
  net: number | null;
  received: number;
  kind: 'played' | 'pickup';
  toPar: number;
  // Strokes better (negative) or worse than the field's average on this hole; null when nobody else scored it.
  vsField: number | null;
}

export interface HalfSummary {
  holes: number;
  strokes: number;
  toPar: number;
}

export interface BestWorst {
  hole: number;
  toPar: number;
  vsField: number | null;
}

export interface GroupMember {
  playerId: string;
  grossTotal: number | null;
  grossToPar: number | null;
  grossRank: number | null;
  grossTied: boolean;
  netTotal: number | null;
  netToPar: number | null;
  netRank: number | null;
  netTied: boolean;
  thru: number;
}

export interface PersonalRecap {
  version: number;
  playerId: string;
  groupId: string | null;
  teamId: string | null;
  thru: number;
  incomplete: boolean;
  pickups: number;
  playingHandicap: number | null;
  gross: ViewResult | null;
  net: ViewResult | null;
  holes: PersonalHole[];
  counts: Record<Bucket, number>;
  front: HalfSummary | null;
  back: HalfSummary | null;
  bestHole: BestWorst | null;
  worstHole: BestWorst | null;
  // The people they played with (themselves included), best gross score first.
  group: GroupMember[];
}

function groupMember(p: RecapPlayerInput): GroupMember {
  return {
    playerId: p.playerId,
    grossTotal: p.gross?.total ?? null,
    grossToPar: p.gross?.toPar ?? null,
    grossRank: p.gross?.rank ?? null,
    grossTied: p.gross?.tied ?? false,
    netTotal: p.net?.total ?? null,
    netToPar: p.net?.toPar ?? null,
    netRank: p.net?.rank ?? null,
    netTied: p.net?.tied ?? false,
    thru: p.holes.length,
  };
}

function half(player: RecapPlayerInput, holes: number[]): HalfSummary | null {
  const mine = player.holes.filter((h) => holes.includes(h.hole));
  if (mine.length === 0) return null;
  return { holes: mine.length, strokes: sum(mine.map((h) => h.strokes)), toPar: sum(mine.map((h) => h.strokes - h.par)) };
}

export function buildPersonalRecap(input: RecapInput, player: RecapPlayerInput): PersonalRecap {
  // Strokes and players per hole, from the raw scores (not the rounded averages in the hole table).
  const totals = new Map<number, { strokes: number; players: number }>();
  for (const p of input.players) {
    for (const h of p.holes) {
      const t = totals.get(h.hole) ?? { strokes: 0, players: 0 };
      t.strokes += h.strokes;
      t.players += 1;
      totals.set(h.hole, t);
    }
  }
  // Against the average of everyone else, so a player's own score does not pull the average toward itself.
  const vsField = (h: ScoredHole): number | null => {
    const t = totals.get(h.hole);
    if (!t || t.players < 2) return null;
    return round2(h.strokes - (t.strokes - h.strokes) / (t.players - 1));
  };
  const holes: PersonalHole[] = player.holes.map((h) => ({
    hole: h.hole,
    par: h.par,
    strokes: h.strokes,
    net: player.net !== null ? h.net : null,
    received: h.received,
    kind: h.kind,
    toPar: h.strokes - h.par,
    vsField: vsField(h),
  }));
  const counts = emptyBuckets();
  for (const h of holes) counts[bucketOf(h.toPar)] += 1;

  const order = input.holesInPlay.map((h) => h.hole);
  const cut = Math.ceil(order.length / 2);
  // Best and worst by score to par; level scores are told apart by how they compare with the field, then the earlier hole.
  const pickHole = (direction: 'best' | 'worst'): BestWorst | null => {
    if (holes.length === 0) return null;
    const sign = direction === 'best' ? 1 : -1;
    const sorted = [...holes].sort(
      (a, b) => sign * (a.toPar - b.toPar) || sign * ((a.vsField ?? 0) - (b.vsField ?? 0)) || a.hole - b.hole,
    );
    const top = sorted[0];
    return { hole: top.hole, toPar: top.toPar, vsField: top.vsField };
  };
  const members = input.players
    .filter((p) => p.groupId !== null && p.groupId === player.groupId && p.holes.length > 0)
    .map(groupMember);
  if (player.groupId === null || !members.some((m) => m.playerId === player.playerId)) members.push(groupMember(player));
  members.sort((a, b) => (a.grossRank ?? 1e9) - (b.grossRank ?? 1e9) || a.playerId.localeCompare(b.playerId));

  return {
    version: RECAP_VERSION,
    playerId: player.playerId,
    groupId: player.groupId,
    teamId: player.teamId,
    thru: player.holes.length,
    incomplete: player.incomplete,
    pickups: player.pickups,
    playingHandicap: player.playingHandicap,
    gross: player.gross,
    net: player.net,
    holes,
    counts,
    front: half(player, order.slice(0, cut)),
    back: half(player, order.slice(cut)),
    bestHole: pickHole('best'),
    worstHole: pickHole('worst'),
    group: members,
  };
}
