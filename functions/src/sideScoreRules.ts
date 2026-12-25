import { roundHalfUp } from './golfRules';

// One ball per side: scramble and alternate shot (docs/team-formats-design.md, step 2). Pure functions, no database.
//
// A side is 2 to 4 players in one group who share ONE score on each hole. Individual stroke play, Stableford and best
// ball are switched off for the round (the round has no individual scores). The side's handicap is built from its
// players' course handicaps and gets its strokes by stroke index like an individual's.
//
//   scramble       every player hits, the side plays the best shot each time. USGA recommended handicap shares, lowest
//                  handicap first: 2 players 35% + 15%, 3 players 30 + 20 + 10, 4 players 25 + 20 + 15 + 10.
//   alternate shot partners alternate shots with one ball (foursomes). 50% of the two course handicaps added together.
//                  "Double alternate" (both partners tee off, the balls are then played alternately and the side takes
//                  the better one) is the same score entry at the same allowance: variant 'double'.
//
// Scramble can also keep track of whose shot was used (the shot credits): who drove, who hit the approach, who holed
// the putt, anyone else's shots. They feed the awards (MVP, Big stick, Seed planter, Putter, Vibes guy and a few more).

export const SCRAMBLE = 'scramble';
export const ALTERNATE_SHOT = 'alternateShot';
export type SideFormatId = typeof SCRAMBLE | typeof ALTERNATE_SHOT;
export const SIDE_FORMAT_IDS: readonly string[] = [SCRAMBLE, ALTERNATE_SHOT];

export interface ScrambleConfig {
  // Handicap shares by side size ("2", "3", "4"), each list lowest handicap first, in percent of the course handicap.
  shares: Record<'2' | '3' | '4', number[]>;
  // Each player's drive must be used at least this many times (0 = no minimum). The app only counts and warns.
  minDrives: number;
  // Keep track of whose shot was used.
  credits: boolean;
}

export interface AlternateShotConfig {
  // 'double': both partners tee off and the better ball is played alternately from there. Same entry, same allowance.
  variant: 'standard' | 'double';
  // Share of the two course handicaps added together.
  allowancePercent: number;
}

export const DEFAULT_SCRAMBLE: ScrambleConfig = {
  shares: { '2': [35, 15], '3': [30, 20, 10], '4': [25, 20, 15, 10] },
  minDrives: 0,
  credits: true,
};
export const DEFAULT_ALTERNATE_SHOT: AlternateShotConfig = { variant: 'standard', allowancePercent: 50 };

const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function cleanScrambleConfig(raw: unknown): ScrambleConfig | string {
  if (raw === undefined || raw === null) return DEFAULT_SCRAMBLE;
  if (!isObject(raw)) return 'config must be an object';
  for (const key of Object.keys(raw)) {
    if (key !== 'shares' && key !== 'minDrives' && key !== 'credits') return `config.${key} is not a scramble setting`;
  }
  const shares = { '2': [...DEFAULT_SCRAMBLE.shares['2']], '3': [...DEFAULT_SCRAMBLE.shares['3']], '4': [...DEFAULT_SCRAMBLE.shares['4']] };
  if (raw.shares !== undefined) {
    if (!isObject(raw.shares)) return 'config.shares must be an object';
    for (const [key, list] of Object.entries(raw.shares)) {
      if (key !== '2' && key !== '3' && key !== '4') return 'config.shares has a list for a side of 2, 3 or 4 players only';
      if (!Array.isArray(list) || list.length !== Number(key) || !list.every((p) => isInt(p, 0, 100))) {
        return `config.shares.${key} must be ${key} whole percentages from 0 to 100, lowest handicap first`;
      }
      shares[key] = list as number[];
    }
  }
  const minDrives = raw.minDrives === undefined ? DEFAULT_SCRAMBLE.minDrives : raw.minDrives;
  if (!isInt(minDrives, 0, 18)) return 'config.minDrives must be a whole number from 0 to 18';
  const credits = raw.credits === undefined ? DEFAULT_SCRAMBLE.credits : raw.credits;
  if (typeof credits !== 'boolean') return 'config.credits must be true or false';
  return { shares, minDrives, credits };
}

