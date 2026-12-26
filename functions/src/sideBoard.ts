import { DocumentData, DocumentReference, FieldValue, Firestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';

import { BestBallRow, bestBallStandings, SideLine } from './bestBallRules';
import { allocateStrokes, buildHoleTable, playingHandicap, resolveTee, strokeIndexForTable } from './golfRules';
import { Course, MatchSpec, parForTable, playRange, TeamSide } from './roundRules';
import {
  ALTERNATE_SHOT,
  AlternateShotConfig,
  AwardSide,
  Awards,
  cleanAlternateShotConfig,
  cleanScrambleConfig,
  computeAwards,
  Credits,
  DriveStatus,
  driveStatus,
  SCRAMBLE,
  ScrambleConfig,
  sideHandicap,
  SideFormatId,
} from './sideScoreRules';
import { UsageTracker } from './usage';

// The side board of a one-ball round (scramble, alternate shot). Light on imports on purpose: standings, rounds, groups and the
// format setters all use it, so it must not pull in the score inbox.
//
// Scramble, alternate shot and "double alternate": one ball, one score per side per hole (docs/team-formats-design.md).
//
//   rounds/{rid}.formats[scramble | alternateShot].config
//   rounds/{rid}/groups/{gid}.teamSides                [{ id, playerIds }]   (the same sides best ball uses)
//   rounds/{rid}/sideCards/{sideId}                    the side's current score (and shot credits) on each hole
//   rounds/{rid}/standings/sideScore                   the board: every side gross and net, awards, minimum drives
//
// A side's score arrives through the same score inbox as an individual's: a submission with `side: true` whose
// `playerId` is the side's id (and, for a scramble, `credits`). The function writes the official score entry, the side
// card, AND a copy of the score on each member's own card. The copies exist so everything that works from cards (the
// end-of-round checks, "who has not finished", marking a card incomplete) keeps working unchanged. The board is built
// from the side cards.

export const SIDE_SCORE = 'sideScore';
export const SIDE_SCORE_VERSION = 1;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export interface SideFormat {
  formatId: SideFormatId;
  config: ScrambleConfig | AlternateShotConfig;
}

// The round's one-ball format, or null.
export function sideFormatOf(round: DocumentData | undefined): SideFormat | null {
  for (const entry of ((round?.formats ?? []) as { formatId?: string; config?: unknown }[])) {
    if (entry.formatId === SCRAMBLE) {
      const cleaned = cleanScrambleConfig(entry.config);
      return { formatId: SCRAMBLE, config: typeof cleaned === 'string' ? cleanScrambleConfig(undefined) as ScrambleConfig : cleaned };
    }
    if (entry.formatId === ALTERNATE_SHOT) {
      const cleaned = cleanAlternateShotConfig(entry.config);
      return { formatId: ALTERNATE_SHOT, config: typeof cleaned === 'string' ? (cleanAlternateShotConfig(undefined) as AlternateShotConfig) : cleaned };
    }
  }
  return null;
}

export function holesInPlayOf(round: DocumentData): number[] {
  const range = playRange(round.firstHole, round.holesPlanned);
  const skipped = new Set<number>((round.skippedHoles ?? []) as number[]);
  const out: number[] = [];
  for (let h = range.first; h <= range.last; h++) if (!skipped.has(h)) out.push(h);
  return out;
}

export interface SideMemberInfo {
  playerId: string;
  // The handicap index the round uses: the snapshot once it has started, the roster's before.
  index: number | null;
  pick: { teeId?: string | null; table?: 'men' | 'women' | null } | null;
}

export function indexFor(round: DocumentData, playerId: string, rosterHandicap: unknown): number | null {
  const started = round.status !== 'scheduled';
  return num(started ? (round.playingHandicaps ?? {})[playerId] : rosterHandicap);
}

// The side's playing handicap, and who has no handicap (they count as scratch, 0).
export function sidePlayingHandicap(
  round: DocumentData,
  course: Course,
  format: SideFormat,
  members: SideMemberInfo[],
  holes: number[],
): { playing: number; scratch: string[] } {
  const scratch: string[] = [];
  const courseHandicaps = members.map((m) => {
    if (m.index === null) {
      scratch.push(m.playerId);
      return 0;
    }
    const resolved = resolveTee(course, m.pick ? { teeId: m.pick.teeId ?? null, table: m.pick.table ?? null } : null, round.defaultTeeId ?? null);
    const par = holes.reduce((sum, h) => sum + (parForTable(course, h, resolved.table) ?? 0), 0);
    // The whole course handicap here: the format's own shares are applied by sideHandicap.
    return playingHandicap(m.index, resolved.pair, par, round.holesPlanned, 1);
  });
  return { playing: sideHandicap(format.formatId, format.config, courseHandicaps), scratch: scratch.sort() };
}

// The side's table and stroke index: the round's default tee (a side shares one ball, so one table).
function sideTable(round: DocumentData, course: Course) {
  return resolveTee(course, null, round.defaultTeeId ?? null).table;
}

// The table a one-ball round's sides play (their stroke index comes from it).
export const sideStrokesTableOf = sideTable;

// Strokes the side receives on one hole.
export function sideStrokesOn(round: DocumentData, course: Course, playing: number, hole: number): number {
  const holes = holesInPlayOf(round);
  const position = holes.indexOf(hole);
  if (position < 0) return 0;
  const table = sideTable(round, course);
  const indexes = holes.map((h) => strokeIndexForTable(course, h, table) ?? h);
  return allocateStrokes(playing, indexes)[position];
}

export interface SideCardHole {
  strokes: number;
  kind: 'played' | 'pickup';
  clientTime: number;
  id: string;
  credits?: Credits;
}

export function sideCardHoles(card: DocumentData | undefined): Map<number, SideCardHole> {
  const out = new Map<number, SideCardHole>();
  const holes = (card?.holes ?? {}) as Record<string, Partial<SideCardHole>>;
  for (const [key, value] of Object.entries(holes)) {
    const hole = Number(key);
    const strokes = num(value?.strokes);
    if (!Number.isInteger(hole) || strokes === null) continue;
    out.set(hole, {
      strokes,
      kind: value.kind === 'pickup' ? 'pickup' : 'played',
      clientTime: num(value.clientTime) ?? 0,
      id: typeof value.id === 'string' ? value.id : '',
      ...(value.credits ? { credits: value.credits } : {}),
    });
  }
  return out;
}

// ---- The board ---------------------------------------------------------------------------------------------------

export interface SideBoardInput {
  round: DocumentData;
  course: Course;
  format: SideFormat;
  holesInPlay: number[];
  groups: { id: string; data: DocumentData }[];
  picks: Map<string, DocumentData>;
  roster: Map<string, DocumentData>;
  sideCards: Map<string, DocumentData>;
}

export interface SideBoardRow extends BestBallRow {
  // The side's playing handicap, and what it was built from.
  handicap: number;
}

export function buildSideBoard(input: SideBoardInput) {
  const { round, course, format, holesInPlay } = input;
  const lines: SideLine[] = [];
  const awardSides: AwardSide[] = [];
  const handicaps = new Map<string, number>();
  const scratchAll = new Set<string>();
  const drives: Record<string, DriveStatus[]> = {};
  const table = sideTable(round, course);
  const holeInfo = holesInPlay.map((hole) => ({ hole, par: parForTable(course, hole, table) }));
  const minDrives = format.formatId === SCRAMBLE ? (format.config as ScrambleConfig).minDrives : 0;
  for (const group of input.groups) {
    for (const side of ((group.data.teamSides ?? []) as TeamSide[]).filter((s) => typeof s.id === 'string' && Array.isArray(s.playerIds))) {
      const sideId = side.id as string;
      const members: SideMemberInfo[] = side.playerIds.map((playerId) => ({
        playerId,
        index: indexFor(round, playerId, input.roster.get(playerId)?.handicap),
        pick: (input.picks.get(playerId) as SideMemberInfo['pick']) ?? null,
      }));
      const { playing, scratch } = sidePlayingHandicap(round, course, format, members, holesInPlay);
      for (const id of scratch) scratchAll.add(id);
      handicaps.set(sideId, playing);
      const scores = sideCardHoles(input.sideCards.get(sideId));
      lines.push({
        sideId,
        groupId: group.id,
        // One ball: the side is a single "member" whose holes are the side's own score.
        members: [{ playerId: sideId, active: true, holes: buildHoleTable(course, table, playing, holesInPlay, scores), hasNet: true }],
      });
      const credited = holesInPlay
        .filter((h) => scores.has(h))
        .map((h) => {
          const s = scores.get(h)!;
          const par = parForTable(course, h, table);
          return { hole: h, par, strokes: s.strokes, toPar: par === null ? null : s.strokes - par, credits: s.credits ?? null };
        });
      const awardSide: AwardSide = { sideId, groupId: group.id, playerIds: side.playerIds, holes: credited };
      awardSides.push(awardSide);
      const status = driveStatus(awardSide, holeInfo, minDrives);
      if (status.length > 0) drives[sideId] = status;
    }
  }
  const hardestOrder =
    round.scoring?.tiebreak === 'hardestHoles' ? [...holesInPlay].sort((a, b) => (course.holes[a - 1]?.strokeIndex ?? a) - (course.holes[b - 1]?.strokeIndex ?? b)) : null;
  const ranked = bestBallStandings(lines, { holesInPlay, count: 1, countback: round.scoring?.tiebreak === 'countback', hardestOrder });
  const sidePlayers = new Map(awardSides.map((s) => [s.sideId, s.playerIds]));
  const rows: SideBoardRow[] = ranked.map((row) => ({ ...row, playerIds: sidePlayers.get(row.sideId) ?? [], handicap: handicaps.get(row.sideId) ?? 0 }));
  rows.sort((a, b) => (a.gross?.rank ?? 1e9) - (b.gross?.rank ?? 1e9) || a.sideId.localeCompare(b.sideId));
  // Awards only exist where credits are kept (a scramble that tracks them).
  const keepsCredits = format.formatId === SCRAMBLE && (format.config as ScrambleConfig).credits;
  const awards: Awards | null = keepsCredits && awardSides.some((s) => s.holes.some((h) => h.credits !== null)) ? computeAwards(awardSides, holesInPlay.length) : null;
  return { rows, scratch: [...scratchAll].sort(), awards, drives };
}

export async function writeSideBoard(
  db: Firestore,
  roundRef: DocumentReference,
  fields: { round: DocumentData; format: SideFormat; built: ReturnType<typeof buildSideBoard>; holesInPlay: number; outstanding: number; basisMs: number },
  usage: UsageTracker,
): Promise<void> {
  const ref = roundRef.collection('standings').doc(SIDE_SCORE);
  const doc = {
    formatId: SIDE_SCORE,
    kind: fields.format.formatId,
    version: SIDE_SCORE_VERSION,
    ready: true,
    config: fields.format.config,
    roundStatus: fields.round.status,
    provisional: fields.round.status !== 'finalized',
    ended: fields.round.status === 'finalized',
    amendments: typeof fields.round.amendments === 'number' ? fields.round.amendments : 0,
    outstanding: fields.outstanding,
    holesInPlay: fields.holesInPlay,
    rows: fields.built.rows,
    scratch: fields.built.scratch,
    awards: fields.built.awards,
    drives: fields.built.drives,
    basisMs: fields.basisMs,
    updatedAt: FieldValue.serverTimestamp(),
  };
  await db.runTransaction(async (tx) => {
    const stored = (await tx.get(ref)).data();
    usage.read();
    if (stored && stored.version === SIDE_SCORE_VERSION && typeof stored.basisMs === 'number' && stored.basisMs >= fields.basisMs && JSON.stringify(stored.config) === JSON.stringify(fields.format.config)) return;
    tx.set(ref, doc);
    usage.wrote();
  });
}

// The matches of a group. On a one-ball round (scramble, alternate shot) a match is two sides facing each other, so the
// matches follow the group's sides, paired in the order they are listed (side 1 v side 2, side 3 v side 4); a side
// with no opponent, or an opponent of a different size, has no match. Any other round keeps the matches set on the group.
export function matchesOfGroup(round: DocumentData | undefined, group: DocumentData): MatchSpec[] {
  if (!sideFormatOf(round)) return ((group.matches ?? []) as MatchSpec[]).filter((m) => typeof m.id === 'string');
  const sides = ((group.teamSides ?? []) as TeamSide[]).filter((s) => typeof s.id === 'string' && Array.isArray(s.playerIds));
  const out: MatchSpec[] = [];
  for (let i = 0; i + 1 < sides.length; i += 2) {
    if (sides[i].playerIds.length !== sides[i + 1].playerIds.length) continue;
    out.push({ id: `${sides[i].id}_${sides[i + 1].id}`, sides: [{ playerIds: sides[i].playerIds }, { playerIds: sides[i + 1].playerIds }] });
  }
  return out;
}

// Skins, group skins and tournament team points from the best scores all read individual scores; a one-ball round has
// none (team points from side boards are step 4 of the team formats). Match play and the team points of its matches work.
export function assertNoSideFormat(round: DocumentData, what: string): void {
  if (sideFormatOf(round)) {
    throw new HttpsError(
      'failed-precondition',
      `This round plays scramble or alternate shot, one ball per side with no individual scores, so ${what} is not available for it yet.`,
    );
  }
}
