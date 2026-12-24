import { allocateStrokes } from './golfRules';

// Match play (docs/match-play-design.md). Pure functions, no database: the engine takes the players' scores and
// returns who won each hole, the state of each part of the match (front nine, back nine, whole round) and the points.
//
// A match is two sides (one player each for singles, two or more for best ball) inside one playing group. Each side's
// score on a hole is the best score of its players (net or gross). The lower score wins the hole; equal scores halve
// it; at equal strokes a real score beats a pickup (docs/rounds-data-model.md, section 4b). A CONCEDED hole goes to the
// other side whatever the scores are, and the concession wins over everything else for that hole. The conceding
// player's own score is still on their card for stroke play and skins; the match simply ignores it.
//
// A part ends the moment one side is ahead by more holes than are left in it ("3&2"); holes after that no longer count
// toward that part. Holes are taken in the order the group plays them, and the first hole that is not decided yet
// stops the count, so a missing score is never skipped over.

export type MatchScoring = 'net' | 'gross';
export type PointsMode = 'one' | 'three';
export type SegmentKey = 'front' | 'back' | 'total';
export type Decision = 'leader' | 'halve' | 'drop';
export type SideIndex = 0 | 1;

export const MATCH_VERSION = 1;

export interface MatchSettings {
  enabled: boolean;
  scoring: MatchScoring;
  // 'one': a single point for the whole match. 'three': front nine, back nine and the whole round, each its own match.
  pointsMode: PointsMode;
  // What a won part is worth (a halved part is worth half of it to each side). 'total' is used by 'one' mode and by
  // nine-hole rounds, which have no separate front and back.
  values: { front: number; back: number; total: number };
  // Share of the difference between handicaps a player receives (1 = all of it, "off the low").
  allowance: number;
  // An optional stake, in cents, from each player for every point of every settled part (matchMoneyRules.ts); 0 means no money.
  stakeCents: number;
}

export const MAX_STAKE_CENTS = 10000000;

export const MATCH_OFF: MatchSettings = {
  enabled: false,
  scoring: 'net',
  pointsMode: 'one',
  values: { front: 1, back: 1, total: 1 },
  allowance: 1,
  stakeCents: 0,
};

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

// The settings stored on a round, tolerating a round written before match play existed.
export function matchSettingsOf(round: { match?: unknown } | undefined | null): MatchSettings {
  const raw = (round?.match ?? {}) as Partial<MatchSettings> & { values?: Partial<MatchSettings['values']> };
  if (raw.enabled !== true) return MATCH_OFF;
  const value = (v: unknown): number => (isNum(v) && v >= 0 ? v : 1);
  return {
    enabled: true,
    scoring: raw.scoring === 'gross' ? 'gross' : 'net',
    pointsMode: raw.pointsMode === 'three' ? 'three' : 'one',
    values: { front: value(raw.values?.front), back: value(raw.values?.back), total: value(raw.values?.total) },
    allowance: isNum(raw.allowance) && raw.allowance > 0 && raw.allowance <= 1 ? raw.allowance : 1,
    stakeCents: isNum(raw.stakeCents) && Number.isInteger(raw.stakeCents) && raw.stakeCents > 0 && raw.stakeCents <= MAX_STAKE_CENTS ? raw.stakeCents : 0,
  };
}

// ---- the parts of a match ----------------------------------------------------------------------------------

export interface SegmentPlan {
  key: SegmentKey;
  // The holes of this part, in the order the group plays them.
  holes: number[];
  value: number;
}

// The holes in the order a group plays them: from its starting hole to the end, then wrapping round to the first.
export function playOrder(holesInPlay: number[], teeHole: number): number[] {
  const sorted = [...holesInPlay].sort((a, b) => a - b);
  const start = sorted.findIndex((h) => h >= teeHole);
  if (start <= 0) return sorted;
  return [...sorted.slice(start), ...sorted.slice(0, start)];
}

// Front and back are the holes numbered 1 to 9 and 10 to 18, wherever the group starts. A nine-hole round has one part.
export function segmentPlan(order: number[], holesPlanned: number, settings: MatchSettings): SegmentPlan[] {
  const whole: SegmentPlan = { key: 'total', holes: order, value: settings.values.total };
  if (settings.pointsMode === 'one' || holesPlanned <= 9) return [whole];
  const front = order.filter((h) => h <= 9);
  const back = order.filter((h) => h > 9);
  const plan: SegmentPlan[] = [];
  if (front.length > 0) plan.push({ key: 'front', holes: front, value: settings.values.front });
  if (back.length > 0) plan.push({ key: 'back', holes: back, value: settings.values.back });
  plan.push(whole);
  return plan;
}

