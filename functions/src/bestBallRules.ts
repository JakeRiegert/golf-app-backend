import { ScoredHole } from './golfRules';
import { countbackSizes } from './strokePlay';

// Best ball as stroke play between sides (docs/team-formats-design.md). Pure functions, like strokePlay.ts.
//
// A side is 2 to 4 players in one group. Everyone plays their own ball; on each hole the side's score is its best
// `count` ball(s) (1 = the classic best ball, 2 = the two best of a three or four player side). Both views are kept:
//   gross  the balls as played
//   net    each player's strokes use the round's allowance (85% of the course handicap by default), so the net ball of
//          a player is strokes minus the strokes THEY receive on that hole
// A side is ranked by its score to par (each counted ball's strokes minus that ball's par, added up) over the holes it
// has finished, like a live tour leaderboard. A hole counts for a side once every player who is still playing has a
// score on it; a player who has withdrawn, or whose card an organizer marked incomplete, is not waited for.
//
// Ties share a rank. Once both sides have finished, the round's tie-break decides: the better score on the hardest hole
// (then the next hardest, and so on), or a countback on the last holes. There is no pickup rule here (Jake, 2026-12-25).

export interface BestBallConfig {
  // How many balls count on each hole.
  count: number;
  // The share of each player's course handicap used for the net view (the USGA recommends 85% for four-ball stroke play).
  allowancePercent: number;
}

export const DEFAULT_BEST_BALL: BestBallConfig = { count: 1, allowancePercent: 85 };

const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

// A round format's `config` cleaned to a full BestBallConfig (missing parts take the defaults), or an error message.
export function cleanBestBallConfig(raw: unknown): BestBallConfig | string {
  if (raw === undefined || raw === null) return DEFAULT_BEST_BALL;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'config must be an object';
  const c = raw as Record<string, unknown>;
  for (const key of Object.keys(c)) {
    if (key !== 'count' && key !== 'allowancePercent') return `config.${key} is not a best ball setting`;
  }
  const count = c.count === undefined ? DEFAULT_BEST_BALL.count : c.count;
  if (!isInt(count, 1, 3)) return 'config.count must be a whole number from 1 to 3 (how many balls count on a hole)';
  const allowancePercent = c.allowancePercent === undefined ? DEFAULT_BEST_BALL.allowancePercent : c.allowancePercent;
  if (!isInt(allowancePercent, 0, 100)) return 'config.allowancePercent must be a whole number from 0 to 100';
  return { count, allowancePercent };
}

export interface SideMember {
  playerId: string;
  // Still playing: not withdrawn and not marked incomplete.
  active: boolean;
  // The player's scored holes, with net worked out at this format's allowance (not the stroke play one).
  holes: ScoredHole[];
  // False when the player has no handicap, so no net ball exists for them.
  hasNet: boolean;
}

export interface SideLine {
  sideId: string;
  groupId: string;
  members: SideMember[];
}

export interface SideView {
  total: number;
  toPar: number;
  // 1-based; null when the side is not ranked in this view.
  rank: number | null;
  tied: boolean;
}

export interface BestBallRow {
  sideId: string;
  groupId: string;
  playerIds: string[];
  // Holes that count so far.
  thru: number;
  pickups: number;
  gross: SideView | null;
  net: SideView | null;
}

export interface BestBallOptions {
  // The round's holes in play order (skipped holes removed).
  holesInPlay: number[];
  count: number;
  countback: boolean;
  // The holes in play, hardest first; when given, a tie goes to the side with the better score on the hardest hole, then the next.
  hardestOrder?: number[] | null;
}

type View = 'gross' | 'net';

interface CountedHole {
  hole: number;
  value: number;
  toPar: number;
  pickups: number;
}

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);

