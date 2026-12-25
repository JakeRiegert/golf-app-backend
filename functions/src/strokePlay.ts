import { ScoredHole } from './golfRules';

// Layer 2 for stroke play (docs/rounds-data-model.md, section 4b): from each player's scored holes to a gross and
// a net leaderboard. Pure functions, unit-tested with plain data. Ranking works the way a live tour leaderboard
// does: by score to par over the holes played so far, so a player through 9 who is 3 under sits ahead of one who
// finished at 1 under, and `thru` says how far each has got. Players who have not scored yet are listed, unranked.
//
// Ties: equal scores to par share a rank (shown as "T3"). Once both players have finished the round, the one with
// fewer pickups ranks higher (a real score beats a pickup at equal strokes, Jake 2026-11-13); then, if the round
// asks for it, a countback (the last half of the holes, then the last third, sixth, and the final hole) decides.
// Anything still level stays tied.

export interface PlayerLine {
  playerId: string;
  // The player's scored holes in play order (see buildHoleTable).
  holes: ScoredHole[];
  // False when the player has no handicap, so there is no net score to rank.
  hasNet: boolean;
}

export interface ViewResult {
  total: number;
  toPar: number;
  // 1-based; null when the player is not ranked in this view (nothing scored yet, or no net without a handicap).
  rank: number | null;
  tied: boolean;
}

export interface StrokePlayRow {
  playerId: string;
  thru: number;
  pickups: number;
  gross: ViewResult | null;
  net: ViewResult | null;
}

export interface StrokePlayOptions {
  // How many holes make a finished round (the holes in play, skipped holes removed).
  holesInPlay: number;
  countback: boolean;
  // The holes in play, hardest first (by the course's stroke index). When given, a tie is broken by the better score on the
  // hardest hole, then the next hardest, and so on (after pickups, before any countback).
  hardestOrder?: number[] | null;
  // Players listed with their scores but given no position (an organizer marked their card incomplete).
  unranked?: ReadonlySet<string>;
}

type View = 'gross' | 'net';

const holeValue = (h: ScoredHole, view: View): number => (view === 'gross' ? h.strokes : h.net);
const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);

// Last-k-hole sizes for the countback: half, third and sixth of the round, then the final hole.
export function countbackSizes(holesInPlay: number): number[] {
  return [...new Set([Math.ceil(holesInPlay / 2), Math.ceil(holesInPlay / 3), Math.ceil(holesInPlay / 6), 1])];
}

export function strokePlayStandings(players: PlayerLine[], options: StrokePlayOptions): StrokePlayRow[] {
  const sizes = countbackSizes(options.holesInPlay);
  const finished = (p: PlayerLine) => p.holes.length === options.holesInPlay && options.holesInPlay > 0;

  const toPar = (p: PlayerLine, view: View) => sum(p.holes.map((h) => holeValue(h, view) - h.par));
  const pickups = (p: PlayerLine) => p.holes.filter((h) => h.kind === 'pickup').length;

  function compare(a: PlayerLine, b: PlayerLine, view: View): number {
    const diff = toPar(a, view) - toPar(b, view);
    if (diff !== 0) return diff;
    if (!finished(a) || !finished(b)) return 0;
    const pickupDiff = pickups(a) - pickups(b);
    if (pickupDiff !== 0) return pickupDiff;
    if (options.hardestOrder) {
      for (const hole of options.hardestOrder) {
        const at = (p: PlayerLine) => p.holes.find((h) => h.hole === hole);
        const x = at(a);
        const y = at(b);
        if (!x || !y) continue;
        const d = holeValue(x, view) - x.par - (holeValue(y, view) - y.par);
        if (d !== 0) return d;
      }
    }
    if (options.countback) {
      for (const k of sizes) {
        const last = (p: PlayerLine) => sum(p.holes.slice(-k).map((h) => holeValue(h, view)));
        const d = last(a) - last(b);
        if (d !== 0) return d;
      }
    }
    return 0;
  }

  function rankView(view: View): Map<string, { rank: number; tied: boolean }> {
    const eligible = players.filter((p) => p.holes.length > 0 && (view === 'gross' || p.hasNet) && !options.unranked?.has(p.playerId));
    const ordered = [...eligible].sort((a, b) => compare(a, b, view) || a.playerId.localeCompare(b.playerId));
    const ranks = new Map<string, { rank: number; tied: boolean }>();
    let groupStart = 0;
    for (let i = 0; i < ordered.length; i++) {
      if (i > 0 && compare(ordered[i - 1], ordered[i], view) !== 0) groupStart = i;
      ranks.set(ordered[i].playerId, { rank: groupStart + 1, tied: false });
    }
    // A rank shared by more than one player is a tie.
    const sizeOfRank = new Map<number, number>();
    for (const { rank } of ranks.values()) sizeOfRank.set(rank, (sizeOfRank.get(rank) ?? 0) + 1);
    for (const entry of ranks.values()) entry.tied = (sizeOfRank.get(entry.rank) ?? 0) > 1;
    return ranks;
  }

  const grossRanks = rankView('gross');
  const netRanks = rankView('net');

  return players.map((p): StrokePlayRow => {
    const g = grossRanks.get(p.playerId);
    const n = netRanks.get(p.playerId);
    const scored = p.holes.length > 0;
    return {
      playerId: p.playerId,
      thru: p.holes.length,
      pickups: pickups(p),
      gross: scored ? { total: sum(p.holes.map((h) => h.strokes)), toPar: toPar(p, 'gross'), rank: g?.rank ?? null, tied: g?.tied ?? false } : null,
      net: scored && p.hasNet ? { total: sum(p.holes.map((h) => h.net)), toPar: toPar(p, 'net'), rank: n?.rank ?? null, tied: n?.tied ?? false } : null,
    };
  });
}
