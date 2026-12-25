import { countbackSizes, PlayerLine } from './strokePlay';

// Stableford (docs/stableford-design.md). Pure functions, like strokePlay.ts.
//
// The default is Jake's club format (CMGA): gross scores, no stroke holes, double bogey or worse 0, bogey 2, par 3,
// birdie 5, eagle 8, double eagle 11, and the player's handicap is ADDED to their points. Everything is a setting, so
// the standard table (0/1/2/3/4/5, net) and the modified one (-3/-1/0/2/5/8) are presets, not special cases.
//
// A pickup scores the table's "double bogey or worse" points (the round's maximum score is what it is recorded as).
// A high-handicap rule can give a player at or above a handicap one point for a double bogey that was holed out.

export interface StablefordPoints {
  // Double bogey or worse (and, for a pickup, whatever the hole was recorded as).
  worse: number;
  bogey: number;
  par: number;
  birdie: number;
  eagle: number;
  // Double eagle or better.
  albatross: number;
}

export interface StablefordConfig {
  points: StablefordPoints;
  // 'gross': strokes as played, no handicap strokes on any hole. 'net': strokes minus the strokes received on the hole.
  scoring: 'gross' | 'net';
  // The player's handicap (rounded) is added to their points to give the total that is ranked.
  addHandicap: boolean;
  // At or above this handicap a double bogey that was holed out (not a pickup) is worth `doubleBogeyPoints`. Null: no rule.
  highHandicap: { min: number; doubleBogeyPoints: number } | null;
}

export const CLUB_POINTS: StablefordPoints = { worse: 0, bogey: 2, par: 3, birdie: 5, eagle: 8, albatross: 11 };
export const STANDARD_POINTS: StablefordPoints = { worse: 0, bogey: 1, par: 2, birdie: 3, eagle: 4, albatross: 5 };
export const MODIFIED_POINTS: StablefordPoints = { worse: -3, bogey: -1, par: 0, birdie: 2, eagle: 5, albatross: 8 };

export const CLUB_STABLEFORD: StablefordConfig = {
  points: CLUB_POINTS,
  scoring: 'gross',
  addHandicap: true,
  highHandicap: { min: 19, doubleBogeyPoints: 1 },
};

export const STABLEFORD_PRESETS: Record<'club' | 'standard' | 'modified', StablefordConfig> = {
  club: CLUB_STABLEFORD,
  standard: { points: STANDARD_POINTS, scoring: 'net', addHandicap: false, highHandicap: null },
  modified: { points: MODIFIED_POINTS, scoring: 'net', addHandicap: false, highHandicap: null },
};

const POINT_KEYS: (keyof StablefordPoints)[] = ['worse', 'bogey', 'par', 'birdie', 'eagle', 'albatross'];
const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

// A round format's `config` cleaned to a full StablefordConfig (missing parts take the club defaults, or those of a
// named `preset`), or an error message.
export function cleanStablefordConfig(raw: unknown): StablefordConfig | string {
  if (raw === undefined || raw === null) return CLUB_STABLEFORD;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'config must be an object';
  const c = raw as Record<string, unknown>;
  for (const key of Object.keys(c)) {
    if (!['preset', 'points', 'scoring', 'addHandicap', 'highHandicap'].includes(key)) return `config.${key} is not a Stableford setting`;
  }
  let base = CLUB_STABLEFORD;
  if (c.preset !== undefined) {
    if (c.preset !== 'club' && c.preset !== 'standard' && c.preset !== 'modified') return "config.preset must be 'club', 'standard' or 'modified'";
    base = STABLEFORD_PRESETS[c.preset];
  }
  const points = { ...base.points };
  if (c.points !== undefined) {
    if (typeof c.points !== 'object' || c.points === null || Array.isArray(c.points)) return 'config.points must be an object';
    for (const [key, value] of Object.entries(c.points as Record<string, unknown>)) {
      if (!POINT_KEYS.includes(key as keyof StablefordPoints)) return `config.points.${key} is not a score name (${POINT_KEYS.join(', ')})`;
      if (!isInt(value, -20, 50)) return `config.points.${key} must be a whole number from -20 to 50`;
      points[key as keyof StablefordPoints] = value;
    }
  }
  let scoring = base.scoring;
  if (c.scoring !== undefined) {
    if (c.scoring !== 'gross' && c.scoring !== 'net') return "config.scoring must be 'gross' or 'net'";
    scoring = c.scoring;
  }
  let addHandicap = base.addHandicap;
  if (c.addHandicap !== undefined) {
    if (typeof c.addHandicap !== 'boolean') return 'config.addHandicap must be true or false';
    addHandicap = c.addHandicap;
  }
  let highHandicap = base.highHandicap;
  if (c.highHandicap !== undefined) {
    if (c.highHandicap === null) highHandicap = null;
    else {
      const h = c.highHandicap as Record<string, unknown>;
      if (typeof h !== 'object' || Array.isArray(h) || !isInt(h.min, 0, 54) || !isInt(h.doubleBogeyPoints, -20, 50)) {
        return 'config.highHandicap must be null or { min: 0-54, doubleBogeyPoints: whole number }';
      }
      highHandicap = { min: h.min, doubleBogeyPoints: h.doubleBogeyPoints };
    }
  }
  return { points, scoring, addHandicap, highHandicap };
}

// Points for a hole scored `diff` over par (negative: under par).
export function holePoints(diff: number, points: StablefordPoints): number {
  if (diff >= 2) return points.worse;
  if (diff === 1) return points.bogey;
  if (diff === 0) return points.par;
  if (diff === -1) return points.birdie;
  if (diff === -2) return points.eagle;
  return points.albatross;
}