// The side's counted holes for one view, in play order. A hole is left out until every active member has a score on it.
export function sideHoles(side: SideLine, view: View, options: BestBallOptions): CountedHole[] {
  const out: CountedHole[] = [];
  const byMember = side.members.map((m) => ({ member: m, byHole: new Map(m.holes.map((h) => [h.hole, h])) }));
  for (const hole of options.holesInPlay) {
    const balls: { value: number; toPar: number; pickup: boolean }[] = [];
    let waiting = false;
    for (const { member, byHole } of byMember) {
      const h = byHole.get(hole);
      if (!h) {
        if (member.active) waiting = true;
        continue;
      }
      const value = view === 'gross' ? h.strokes : h.net;
      balls.push({ value, toPar: value - h.par, pickup: h.kind === 'pickup' });
    }
    if (waiting || balls.length === 0) continue;
    // Best first: lowest to par, a real score before a pickup at equal strokes.
    balls.sort((a, b) => a.toPar - b.toPar || Number(a.pickup) - Number(b.pickup));
    const counted = balls.slice(0, Math.min(options.count, balls.length));
    out.push({ hole, value: sum(counted.map((b) => b.value)), toPar: sum(counted.map((b) => b.toPar)), pickups: counted.filter((b) => b.pickup).length });
  }
  return out;
}

export function bestBallStandings(sides: SideLine[], options: BestBallOptions): BestBallRow[] {
  const sizes = countbackSizes(options.holesInPlay.length);
  const holesInRound = options.holesInPlay.length;
  const cache = new Map<string, CountedHole[]>();
  const holesOf = (side: SideLine, view: View) => {
    const key = `${side.sideId}:${view}`;
    let known = cache.get(key);
    if (!known) {
      known = sideHoles(side, view, options);
      cache.set(key, known);
    }
    return known;
  };
  const hasNet = (side: SideLine) => side.members.length > 0 && side.members.every((m) => !m.active || m.hasNet);
  const toPar = (side: SideLine, view: View) => sum(holesOf(side, view).map((h) => h.toPar));
  const finished = (side: SideLine, view: View) => holesInRound > 0 && holesOf(side, view).length === holesInRound;

  function compare(a: SideLine, b: SideLine, view: View): number {
    const diff = toPar(a, view) - toPar(b, view);
    if (diff !== 0) return diff;
    if (!finished(a, view) || !finished(b, view)) return 0;
    if (options.hardestOrder) {
      for (const hole of options.hardestOrder) {
        const x = holesOf(a, view).find((h) => h.hole === hole);
        const y = holesOf(b, view).find((h) => h.hole === hole);
        if (!x || !y) continue;
        if (x.toPar !== y.toPar) return x.toPar - y.toPar;
      }
    }
    if (options.countback) {
      for (const k of sizes) {
        const last = (s: SideLine) => sum(holesOf(s, view).slice(-k).map((h) => h.value));
        const d = last(a) - last(b);
        if (d !== 0) return d;
      }
    }
    return 0;
  }

  function rankView(view: View): Map<string, { rank: number; tied: boolean }> {
    const eligible = sides.filter((s) => holesOf(s, view).length > 0 && (view === 'gross' || hasNet(s)));
    const ordered = [...eligible].sort((a, b) => compare(a, b, view) || a.sideId.localeCompare(b.sideId));
    const ranks = new Map<string, { rank: number; tied: boolean }>();
    let groupStart = 0;
    for (let i = 0; i < ordered.length; i++) {
      if (i > 0 && compare(ordered[i - 1], ordered[i], view) !== 0) groupStart = i;
      ranks.set(ordered[i].sideId, { rank: groupStart + 1, tied: false });
    }
    const sizeOfRank = new Map<number, number>();
    for (const { rank } of ranks.values()) sizeOfRank.set(rank, (sizeOfRank.get(rank) ?? 0) + 1);
    for (const entry of ranks.values()) entry.tied = (sizeOfRank.get(entry.rank) ?? 0) > 1;
    return ranks;
  }

  const grossRanks = rankView('gross');
  const netRanks = rankView('net');

  return sides.map((side): BestBallRow => {
    const gross = holesOf(side, 'gross');
    const net = holesOf(side, 'net');
    const g = grossRanks.get(side.sideId);
    const n = netRanks.get(side.sideId);
    return {
      sideId: side.sideId,
      groupId: side.groupId,
      playerIds: side.members.map((m) => m.playerId),
      thru: gross.length,
      pickups: sum(gross.map((h) => h.pickups)),
      gross: gross.length > 0 ? { total: sum(gross.map((h) => h.value)), toPar: sum(gross.map((h) => h.toPar)), rank: g?.rank ?? null, tied: g?.tied ?? false } : null,
      net: net.length > 0 && hasNet(side) ? { total: sum(net.map((h) => h.value)), toPar: sum(net.map((h) => h.toPar)), rank: n?.rank ?? null, tied: n?.tied ?? false } : null,
    };
  });
}