export function cleanAlternateShotConfig(raw: unknown): AlternateShotConfig | string {
  if (raw === undefined || raw === null) return DEFAULT_ALTERNATE_SHOT;
  if (!isObject(raw)) return 'config must be an object';
  for (const key of Object.keys(raw)) {
    if (key !== 'variant' && key !== 'allowancePercent') return `config.${key} is not an alternate shot setting`;
  }
  const variant = raw.variant === undefined ? DEFAULT_ALTERNATE_SHOT.variant : raw.variant;
  if (variant !== 'standard' && variant !== 'double') return "config.variant must be 'standard' or 'double'";
  const allowancePercent = raw.allowancePercent === undefined ? DEFAULT_ALTERNATE_SHOT.allowancePercent : raw.allowancePercent;
  if (!isInt(allowancePercent, 0, 100)) return 'config.allowancePercent must be a whole number from 0 to 100';
  return { variant, allowancePercent };
}

// The side's playing handicap from its players' course handicaps (each already rounded, on their own tees).
// Scramble: lowest first, each takes its share. Alternate shot: the allowance of the two added together. Rounded once.
export function sideHandicap(formatId: SideFormatId, config: ScrambleConfig | AlternateShotConfig, courseHandicaps: number[]): number {
  if (courseHandicaps.length === 0) return 0;
  if (formatId === ALTERNATE_SHOT) {
    const c = config as AlternateShotConfig;
    return roundHalfUp((courseHandicaps.reduce((a, b) => a + b, 0) * c.allowancePercent) / 100);
  }
  const c = config as ScrambleConfig;
  const sorted = [...courseHandicaps].sort((a, b) => a - b);
  const key = String(sorted.length) as '2' | '3' | '4';
  const shares = c.shares[key] ?? sorted.map(() => Math.round(100 / sorted.length));
  return roundHalfUp(sorted.reduce((sum, h, i) => sum + (h * (shares[i] ?? 0)) / 100, 0));
}

// ---- Shot credits -----------------------------------------------------------------------------------------------

export interface Credits {
  // Whose shot was used. `droveGreen` credits the one player with the drive AND the approach.
  drive?: string;
  approach?: string;
  putt?: string;
  // Any other shot that counted (a layup, a lag putt): MVP and Vibes guy only.
  extras?: string[];
  droveGreen?: boolean;
}

export const MAX_EXTRAS = 6;

// Credits as a phone sends them, cleaned: only names of the side's players, no drive on a par 3, droveGreen means the
// approach is the driver's, and never more credited shots than strokes. Null when nothing is left (no credits).
export function cleanCredits(raw: unknown, ctx: { par: number | null; members: string[]; strokes: number }): Credits | null {
  if (!isObject(raw)) return null;
  const member = (v: unknown): string | undefined => (typeof v === 'string' && ctx.members.includes(v) ? v : undefined);
  const out: Credits = {};
  const par3 = ctx.par === 3;
  const drive = par3 ? undefined : member(raw.drive);
  if (drive) out.drive = drive;
  const droveGreen = raw.droveGreen === true && drive !== undefined;
  if (droveGreen) {
    out.droveGreen = true;
    out.approach = drive;
  } else {
    const approach = member(raw.approach);
    if (approach) out.approach = approach;
  }
  const putt = member(raw.putt);
  if (putt) out.putt = putt;
  if (Array.isArray(raw.extras)) {
    const extras = raw.extras.map(member).filter((v): v is string => v !== undefined).slice(0, MAX_EXTRAS);
    if (extras.length > 0) out.extras = extras;
  }
  if (shotsCredited(out) > ctx.strokes) return null;
  return Object.keys(out).length > 0 ? out : null;
}

