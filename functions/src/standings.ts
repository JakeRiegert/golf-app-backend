import { DocumentData, FieldValue, Firestore } from 'firebase-admin/firestore';

import { buildHoleTable, NET_ALLOWANCE, playingHandicap, resolveTee } from './golfRules';
import { refreshRoundRecapSafely } from './recap';
import { Course, parForTable, playRange, RatingTable } from './roundRules';
import { refreshGroupSkinsSafely } from './groupSkins';
import { refreshMatchSafely } from './match';
import { refreshStablefordOverall } from './stablefordOverall';
import { cleanStablefordConfig, stablefordStandings } from './stablefordRules';
import { refreshTeamPointsSafely } from './teamPoints';
import { bestBallConfigOf, buildBestBallRows, writeBestBall } from './bestBall';
import { matchSettingsOf } from './matchRules';
import { buildSideBoard, holesInPlayOf, sideFormatOf, writeSideBoard } from './sideBoard';
import { refreshSkinsSafely, skinsSettingsOf } from './skins';
import { PlayerLine, strokePlayStandings } from './strokePlay';
import { refreshTournamentStandings } from './tournamentStandings';
import { UsageTracker } from './usage';

// The leaderboard of a round (docs/rounds-data-model.md, sections 2.4 and 4b).
//   tournaments/{id}/rounds/{roundId}/cards/{playerId}     one player's current score on each hole, kept up to date
//                                                          by the score inbox in the same transaction as the score
//   tournaments/{id}/rounds/{roundId}/standings/strokePlay the stroke-play leaderboard: gross AND net for every
//                                                          player, so the phone's Gross | Net switch needs no call
// Listeners read the one standings document, not every card and not every score entry. Written only here.
//
// recomputeStandings rebuilds the whole document from the cards, the tee picks and the roster: it is idempotent, so
// a retry, a late score or a changed tee can never double count. It is called after each accepted score (the inbox
// trigger) and after a change that moves the numbers (setRoundPlayers). Concurrent runs are safe: each records the
// newest input it saw (`basisMs`, the latest update time among every document it read), and a run that saw less
// than what is already stored does not overwrite it.
//
// The tournament leaderboard (tournamentStandings.ts) is rebuilt from these documents at the end of every run.
//
// Not yet (documented in section 6): a coalescing queue, so a 400-player round recomputes at most once every few
// seconds. The measurements (reads, duration) are logged so the day it matters shows up first.

export const STANDINGS_VERSION = 1;
export const STROKE_PLAY = 'strokePlay';
export const STABLEFORD = 'stableford';

export interface RecomputeResult {
  written: boolean;
  skipped?: 'noRound' | 'upToDate';
  rows: number;
  docsRead: number;
}