// ---- input and output -------------------------------------------------------------------------------------

export interface MatchPlayer {
  id: string;
  // Playing handicap (already rounded); null when the player has no handicap, which counts as 0 and is reported.
  playing: number | null;
  scores: Map<number, { strokes: number; kind: 'played' | 'pickup' }>;
  // False for a player who has withdrawn or been marked incomplete: the match does not wait for their scores.
  active: boolean;
}

export interface MatchInput {
  sides: [string[], string[]];
  players: Map<string, MatchPlayer>;
  // The round's holes, in numeric order, skipped holes removed.
  holesInPlay: number[];
  // The hole ranking (stroke index) of each hole for the table these players play.
  strokeIndex: Map<number, number>;
  holesPlanned: number;
  teeHole: number;
  settings: MatchSettings;
  // Conceded holes: hole -> the side that conceded it (and so lost it).
  concessions: Map<number, SideIndex>;
  // The round has ended: nothing more will be played.
  ended: boolean;
  // What the organizer decided for each unfinished part.
  decisions: Partial<Record<SegmentKey, Decision>>;
}

export interface HoleResult {
  hole: number;
  complete: boolean;
  // The side that won the hole; null when it was halved; absent until the hole is complete.
  winner?: SideIndex | null;
  via?: 'score' | 'concession';
  // Each side's best score on the hole (net, or gross in a gross match) and whose ball it was.
  nets: [number | null, number | null];
  counted: [string | null, string | null];
  conceded: SideIndex | null;
}

export interface SegmentResult {
  key: SegmentKey;
  value: number;
  holes: number[];
  // Holes counted so far (stops at a clinch or at the first undecided hole).
  thru: number;
  remaining: number;
  // The side ahead, and by how many holes (0 and null when all square).
  leader: SideIndex | null;
  lead: number;
  dormie: boolean;
  state: 'notStarted' | 'inProgress' | 'won' | 'halved' | 'unfinished';
  // How a finished part ended: "3&2" or "1 UP".
  margin: string | null;
  decision: Decision | null;
  // Points once the part is settled; null while it is still being played or waiting for the organizer.
  points: [number, number] | null;
  needsDecision: boolean;
  text: string;
}

export interface MatchResult {
  holes: HoleResult[];
  segments: SegmentResult[];
  // Settled points only.
  points: [number, number];
  // Parts waiting for an organizer's decision.
  pending: SegmentKey[];
  // Strokes each player receives (their handicap minus the lowest in the match, times the allowance).
  strokes: Record<string, number>;
  // Players who have no handicap in a net match (counted as 0).
  handicapMissing: string[];
}

// ---- the engine --------------------------------------------------------------------------------------------