// How many different shots the credits name (a drive that reached the green is one shot with two credits).
export function shotsCredited(c: Credits): number {
  return (c.drive ? 1 : 0) + (c.approach && !c.droveGreen ? 1 : 0) + (c.putt ? 1 : 0) + (c.extras?.length ?? 0);
}

// ---- Awards -----------------------------------------------------------------------------------------------------

export interface CreditedHole {
  hole: number;
  par: number | null;
  strokes: number;
  // Strokes minus par (gross); null when the course has no par.
  toPar: number | null;
  credits: Credits | null;
}

export interface AwardSide {
  sideId: string;
  groupId: string;
  playerIds: string[];
  // Holes the side has scored, in play order.
  holes: CreditedHole[];
}

export interface AwardWinner {
  playerIds: string[];
  count: number;
}

export interface AwardSet {
  // Most shots used.
  mvp: AwardWinner | null;
  // Most drives used.
  bigStick: AwardWinner | null;
  // Most approach shots used.
  seedPlanter: AwardWinner | null;
  // Most putts used.
  putter: AwardWinner | null;
  // Fewest shots used (count = that number), only when someone used more.
  vibes: AwardWinner | null;
  // Most shots used on holes the side made a birdie or better.
  birdieMaker: AwardWinner | null;
  // Longest stretch of tracked holes without a shot used (3 or more).
  witnessProtection: AwardWinner | null;
}

export interface PlayerTally {
  playerId: string;
  sideId: string;
  shots: number;
  drives: number;
  approaches: number;
  putts: number;
  birdieShots: number;
  longestBlank: number;
}

export interface Story {
  sideId: string;
  hole: number;
  par: number | null;
  strokes: number;
  toPar: number;
  credits: Credits;
}

export interface Awards {
  // Holes with credits, per side.
  tracked: Record<string, number>;
  tallies: PlayerTally[];
  bySide: Record<string, AwardSet>;
  // Across every side that tracked at least half of the holes.
  field: AwardSet | null;
  // The side whose players' shots were spread most evenly (smallest gap between most and fewest used).
  evenSteven: { sideIds: string[]; gap: number } | null;
  stories: Story[];
}

function winners(tallies: PlayerTally[], pick: (t: PlayerTally) => number, minimum = 1): AwardWinner | null {
  if (tallies.length === 0) return null;
  const best = Math.max(...tallies.map(pick));
  if (best < minimum) return null;
  return { playerIds: tallies.filter((t) => pick(t) === best).map((t) => t.playerId).sort(), count: best };
}

function awardSet(tallies: PlayerTally[]): AwardSet {
  let vibes: AwardWinner | null = null;
  if (tallies.length >= 2) {
    const fewest = Math.min(...tallies.map((t) => t.shots));
    const most = Math.max(...tallies.map((t) => t.shots));
    // Everyone level (or nobody has a credit yet): there is no vibes guy.
    if (most > fewest) vibes = { playerIds: tallies.filter((t) => t.shots === fewest).map((t) => t.playerId).sort(), count: fewest };
  }
  return {
    mvp: winners(tallies, (t) => t.shots),
    bigStick: winners(tallies, (t) => t.drives),
    seedPlanter: winners(tallies, (t) => t.approaches),
    putter: winners(tallies, (t) => t.putts),
    vibes,
    birdieMaker: winners(tallies, (t) => t.birdieShots),
    witnessProtection: winners(tallies, (t) => t.longestBlank, 3),
  };
}