// Points for one scored hole of a player. `highRule` is whether the high-handicap rule applies to the player.
export function stablefordHolePoints(config: StablefordConfig, highRule: boolean, h: PlayerLine['holes'][number]): number {
  if (h.kind === 'pickup') return config.points.worse;
  const diff = (config.scoring === 'net' ? h.net : h.strokes) - h.par;
  if (diff === 2 && highRule && config.highHandicap !== null) return config.highHandicap.doubleBogeyPoints;
  return holePoints(diff, config.points);
}

// What the player's handicap adds: the index rounded half up, 0 when there is none or the round does not add it.
export function addedHandicap(config: StablefordConfig, handicap: number | null): number {
  if (!config.addHandicap || handicap === null) return 0;
  return Math.floor(handicap + 0.5);
}

export interface StablefordPlayer extends PlayerLine {
  // The handicap index the round was started with, or null.
  handicap: number | null;
}

export interface StablefordRow {
  playerId: string;
  thru: number;
  pickups: number;
  // The points from the holes played.
  points: number;
  // What the handicap adds (0 when it is not added, or the player has none).
  handicap: number;
  // points + handicap; what the ranking is by. Null for a player who cannot be ranked (no score yet, or the format
  // needs a handicap they do not have).
  total: number | null;
  rank: number | null;
  tied: boolean;
  // A format that adds the handicap or scores net cannot rank a player who has none.
  needsHandicap: boolean;
  // The high-handicap rule applies to this player (the recap needs it to score the holes the same way).
  highRule: boolean;
}

export interface StablefordOptions {
  holesInPlay: number;
  config: StablefordConfig;
  countback: boolean;
  // The holes in play, hardest first: a tie goes to the player with more points on the hardest hole, then the next (see strokePlay.ts).
  hardestOrder?: number[] | null;
  unranked?: ReadonlySet<string>;
}

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);

export function stablefordStandings(players: StablefordPlayer[], options: StablefordOptions): StablefordRow[] {
  const { config } = options;
  const sizes = countbackSizes(options.holesInPlay);
  const finished = (p: PlayerLine) => p.holes.length === options.holesInPlay && options.holesInPlay > 0;
  const needsHandicap = (p: StablefordPlayer) => (config.addHandicap || config.scoring === 'net') && (p.handicap === null || (config.scoring === 'net' && !p.hasNet));
  const highRule = (p: StablefordPlayer) => config.highHandicap !== null && p.handicap !== null && Math.floor(p.handicap + 0.5) >= config.highHandicap.min;

  const pointsOn = (p: StablefordPlayer, h: PlayerLine['holes'][number]): number => stablefordHolePoints(config, highRule(p), h);
  const holePointsOf = (p: StablefordPlayer) => p.holes.map((h) => pointsOn(p, h));
  const added = (p: StablefordPlayer) => addedHandicap(config, p.handicap);
  const totalOf = (p: StablefordPlayer) => sum(holePointsOf(p)) + added(p);
  const pickups = (p: PlayerLine) => p.holes.filter((h) => h.kind === 'pickup').length;

  // Negative when a is ahead (more points).
  function compare(a: StablefordPlayer, b: StablefordPlayer): number {
    const diff = totalOf(b) - totalOf(a);
    if (diff !== 0) return diff;
    if (!finished(a) || !finished(b)) return 0;
    const pickupDiff = pickups(a) - pickups(b);
    if (pickupDiff !== 0) return pickupDiff;
    if (options.hardestOrder) {
      for (const hole of options.hardestOrder) {
        const at = (p: StablefordPlayer) => {
          const i = p.holes.findIndex((h) => h.hole === hole);
          return i < 0 ? null : holePointsOf(p)[i];
        };
        const x = at(a);
        const y = at(b);
        if (x === null || y === null) continue;
        if (x !== y) return y - x;
      }
    }
    if (options.countback) {
      for (const k of sizes) {
        const last = (p: StablefordPlayer) => sum(holePointsOf(p).slice(-k));
        const d = last(b) - last(a);
        if (d !== 0) return d;
      }
    }
    return 0;
  }

  const eligible = players.filter((p) => p.holes.length > 0 && !needsHandicap(p) && !options.unranked?.has(p.playerId));
  const ordered = [...eligible].sort((a, b) => compare(a, b) || a.playerId.localeCompare(b.playerId));
  const ranks = new Map<string, { rank: number; tied: boolean }>();
  let groupStart = 0;
  for (let i = 0; i < ordered.length; i++) {
    if (i > 0 && compare(ordered[i - 1], ordered[i]) !== 0) groupStart = i;
    ranks.set(ordered[i].playerId, { rank: groupStart + 1, tied: false });
  }
  const sizeOfRank = new Map<number, number>();
  for (const { rank } of ranks.values()) sizeOfRank.set(rank, (sizeOfRank.get(rank) ?? 0) + 1);
  for (const entry of ranks.values()) entry.tied = (sizeOfRank.get(entry.rank) ?? 0) > 1;

  return players.map((p): StablefordRow => {
    const r = ranks.get(p.playerId);
    const scored = p.holes.length > 0;
    const missing = needsHandicap(p);
    return {
      playerId: p.playerId,
      thru: p.holes.length,
      pickups: pickups(p),
      points: sum(holePointsOf(p)),
      handicap: added(p),
      total: scored && !missing ? totalOf(p) : null,
      rank: r?.rank ?? null,
      tied: r?.tied ?? false,
      needsHandicap: missing,
      highRule: highRule(p),
    };
  });
}
