import { Course, CourseTee, parForTable, RatingPair, RatingTable } from './roundRules';

// Layer 1 of the scoring engine (docs/rounds-data-model.md, section 4b): the golf rules every format shares.
// Pure functions, no database, so each rule is unit-tested against worked examples.
//
//   handicap index  ->  course handicap  ->  playing handicap  ->  strokes received on each hole  ->  net score
//
// Course handicap follows the World Handicap System: index x (slope / 113) + (course rating - par). The playing
// handicap applies the handicap allowance (95% for individual stroke play) and rounds once, at the end.

// Share of the course handicap an individual stroke-play player receives (World Handicap System: 95%). One named
// constant for now; a per-tournament setting can replace it later.
export const NET_ALLOWANCE = 0.95;

// Rounds half up (the World Handicap System rounds .5 toward the higher number, so 5.5 is 6 and -5.5 is -5).
export const roundHalfUp = (value: number): number => Math.floor(value + 0.5);

// The unrounded course handicap for a round of 9 or 18 holes.
//   18 holes: index x slope/113 + (rating - par)
//    9 holes: (index / 2) x slope/113 + (rating / 2 - par of those nine). Ratings are published for 18 holes, so a
//             nine is approximated as half the rating (the same slope applies); good enough until a course gives
//             real nine-hole ratings.
// With no rating and slope for the player's tee and table (some courses give only one table, or none), the index
// itself is used (halved for nine holes): an approximation the standings flag as `ratingMissing`.
export function courseHandicapRaw(index: number, pair: RatingPair | null, parOfHolesPlayed: number, holesPlanned: number): number {
  const nine = holesPlanned === 9;
  const scaledIndex = nine ? index / 2 : index;
  if (!pair) return scaledIndex;
  const rating = nine ? pair.rating / 2 : pair.rating;
  return scaledIndex * (pair.slope / 113) + (rating - parOfHolesPlayed);
}

export function playingHandicap(
  index: number,
  pair: RatingPair | null,
  parOfHolesPlayed: number,
  holesPlanned: number,
  allowance: number = NET_ALLOWANCE,
): number {
  return roundHalfUp(courseHandicapRaw(index, pair, parOfHolesPlayed, holesPlanned) * allowance);
}

// How many strokes a player with this playing handicap receives on each of the holes in play, given each hole's
// stroke index (its difficulty ranking, 1 = hardest) in play order. The ranking is taken among the holes in play,
// so a nine-hole round or a shortened round still hands out every stroke. A plus handicap (negative) gives strokes
// back, on the easiest holes first. Returns one number per hole, in the order given (negative for a plus handicap).
export function allocateStrokes(playingHcp: number, strokeIndexes: number[]): number[] {
  const n = strokeIndexes.length;
  if (n === 0) return [];
  const sorted = [...strokeIndexes].sort((a, b) => a - b);
  // Position 1..n of each hole by difficulty (ties, which a valid card does not have, keep the earlier hole harder).
  const used = new Array<boolean>(n).fill(false);
  const rank = strokeIndexes.map((si) => {
    let position = sorted.indexOf(si);
    while (used[position]) position++;
    used[position] = true;
    return position + 1;
  });
  const amount = Math.abs(playingHcp);
  const base = Math.floor(amount / n);
  const remainder = amount % n;
  return rank.map((r) => {
    if (playingHcp >= 0) return base + (r <= remainder ? 1 : 0);
    return -(base + (r > n - remainder ? 1 : 0));
  });
}

// The hole ranking row a player of this table plays by (the women's row where the course gives one).
export function strokeIndexForTable(course: Course, hole: number, table: RatingTable | null): number | null {
  const entry = course.holes[hole - 1];
  if (!entry) return null;
  return table === 'women' && entry.strokeIndexWomen !== null ? entry.strokeIndexWomen : entry.strokeIndex;
}

// The tee a player plays: their own pick, else the round's default, else the course's first tee. `assumed` is true
// when the player has not picked both a tee and a table (so the organizer can see the numbers rest on a guess).
export function resolveTee(
  course: Course,
  pick: { teeId: string | null; table: RatingTable | null } | null,
  defaultTeeId: string | null,
): { tee: CourseTee | null; table: RatingTable | null; pair: RatingPair | null; assumed: boolean } {
  const wanted = pick?.teeId ?? defaultTeeId;
  const tee = course.tees.find((t) => t.id === wanted) ?? course.tees[0] ?? null;
  const table: RatingTable | null = pick?.table ?? (tee ? (tee.men ? 'men' : tee.women ? 'women' : 'men') : null);
  const pair = tee && table ? (table === 'women' ? tee.women : tee.men) : null;
  return { tee, table, pair, assumed: !(pick?.teeId && pick?.table) };
}

export interface ScoredHole {
  hole: number;
  par: number;
  strokes: number;
  kind: 'played' | 'pickup';
  received: number;
  net: number;
}

// One player's scored holes in play order, with par for their table, strokes received and the net score of each.
// `holesInPlay` is the round's holes in the order they are played (skipped holes already removed); `scores` maps a
// hole to the player's current score there. Holes with no score yet are left out.
export function buildHoleTable(
  course: Course,
  table: RatingTable | null,
  playingHcp: number | null,
  holesInPlay: number[],
  scores: Map<number, { strokes: number; kind: 'played' | 'pickup' }>,
): ScoredHole[] {
  const indexes = holesInPlay.map((h) => strokeIndexForTable(course, h, table) ?? h);
  const received = allocateStrokes(playingHcp ?? 0, indexes);
  const out: ScoredHole[] = [];
  holesInPlay.forEach((hole, i) => {
    const score = scores.get(hole);
    if (!score) return;
    const par = parForTable(course, hole, table) ?? 0;
    out.push({ hole, par, strokes: score.strokes, kind: score.kind, received: received[i], net: score.strokes - received[i] });
  });
  return out;
}
