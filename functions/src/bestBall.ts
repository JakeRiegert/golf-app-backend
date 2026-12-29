import { DocumentData, FieldValue, Firestore } from 'firebase-admin/firestore';

import { BestBallConfig, bestBallStandings, cleanBestBallConfig, SideLine } from './bestBallRules';
import { buildHoleTable, playingHandicap, resolveTee } from './golfRules';
import { cardScores } from './standings';
import { Course, parForTable, TeamSide } from './roundRules';
import { UsageTracker } from './usage';

// Best ball between sides (docs/team-formats-design.md). One results document per round:
//   tournaments/{id}/rounds/{rid}/standings/bestBall   every side, gross and net, ranked
// Built from the cards the stroke play leaderboard already read (recomputeStandings hands them over), so it costs no
// extra reads. Readable by the same people as the other standings; written only here.
//   rounds/{rid}.formats[bestBall].config   { count, allowancePercent }
//   rounds/{rid}/groups/{gid}.teamSides     [{ id, playerIds }] the sides in each group

export const BEST_BALL = 'bestBall';
// 2: the document also carries each player's playing handicap at this format's allowance (`playing`), so a phone can
// draw the net ball on every hole.
export const BEST_BALL_VERSION = 2;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// The round's best ball setting, or null when it does not play best ball.
export function bestBallConfigOf(round: DocumentData | undefined): BestBallConfig | null {
  const entry = ((round?.formats ?? []) as { formatId?: string; config?: unknown }[]).find((f) => f.formatId === BEST_BALL);
  if (!entry) return null;
  const cleaned = cleanBestBallConfig(entry.config);
  return typeof cleaned === 'string' ? null : cleaned;
}

export interface BestBallInput {
  round: DocumentData;
  course: Course;
  config: BestBallConfig;
  holesInPlay: number[];
  groups: { id: string; data: DocumentData }[];
  picks: Map<string, DocumentData>;
  roster: Map<string, DocumentData>;
  cards: Map<string, DocumentData>;
  // Players an organizer marked incomplete: round.incomplete { uid: ... }.
  incomplete: Record<string, unknown>;
}

export function buildBestBallRows(input: BestBallInput) {
  const { round, course, config, holesInPlay } = input;
  const started = round.status !== 'scheduled';
  const snapshot = (round.playingHandicaps ?? {}) as Record<string, number>;
  const allowance = config.allowancePercent / 100;
  const scratch = new Set<string>();
  const playingByPlayer: Record<string, number> = {};
  const sides: SideLine[] = [];
  for (const group of input.groups) {
    for (const side of ((group.data.teamSides ?? []) as TeamSide[]).filter((s) => typeof s.id === 'string' && Array.isArray(s.playerIds))) {
      const members = side.playerIds.map((playerId) => {
        const rosterEntry = input.roster.get(playerId);
        const pick = input.picks.get(playerId);
        const scores = cardScores(input.cards.get(playerId));
        const index = started ? num(snapshot[playerId]) : num(rosterEntry?.handicap);
        const resolved = resolveTee(course, pick ? { teeId: pick.teeId ?? null, table: pick.table ?? null } : null, round.defaultTeeId ?? null);
        // A player with no handicap plays as scratch (0), so a side always has a net score; the admin is told who (`scratch`).
        let playing = 0;
        if (index !== null) {
          const parOfRound = holesInPlay.reduce((sum, h) => sum + (parForTable(course, h, resolved.table) ?? 0), 0);
          playing = playingHandicap(index, resolved.pair, parOfRound, round.holesPlanned, allowance);
        } else scratch.add(playerId);
        playingByPlayer[playerId] = playing;
        const holesMissing = holesInPlay.filter((h) => !scores.has(h)).length;
        const marked = input.incomplete[playerId] !== undefined && holesMissing > 0;
        return {
          playerId,
          active: rosterEntry?.withdrawn !== true && !marked,
          holes: buildHoleTable(course, resolved.table, playing, holesInPlay, scores),
          hasNet: true,
        };
      });
      sides.push({ sideId: side.id as string, groupId: group.id, members });
    }
  }
  const hardestOrder =
    round.scoring?.tiebreak === 'hardestHoles' ? [...holesInPlay].sort((a, b) => (course.holes[a - 1]?.strokeIndex ?? a) - (course.holes[b - 1]?.strokeIndex ?? b)) : null;
  const rows = bestBallStandings(sides, { holesInPlay, count: config.count, countback: round.scoring?.tiebreak === 'countback', hardestOrder });
  // Best net rank first when the round plays net, else best gross; sides with nothing scored last; then by id.
  rows.sort((a, b) => (a.gross?.rank ?? 1e9) - (b.gross?.rank ?? 1e9) || a.sideId.localeCompare(b.sideId));
  return { rows, scratch: [...scratch].sort(), playing: playingByPlayer };
}

// Writes the document, unless what is stored was built from newer input (same guard as the stroke play board).
export async function writeBestBall(
  db: Firestore,
  roundRef: FirebaseFirestore.DocumentReference,
  fields: { round: DocumentData; config: BestBallConfig; built: ReturnType<typeof buildBestBallRows>; holesInPlay: number; outstanding: number; basisMs: number },
  usage: UsageTracker,
): Promise<void> {
  const ref = roundRef.collection('standings').doc(BEST_BALL);
  const doc = {
    formatId: BEST_BALL,
    version: BEST_BALL_VERSION,
    ready: true,
    config: fields.config,
    roundStatus: fields.round.status,
    provisional: fields.round.status !== 'finalized',
    ended: fields.round.status === 'finalized',
    amendments: typeof fields.round.amendments === 'number' ? fields.round.amendments : 0,
    outstanding: fields.outstanding,
    holesInPlay: fields.holesInPlay,
    rows: fields.built.rows,
    // Players with no handicap, who played as scratch.
    scratch: fields.built.scratch,
    // Each player's playing handicap at the format's allowance (strokes received on the round), by player id.
    playing: fields.built.playing,
    basisMs: fields.basisMs,
    updatedAt: FieldValue.serverTimestamp(),
  };
  await db.runTransaction(async (tx) => {
    const stored = (await tx.get(ref)).data();
    usage.read();
    if (stored && stored.version === BEST_BALL_VERSION && typeof stored.basisMs === 'number' && stored.basisMs >= fields.basisMs && JSON.stringify(stored.config) === JSON.stringify(fields.config)) return;
    tx.set(ref, doc);
    usage.wrote();
  });
}