export function evaluateMatch(input: MatchInput): MatchResult {
  const { settings } = input;
  const ids = [...input.sides[0], ...input.sides[1]];
  const net = settings.scoring === 'net';

  // Strokes: everyone plays off the lowest handicap in the match.
  const playing = (id: string): number => input.players.get(id)?.playing ?? 0;
  const handicapMissing = net ? ids.filter((id) => input.players.get(id)?.playing == null) : [];
  const lowest = ids.length > 0 ? Math.min(...ids.map(playing)) : 0;
  const strokes: Record<string, number> = {};
  const receivedOn = new Map<string, Map<number, number>>();
  const indexes = input.holesInPlay.map((h) => input.strokeIndex.get(h) ?? h);
  for (const id of ids) {
    const amount = net ? Math.round((playing(id) - lowest) * settings.allowance) : 0;
    strokes[id] = amount;
    const per = allocateStrokes(amount, indexes);
    receivedOn.set(id, new Map(input.holesInPlay.map((h, i) => [h, per[i]])));
  }

  // Who the match waits for on each hole.
  const required = (side: 0 | 1) => input.sides[side].filter((id) => input.players.get(id)?.active !== false);

  const holeResult = (hole: number): HoleResult => {
    const conceded = input.concessions.get(hole) ?? null;
    const bests: [{ net: number; pickup: boolean; id: string } | null, { net: number; pickup: boolean; id: string } | null] = [null, null];
    const scored: [number, number] = [0, 0];
    for (const side of [0, 1] as const) {
      for (const id of input.sides[side]) {
        const score = input.players.get(id)?.scores.get(hole);
        if (!score) continue;
        scored[side] += 1;
        const value = score.strokes - (receivedOn.get(id)?.get(hole) ?? 0);
        const candidate = { net: value, pickup: score.kind === 'pickup', id };
        const best = bests[side];
        // Lower wins; at equal strokes a real score is a better result than a pickup; then the id keeps it stable.
        if (!best || candidate.net < best.net || (candidate.net === best.net && ((best.pickup && !candidate.pickup) || (best.pickup === candidate.pickup && candidate.id < best.id)))) {
          bests[side] = candidate;
        }
      }
    }
    const nets: [number | null, number | null] = [bests[0]?.net ?? null, bests[1]?.net ?? null];
    const counted: [string | null, string | null] = [bests[0]?.id ?? null, bests[1]?.id ?? null];
    const base = { hole, nets, counted, conceded };

    // A concession wins over everything else for the hole, even before anyone has played it.
    if (conceded !== null) return { ...base, complete: true, winner: (1 - conceded) as SideIndex, via: 'concession' };

    // Complete when every active player has a score; once the round has ended, when each side has one.
    const waitedFor = ([0, 1] as const).every((side) => {
      const need = required(side);
      return need.length === 0 ? scored[side] > 0 : need.every((id) => input.players.get(id)?.scores.has(hole));
    });
    const bothSides = scored[0] > 0 && scored[1] > 0;
    if (!(waitedFor && bothSides) && !(input.ended && bothSides)) return { ...base, complete: false };

    const a = bests[0]!;
    const b = bests[1]!;
    let winner: SideIndex | null = null;
    if (a.net !== b.net) winner = a.net < b.net ? 0 : 1;
    else if (a.pickup !== b.pickup) winner = a.pickup ? 1 : 0;
    return { ...base, complete: true, winner, via: 'score' };
  };

  const order = playOrder(input.holesInPlay, input.teeHole);
  const results = new Map(order.map((h) => [h, holeResult(h)]));
  const plan = segmentPlan(order, input.holesPlanned, settings);

  const segments: SegmentResult[] = plan.map((part) => {
    let lead = 0; // positive: side 0 ahead
    let thru = 0;
    let clinched = false;
    for (let i = 0; i < part.holes.length; i++) {
      const result = results.get(part.holes[i])!;
      if (!result.complete) break;
      if (result.winner === 0) lead += 1;
      else if (result.winner === 1) lead -= 1;
      thru = i + 1;
      if (Math.abs(lead) > part.holes.length - thru) {
        clinched = true;
        break;
      }
    }
    const length = part.holes.length;
    const remaining = length - thru;
    const leader: SideIndex | null = lead > 0 ? 0 : lead < 0 ? 1 : null;
    const size = Math.abs(lead);
    const over = clinched || thru === length;
    const decision = input.decisions[part.key] ?? null;

    let state: SegmentResult['state'];
    if (over) state = leader === null ? 'halved' : 'won';
    else if (input.ended) state = 'unfinished';
    else state = thru === 0 ? 'notStarted' : 'inProgress';

    const margin = over && leader !== null ? (clinched && remaining > 0 ? `${size}&${remaining}` : `${size} UP`) : null;
    const dormie = state === 'inProgress' && leader !== null && size === remaining;

    let points: [number, number] | null = null;
    let needsDecision = false;
    const half = part.value / 2;
    if (state === 'won') points = leader === 0 ? [part.value, 0] : [0, part.value];
    else if (state === 'halved') points = [half, half];
    else if (state === 'unfinished') {
      if (decision === 'drop') points = [0, 0];
      else if (decision === 'halve') points = [half, half];
      else if (decision === 'leader') points = leader === null ? [half, half] : leader === 0 ? [part.value, 0] : [0, part.value];
      else needsDecision = true;
    }

    let text: string;
    if (state === 'notStarted') text = 'Not started';
    else if (state === 'inProgress') text = `${leader === null ? 'All square' : `${size} UP`} thru ${thru}${dormie ? ' (dormie)' : ''}`;
    else if (state === 'won') text = `Won ${margin}`;
    else if (state === 'halved') text = 'Halved';
    else text = `Unfinished after ${thru}: ${leader === null ? 'all square' : `${size} UP`}`;

    return { key: part.key, value: part.value, holes: part.holes, thru, remaining, leader, lead: size, dormie, state, margin, decision, points, needsDecision, text };
  });

  const total: [number, number] = [0, 0];
  for (const segment of segments) {
    if (!segment.points) continue;
    total[0] += segment.points[0];
    total[1] += segment.points[1];
  }
  return {
    holes: order.map((h) => results.get(h)!),
    segments,
    points: total,
    pending: segments.filter((s) => s.needsDecision).map((s) => s.key),
    strokes,
    handicapMissing,
  };
}
