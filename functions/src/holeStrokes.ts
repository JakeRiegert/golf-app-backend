import { allocateStrokes, playingHandicap, resolveTee, strokeIndexForTable } from './golfRules';
import { Course, parForTable, playRange, RatingTable } from './roundRules';

// The handicap strokes one player receives on one hole of a round, worked out the way the leaderboard works them out
// (standings.ts): the handicap index the round started with (the roster's own before it starts), the tee they play,
// their playing handicap on the holes in play, then the stroke index of the holes. Used where a score is entered, to
// apply a "net double bogey" maximum for that player. Null when the player has no handicap or the round has no course.

export interface RoundForStrokes {
  course?: Course | null;
  holesPlanned: number;
  firstHole: number;
  skippedHoles?: number[];
  defaultTeeId?: string | null;
  status: string;
  playingHandicaps?: Record<string, number> | null;
}

export function strokesReceivedOn(
  round: RoundForStrokes,
  playerId: string,
  rosterHandicap: number | null | undefined,
  pick: { teeId?: string | null; table?: RatingTable | null } | null | undefined,
  hole: number,
): number | null {
  const course = round.course ?? null;
  if (!course) return null;
  const started = round.status !== 'scheduled';
  const snap = round.playingHandicaps?.[playerId];
  const raw = started ? snap : rosterHandicap;
  const index = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  if (index === null) return null;
  const range = playRange(round.firstHole, round.holesPlanned);
  const skipped = new Set(round.skippedHoles ?? []);
  const holesInPlay: number[] = [];
  for (let h = range.first; h <= range.last; h++) if (!skipped.has(h)) holesInPlay.push(h);
  const position = holesInPlay.indexOf(hole);
  if (position < 0) return null;
  const resolved = resolveTee(course, pick ? { teeId: pick.teeId ?? null, table: pick.table ?? null } : null, round.defaultTeeId ?? null);
  const parOfRound = holesInPlay.reduce((sum, h) => sum + (parForTable(course, h, resolved.table) ?? 0), 0);
  const playing = playingHandicap(index, resolved.pair, parOfRound, round.holesPlanned);
  const indexes = holesInPlay.map((h) => strokeIndexForTable(course, h, resolved.table) ?? h);
  return allocateStrokes(playing, indexes)[position];
}
