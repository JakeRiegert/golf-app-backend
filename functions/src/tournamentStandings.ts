import { DocumentData, FieldValue, Firestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';

import { UsageTracker } from './usage';

// The tournament leaderboard: every round's stroke-play result added up (docs/rounds-data-model.md, section 4c).
//   tournaments/{id}/standings/strokePlay
// One document, built from the per-round standings documents (never from raw scores), so it reads the same numbers
// the round boards show and a correction to a round flows through on its own. Gross AND net for every player, like
// the round board, so the phone's Gross | Net switch needs no call. Written only here; rebuilt after every round
// rebuild (recomputeStandings calls it), idempotent, and a run that saw less than what is stored writes nothing.
//
// Rules, each one a default Jake can change (decided 2026-12-12):
//  - Rounds that count: live and ended rounds. Scheduled rounds have no scores; cancelled rounds do not count.
//  - Ranking is the tour way, like a round: total score to par over the holes played so far, `thru` says how far.
//  - A player the organizer marked incomplete in any round, or who missed an ended round (not in it, or holes
//    missing), is listed with their scores and no position: their total is not comparable. Fixing the round (entering
//    the scores, or correcting them in) puts them back.
//  - Net needs a net score in every round the player has scored in; one round without a handicap leaves net blank.
//  - Ties share a place; there is no countback across rounds yet.

export const OVERALL_VERSION = 1;
export const OVERALL_DOC = 'strokePlay';
const COUNTED_STATUSES = ['live', 'finalized'];

export interface ScoreSide {
  total: number;
  toPar: number;
}

// One player's line in one round's standings document (the fields this module reads).
export interface RoundRow {
  playerId: string;
  thru: number;
  pickups: number;
  gross: ScoreSide | null;
  net: ScoreSide | null;
  incomplete: boolean;
  holesMissing: number;
  teamId: string | null;
  withdrawn: boolean;
}

export interface CountedRound {
  roundId: string;
  number: number;
  name: string | null;
  date: string | null;
  status: string;
  ended: boolean;
  amendments: number;
  outstanding: number;
  holesInPlay: number;
  rows: RoundRow[];
}

export interface OverallRound {
  thru: number;
  pickups: number;
  gross: ScoreSide | null;
  net: ScoreSide | null;
  incomplete: boolean;
}

export interface OverallRow {
  playerId: string;
  thru: number;
  roundsPlayed: number;
  pickups: number;
  gross: (ScoreSide & { rank: number | null; tied: boolean }) | null;
  net: (ScoreSide & { rank: number | null; tied: boolean }) | null;
  incomplete: boolean;
  teamId: string | null;
  withdrawn: boolean;
  // Per round, keyed by round id, for the breakdown under each name. A round the player is not in has no entry.
  rounds: Record<string, OverallRound>;
}

type Side = 'gross' | 'net';

// Rank by score to par; equal scores share a place. `eligible` decides who gets a place at all.
function rankSide(rows: OverallRow[], side: Side): Map<string, { rank: number; tied: boolean }> {
  const eligible = rows.filter((r) => r[side] !== null && r.thru > 0 && !r.incomplete);
  const ordered = [...eligible].sort((a, b) => (a[side]?.toPar ?? 0) - (b[side]?.toPar ?? 0) || a.playerId.localeCompare(b.playerId));
  const ranks = new Map<string, { rank: number; tied: boolean }>();
  let groupStart = 0;
  for (let i = 0; i < ordered.length; i++) {
    if (i > 0 && (ordered[i - 1][side]?.toPar ?? 0) !== (ordered[i][side]?.toPar ?? 0)) groupStart = i;
    ranks.set(ordered[i].playerId, { rank: groupStart + 1, tied: false });
  }
  const sizeOfRank = new Map<number, number>();
  for (const { rank } of ranks.values()) sizeOfRank.set(rank, (sizeOfRank.get(rank) ?? 0) + 1);
  for (const entry of ranks.values()) entry.tied = (sizeOfRank.get(entry.rank) ?? 0) > 1;
  return ranks;
}

// Pure: the rounds' standings in, the tournament's rows out. Best gross place first, unplaced players last.
export function overallStandings(rounds: CountedRound[]): OverallRow[] {
  const byPlayer = new Map<string, OverallRow>();
  const everyone = new Set<string>();
  for (const round of rounds) for (const row of round.rows) everyone.add(row.playerId);

  for (const playerId of [...everyone].sort()) {
    const out: OverallRow = {
      playerId,
      thru: 0,
      roundsPlayed: 0,
      pickups: 0,
      gross: null,
      net: null,
      incomplete: false,
      teamId: null,
      withdrawn: false,
      rounds: {},
    };
    let grossTotal = 0;
    let grossToPar = 0;
    let netTotal = 0;
    let netToPar = 0;
    let netComplete = true;
    for (const round of rounds) {
      const row = round.rows.find((r) => r.playerId === playerId);
      // An ended round the player is not in, or did not finish, makes their total incomparable.
      if (round.ended && (!row || row.incomplete || row.holesMissing > 0)) out.incomplete = true;
      if (!row) continue;
      if (row.incomplete) out.incomplete = true;
      out.teamId = row.teamId ?? out.teamId;
      out.withdrawn = out.withdrawn || row.withdrawn;
      out.rounds[round.roundId] = { thru: row.thru, pickups: row.pickups, gross: row.gross, net: row.net, incomplete: row.incomplete };
      if (row.thru > 0) {
        out.roundsPlayed += 1;
        out.thru += row.thru;
        out.pickups += row.pickups;
        if (row.gross) {
          grossTotal += row.gross.total;
          grossToPar += row.gross.toPar;
        }
        if (row.net) {
          netTotal += row.net.total;
          netToPar += row.net.toPar;
        } else {
          netComplete = false;
        }
      }
    }
    if (out.thru > 0) {
      out.gross = { total: grossTotal, toPar: grossToPar, rank: null, tied: false };
      if (netComplete) out.net = { total: netTotal, toPar: netToPar, rank: null, tied: false };
    }
    byPlayer.set(playerId, out);
  }

  const rows = [...byPlayer.values()];
  const gross = rankSide(rows, 'gross');
  const net = rankSide(rows, 'net');
  for (const row of rows) {
    const g = gross.get(row.playerId);
    const n = net.get(row.playerId);
    if (row.gross) row.gross = { ...row.gross, rank: g?.rank ?? null, tied: g?.tied ?? false };
    if (row.net) row.net = { ...row.net, rank: n?.rank ?? null, tied: n?.tied ?? false };
  }
  rows.sort((a, b) => (a.gross?.rank ?? 1e9) - (b.gross?.rank ?? 1e9) || a.playerId.localeCompare(b.playerId));
  return rows;
}

const asNumber = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const asSide = (v: unknown): ScoreSide | null => {
  const s = v as { total?: unknown; toPar?: unknown } | null | undefined;
  return s && typeof s.total === 'number' && typeof s.toPar === 'number' ? { total: s.total, toPar: s.toPar } : null;
};

// Reads the stored round standings document into the shape above; null when it is not a usable leaderboard.
function toCountedRound(roundId: string, round: DocumentData, standings: DocumentData | undefined): CountedRound | null {
  if (!standings || standings.ready !== true || !Array.isArray(standings.rows)) return null;
  const rows: RoundRow[] = (standings.rows as DocumentData[]).map((r) => ({
    playerId: String(r.playerId),
    thru: asNumber(r.thru),
    pickups: asNumber(r.pickups),
    gross: asSide(r.gross),
    net: asSide(r.net),
    incomplete: r.incomplete === true,
    holesMissing: asNumber(r.holesMissing),
    teamId: typeof r.teamId === 'string' ? r.teamId : null,
    withdrawn: r.withdrawn === true,
  }));
  return {
    roundId,
    number: asNumber(round.number),
    name: typeof round.name === 'string' ? round.name : null,
    date: typeof round.date === 'string' ? round.date : null,
    status: String(round.status),
    ended: round.status === 'finalized',
    amendments: asNumber(round.amendments),
    outstanding: asNumber(standings.outstanding),
    holesInPlay: asNumber(standings.holesInPlay),
    rows,
  };
}

export interface OverallResult {
  written: boolean;
  skipped?: 'upToDate';
  rounds: number;
  rows: number;
  docsRead: number;
}

export async function recomputeTournamentStandings(db: Firestore, tournamentId: string, usage: UsageTracker): Promise<OverallResult> {
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const standingsRef = tournamentRef.collection('standings').doc(OVERALL_DOC);

  const roundSnaps = await tournamentRef.collection('rounds').where('status', 'in', COUNTED_STATUSES).get();
  const standingsSnaps = roundSnaps.empty
    ? []
    : await db.getAll(...roundSnaps.docs.map((d) => d.ref.collection('standings').doc('strokePlay')));
  const docsRead = roundSnaps.size + standingsSnaps.length;
  usage.read(docsRead);

  let basisMs = 0;
  const counted: CountedRound[] = [];
  roundSnaps.docs.forEach((snap, i) => {
    basisMs = Math.max(basisMs, snap.updateTime.toMillis());
    const standingsSnap = standingsSnaps[i];
    if (standingsSnap.exists) basisMs = Math.max(basisMs, standingsSnap.updateTime?.toMillis() ?? 0);
    const round = toCountedRound(snap.id, snap.data(), standingsSnap.data());
    if (round) counted.push(round);
  });
  // The rounds in the order they were played: by date, then by creation number.
  counted.sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || a.number - b.number || a.roundId.localeCompare(b.roundId));

  const rows = overallStandings(counted);
  const roundIds = counted.map((r) => r.roundId);
  const allEnded = counted.length > 0 && counted.every((r) => r.ended);
  const doc = {
    formatId: OVERALL_DOC,
    version: OVERALL_VERSION,
    ready: counted.length > 0,
    roundsCounted: counted.length,
    roundsEnded: counted.filter((r) => r.ended).length,
    // Final only when every counted round has ended; admin changes after that are counted, summed over the rounds.
    provisional: !allEnded,
    ended: allEnded,
    amendments: counted.reduce((s, r) => s + r.amendments, 0),
    outstanding: counted.reduce((s, r) => s + r.outstanding, 0),
    rounds: counted.map((r) => ({
      id: r.roundId,
      number: r.number,
      name: r.name,
      date: r.date,
      status: r.status,
      ended: r.ended,
      holesInPlay: r.holesInPlay,
      amendments: r.amendments,
    })),
    rows,
    roundIds,
    basisMs,
    updatedAt: FieldValue.serverTimestamp(),
  };

  const written = await db.runTransaction(async (tx) => {
    const existing = await tx.get(standingsRef);
    usage.read();
    const stored = existing.data();
    // Nothing newer was seen, over the same set of rounds (a round dropping out, say by being cancelled, must still write).
    const sameRounds = Array.isArray(stored?.roundIds) && (stored?.roundIds as string[]).join(',') === roundIds.join(',');
    if (stored && stored.version === OVERALL_VERSION && typeof stored.basisMs === 'number' && stored.basisMs >= basisMs && sameRounds) return false;
    tx.set(standingsRef, doc);
    usage.wrote();
    return true;
  });
  return { written, ...(written ? {} : { skipped: 'upToDate' as const }), rounds: counted.length, rows: rows.length, docsRead };
}

// The leaderboard is derived data: a failure here must never fail the score or the admin change that triggered it.
// It is logged as an error (so it reaches error reporting) and the next rebuild repairs it.
export async function refreshTournamentStandings(db: Firestore, tournamentId: string, usage: UsageTracker): Promise<void> {
  try {
    await recomputeTournamentStandings(db, tournamentId, usage);
  } catch (error) {
    logger.error('tournament_standings_failed', { event: 'tournament_standings_failed', tournamentId, error: String(error) });
  }
}