interface CardHole {
  strokes: number;
  kind: 'played' | 'pickup';
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// The current score on each hole from a card document ({ holes: { "3": { strokes, kind } } }).
export function cardScores(card: DocumentData | undefined): Map<number, CardHole> {
  const out = new Map<number, CardHole>();
  const holes = (card?.holes ?? {}) as Record<string, { strokes?: unknown; kind?: unknown }>;
  for (const [key, value] of Object.entries(holes)) {
    const hole = Number(key);
    const strokes = num(value?.strokes);
    if (!Number.isInteger(hole) || strokes === null) continue;
    out.set(hole, { strokes, kind: value.kind === 'pickup' ? 'pickup' : 'played' });
  }
  return out;
}

// `leaderboardOnly` stops after the leaderboards (round and tournament): used when a round starts, so the playing handicaps
// exist before the first score without building the games (skins, match play, team points) any earlier than they were.
export async function recomputeStandings(
  db: Firestore,
  tournamentId: string,
  roundId: string,
  usage: UsageTracker,
  options: { leaderboardOnly?: boolean } = {},
): Promise<RecomputeResult> {
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const standingsRef = roundRef.collection('standings').doc(STROKE_PLAY);

  const [roundSnap, groups, picks, roster, cards] = await Promise.all([
    roundRef.get(),
    roundRef.collection('groups').get(),
    roundRef.collection('roundPlayers').get(),
    tournamentRef.collection('players').get(),
    roundRef.collection('cards').get(),
  ]);
  const round = roundSnap.data();
  // A one-ball round (scramble, alternate shot) keeps each side's score on a side card.
  const sideFormat = sideFormatOf(round);
  const sideCards = sideFormat ? await roundRef.collection('sideCards').get() : null;
  const docsRead = 1 + groups.size + picks.size + roster.size + cards.size + (sideCards?.size ?? 0);
  usage.read(docsRead);
  if (!round) return { written: false, skipped: 'noRound', rows: 0, docsRead };

  // The newest input seen: a run that saw less than what is stored must not overwrite it.
  let basisMs = roundSnap.updateTime?.toMillis() ?? 0;
  for (const snap of [...groups.docs, ...picks.docs, ...roster.docs, ...cards.docs, ...(sideCards?.docs ?? [])]) {
    basisMs = Math.max(basisMs, snap.updateTime.toMillis());
  }

  const course = (round.course ?? null) as Course | null;
  const holesPlanned: number = round.holesPlanned;
  const range = playRange(round.firstHole, holesPlanned);
  const skipped = new Set<number>((round.skippedHoles ?? []) as number[]);
  const holesInPlay: number[] = [];
  for (let h = range.first; h <= range.last; h++) if (!skipped.has(h)) holesInPlay.push(h);

  // The holes in play, hardest first (the course's stroke index): the 'hardest holes' tiebreak looks at them in this order.
  const hardestOrder: number[] | null =
    round.scoring?.tiebreak === 'hardestHoles' && course ? [...holesInPlay].sort((a, b) => (course.holes[a - 1]?.strokeIndex ?? a) - (course.holes[b - 1]?.strokeIndex ?? b)) : null;

  // Who is in the field: everyone in a group, plus anyone who has a card (a player moved out of a group keeps theirs).
  const field = new Set<string>();
  for (const g of groups.docs) for (const id of (g.data().playerIds ?? []) as string[]) field.add(id);
  for (const c of cards.docs) field.add(c.id);

  const rosterById = new Map(roster.docs.map((d) => [d.id, d.data()]));
  const picksById = new Map(picks.docs.map((d) => [d.id, d.data()]));
  const cardsById = new Map(cards.docs.map((d) => [d.id, d.data()]));
  const snapshot = (round.playingHandicaps ?? {}) as Record<string, number>;
  const started = round.status !== 'scheduled';
  // Players an organizer marked incomplete (round.incomplete { uid: { at, by, reason } }); see roundEnd.ts.
  const marked = (round.incomplete ?? {}) as Record<string, unknown>;
  const unranked = new Set<string>();
  let outstanding = 0;

  const lines: PlayerLine[] = [];
  const handicaps = new Map<string, number | null>();
  const extras = new Map<string, Record<string, unknown>>();
  const ids = [...field].sort();
  for (const playerId of ids) {
    const rosterEntry = rosterById.get(playerId);
    const pick = picksById.get(playerId);
    const scores = cardScores(cardsById.get(playerId));
    // The handicap index the round was started with; before it starts, the roster's current one.
    const index = started ? num(snapshot[playerId]) : num(rosterEntry?.handicap);

    let table: RatingTable | null = null;
    let teeId: string | null = null;
    let assumed = true;
    let playing: number | null = null;
    let ratingMissing = false;
    let holes = [] as ReturnType<typeof buildHoleTable>;
    if (course) {
      const resolved = resolveTee(course, pick ? { teeId: pick.teeId ?? null, table: pick.table ?? null } : null, round.defaultTeeId ?? null);
      table = resolved.table;
      teeId = resolved.tee?.id ?? null;
      assumed = resolved.assumed;
      if (index !== null) {
        const parOfRound = holesInPlay.reduce((sum, h) => sum + (parForTable(course, h, table) ?? 0), 0);
        playing = playingHandicap(index, resolved.pair, parOfRound, holesPlanned);
        ratingMissing = resolved.pair === null;
      }
      holes = buildHoleTable(course, table, playing, holesInPlay, scores);
    }
    lines.push({ playerId, holes, hasNet: playing !== null });
    handicaps.set(playerId, index);
    // Holes this player has not scored. An organizer's "incomplete" mark only counts while holes are still missing, so
    // entering the missing scores later clears it without another step. Such a player is listed with their score but
    // has no position; a player with holes missing and no mark is counted as outstanding (the round cannot end yet).
    const holesMissing = holesInPlay.filter((h) => !scores.has(h)).length;
    const incomplete = marked[playerId] !== undefined && holesMissing > 0;
    if (incomplete) unranked.add(playerId);
    if (holesMissing > 0 && !incomplete && rosterEntry?.withdrawn !== true) outstanding += 1;
    extras.set(playerId, {
      incomplete,
      holesMissing,
      teamId: rosterEntry?.teamId ?? null,
      withdrawn: rosterEntry?.withdrawn === true,
      teeId,
      table,
      assumed,
      playingHandicap: playing,
      ratingMissing,
      // Without a course there is no par, so only the number of holes and the gross total can be shown.
      ...(course ? {} : { thru: scores.size, grossTotal: [...scores.values()].reduce((s, v) => s + v.strokes, 0) }),
    });
  }

  const ranked = course
    ? strokePlayStandings(lines, { holesInPlay: holesInPlay.length, countback: round.scoring?.tiebreak === 'countback', hardestOrder, unranked })
    : [];
  const rows = course
    ? ranked.map((row) => ({ ...row, ...extras.get(row.playerId) }))
    : lines.map((line) => ({ playerId: line.playerId, thru: extras.get(line.playerId)?.thru ?? 0, pickups: 0, gross: null, net: null, ...extras.get(line.playerId) }));
  // Best gross rank first, players with no ranked score last, then by id so the order is stable.
  rows.sort((a, b) => (a.gross?.rank ?? 1e9) - (b.gross?.rank ?? 1e9) || a.playerId.localeCompare(b.playerId));

  const doc = {
    formatId: STROKE_PLAY,
    version: STANDINGS_VERSION,
    // false when the numbers cannot be ranked yet (no course on the round).
    // A one-ball round has no individual scores, so this board is never a leaderboard (and the tournament one skips the round).
    ready: course !== null && !sideFormat,
    ...(sideFormat ? { reason: 'sideFormat' } : course ? {} : { reason: 'noCourse' }),
    roundStatus: round.status,
    // A live or unreviewed round's leaderboard is provisional; only a finalized round's is final.
    provisional: round.status !== 'finalized',
    // The round has ended (players are locked out); admin changes after that are counted so the phone can say
    // "Final, amended N times". `outstanding` is how many cards still need entering or marking incomplete.
    ended: round.status === 'finalized',
    amendments: typeof round.amendments === 'number' ? round.amendments : 0,
    outstanding,
    holesInPlay: holesInPlay.length,
    allowance: NET_ALLOWANCE,
    hasHandicaps: lines.some((l) => l.hasNet),
    rows,
    basisMs,
    updatedAt: FieldValue.serverTimestamp(),
  };

  const written = await db.runTransaction(async (tx) => {
    const existing = await tx.get(standingsRef);
    usage.read();
    const stored = existing.data();
    if (stored && stored.version === STANDINGS_VERSION && typeof stored.basisMs === 'number' && stored.basisMs >= basisMs) return false;
    tx.set(standingsRef, doc);
    usage.wrote();
    return true;
  });
  // Stableford, when the round plays it, is a second leaderboard from the same cards (stablefordRules.ts).
  const stablefordFormat = ((round.formats ?? []) as { formatId?: string; config?: unknown }[]).find((f) => f.formatId === STABLEFORD);
  if (stablefordFormat && course) {
    const config = cleanStablefordConfig(stablefordFormat.config);
    if (typeof config !== 'string') {
      const sfRows = stablefordStandings(
        lines.map((l) => ({ ...l, handicap: handicaps.get(l.playerId) ?? null })),
        { holesInPlay: holesInPlay.length, config, countback: round.scoring?.tiebreak === 'countback', hardestOrder, unranked },
      ).map((row) => ({ ...row, ...extras.get(row.playerId) }));
      sfRows.sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9) || a.playerId.localeCompare(b.playerId));
      const sfDoc = {
        formatId: STABLEFORD,
        version: STANDINGS_VERSION,
        ready: true,
        config,
        roundStatus: round.status,
        provisional: round.status !== 'finalized',
        ended: round.status === 'finalized',
        amendments: typeof round.amendments === 'number' ? round.amendments : 0,
        outstanding,
        holesInPlay: holesInPlay.length,
        rows: sfRows,
        basisMs,
        updatedAt: FieldValue.serverTimestamp(),
      };
      const sfRef = roundRef.collection('standings').doc(STABLEFORD);
      await db.runTransaction(async (tx) => {
        const stored = (await tx.get(sfRef)).data();
        usage.read();
        if (stored && stored.version === STANDINGS_VERSION && typeof stored.basisMs === 'number' && stored.basisMs >= basisMs && JSON.stringify(stored.config) === JSON.stringify(config)) return;
        tx.set(sfRef, sfDoc);
        usage.wrote();
      });
    }
  }
  // Best ball between sides, when the round plays it, from the same cards (bestBall.ts).
  const bestBallConfig = bestBallConfigOf(round);
  if (bestBallConfig && course) {
    const built = buildBestBallRows({
      round,
      course,
      config: bestBallConfig,
      holesInPlay,
      groups: groups.docs.map((g) => ({ id: g.id, data: g.data() })),
      picks: picksById,
      roster: rosterById,
      cards: cardsById,
      incomplete: marked,
    });
    await writeBestBall(db, roundRef, { round, config: bestBallConfig, built, holesInPlay: holesInPlay.length, outstanding, basisMs }, usage);
  }
  // Scramble and alternate shot: the side board, from the side cards (sideScores.ts).
  if (sideFormat && course) {
    const built = buildSideBoard({
      round,
      course,
      format: sideFormat,
      holesInPlay: holesInPlayOf(round),
      groups: groups.docs.map((g) => ({ id: g.id, data: g.data() })),
      picks: picksById,
      roster: rosterById,
      sideCards: new Map(sideCards!.docs.map((d) => [d.id, d.data()])),
    });
    await writeSideBoard(db, roundRef, { round, format: sideFormat, built, holesInPlay: holesInPlay.length, outstanding, basisMs }, usage);
  }
  // The tournament leaderboard adds the rounds up, so it is rebuilt after every round rebuild (also when this one was
  // already up to date: an earlier run may have failed after writing the round but before the tournament).
  await refreshTournamentStandings(db, tournamentId, usage);
  if (stablefordFormat) await refreshStablefordOverall(db, tournamentId, usage);
  if (options.leaderboardOnly) return { written, ...(written ? {} : { skipped: 'upToDate' as const }), rows: rows.length, docsRead };
  if (skinsSettingsOf(round).enabled) await refreshSkinsSafely(db, tournamentId, roundId, usage);
  if (round.hasGroupSkins === true) await refreshGroupSkinsSafely(db, tournamentId, roundId, usage);
  if (matchSettingsOf(round).enabled) await refreshMatchSafely(db, tournamentId, roundId, usage);
  // Team points read the stroke play and match results written above.
  await refreshTeamPointsSafely(db, tournamentId, roundId, usage);
  // An ended round gets its recap built (and rebuilt after every admin correction); it skips itself when up to date.
  if (round.status === 'finalized' && !sideFormat) await refreshRoundRecapSafely(db, tournamentId, roundId, usage);
  return { written, ...(written ? {} : { skipped: 'upToDate' as const }), rows: rows.length, docsRead };
}