// The awards from every side's credited holes. A hole with no credits is not tracked: it adds nothing and breaks a
// "witness protection" stretch. `holesInRound` is how many holes are in play (for "tracked at least half").
export function computeAwards(sides: AwardSide[], holesInRound: number): Awards {
  const tracked: Record<string, number> = {};
  const tallies: PlayerTally[] = [];
  const stories: Story[] = [];
  for (const side of sides) {
    const trackedHoles = side.holes.filter((h) => h.credits !== null);
    tracked[side.sideId] = trackedHoles.length;
    for (const hole of trackedHoles) {
      if (hole.toPar !== null && hole.toPar <= -1 && hole.credits) {
        stories.push({ sideId: side.sideId, hole: hole.hole, par: hole.par, strokes: hole.strokes, toPar: hole.toPar, credits: hole.credits });
      }
    }
    for (const playerId of side.playerIds) {
      const t: PlayerTally = { playerId, sideId: side.sideId, shots: 0, drives: 0, approaches: 0, putts: 0, birdieShots: 0, longestBlank: 0 };
      let blank = 0;
      for (const hole of side.holes) {
        const c = hole.credits;
        if (c === null) {
          blank = 0;
          continue;
        }
        const drive = c.drive === playerId ? 1 : 0;
        const approach = c.approach === playerId ? 1 : 0;
        const putt = c.putt === playerId ? 1 : 0;
        const extra = (c.extras ?? []).filter((e) => e === playerId).length;
        const shots = drive + approach + putt + extra;
        t.drives += drive;
        t.approaches += approach;
        t.putts += putt;
        t.shots += shots;
        if (hole.toPar !== null && hole.toPar <= -1) t.birdieShots += shots;
        if (shots === 0) {
          blank += 1;
          t.longestBlank = Math.max(t.longestBlank, blank);
        } else blank = 0;
      }
      tallies.push(t);
    }
  }
  const bySide: Record<string, AwardSet> = {};
  for (const side of sides) bySide[side.sideId] = awardSet(tallies.filter((t) => t.sideId === side.sideId));

  const half = Math.ceil(holesInRound / 2);
  const qualifying = sides.filter((s) => (tracked[s.sideId] ?? 0) >= Math.max(1, half));
  const qualifyingTallies = tallies.filter((t) => qualifying.some((s) => s.sideId === t.sideId));
  const field = qualifyingTallies.length > 0 ? awardSet(qualifyingTallies) : null;

  let evenSteven: Awards['evenSteven'] = null;
  const gaps = qualifying
    .map((s) => {
      const counts = tallies.filter((t) => t.sideId === s.sideId).map((t) => t.shots);
      return { sideId: s.sideId, gap: counts.length >= 2 ? Math.max(...counts) - Math.min(...counts) : null };
    })
    .filter((g): g is { sideId: string; gap: number } => g.gap !== null);
  if (gaps.length > 0) {
    const smallest = Math.min(...gaps.map((g) => g.gap));
    evenSteven = { sideIds: gaps.filter((g) => g.gap === smallest).map((g) => g.sideId).sort(), gap: smallest };
  }
  stories.sort((a, b) => a.toPar - b.toPar || a.hole - b.hole || a.sideId.localeCompare(b.sideId));
  return { tracked, tallies, bySide, field, evenSteven, stories: stories.slice(0, 40) };
}

// ---- Minimum drives -----------------------------------------------------------------------------------------------

export interface DriveStatus {
  playerId: string;
  used: number;
  needed: number;
  // Holes the side has not scored yet where a drive can be used (every hole but a par 3).
  remaining: number;
  // ok: nothing to worry about, tight: must be used on every hole left, short: can no longer reach the minimum.
  state: 'ok' | 'tight' | 'short';
}

export function driveStatus(side: AwardSide, holesInPlay: { hole: number; par: number | null }[], minDrives: number): DriveStatus[] {
  if (minDrives <= 0) return [];
  const scored = new Set(side.holes.map((h) => h.hole));
  const remaining = holesInPlay.filter((h) => !scored.has(h.hole) && h.par !== 3).length;
  return side.playerIds.map((playerId) => {
    const used = side.holes.filter((h) => h.credits?.drive === playerId).length;
    const needed = Math.max(0, minDrives - used);
    const state: DriveStatus['state'] = needed === 0 || remaining > needed ? 'ok' : remaining === needed ? 'tight' : 'short';
    return { playerId, used, needed, remaining, state };
  });
}
