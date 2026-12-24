import { DocumentData, FieldValue, Firestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';

import { UsageTracker } from './usage';

// The tournament's Stableford leaderboard: each round's total (points plus handicap, as that round's setting says) added
// up over the rounds that play Stableford. One document, tournaments/{id}/standings/stableford, built from the rounds'
// own standings/stableford documents (never from raw scores), so a correction flows through on its own.
// Same rules as the stroke play tournament board (tournamentStandings.ts): live and ended rounds count, a player who is
// marked incomplete or missed an ended round is listed with no position, ties share a place.

export const STABLEFORD_OVERALL_DOC = 'stableford';
const VERSION = 1;
const COUNTED_STATUSES = ['live', 'finalized'];

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export interface OverallLine {
  playerId: string;
  roundsPlayed: number;
  thru: number;
  points: number;
  handicap: number;
  total: number | null;
  rank: number | null;
  tied: boolean;
  incomplete: boolean;
  needsHandicap: boolean;
  teamId: string | null;
  withdrawn: boolean;
  rounds: Record<string, { thru: number; points: number; handicap: number; total: number | null }>;
}

export interface CountedStablefordRound {
  roundId: string;
  number: number;
  date: string | null;
  status: string;
  ended: boolean;
  rows: DocumentData[];
}

// Pure: the rounds' Stableford documents in, the tournament rows out (best total first, unplaced last).
export function stablefordOverall(rounds: CountedStablefordRound[]): OverallLine[] {
  const everyone = new Set<string>();
  for (const r of rounds) for (const row of r.rows) everyone.add(row.playerId as string);
  const lines: OverallLine[] = [];
  for (const playerId of [...everyone].sort()) {
    const line: OverallLine = {
      playerId, roundsPlayed: 0, thru: 0, points: 0, handicap: 0, total: null, rank: null, tied: false,
      incomplete: false, needsHandicap: false, teamId: null, withdrawn: false, rounds: {},
    };
    let total = 0;
    let complete = true;
    for (const r of rounds) {
      const row = r.rows.find((x) => x.playerId === playerId);
      if (r.ended && (!row || row.incomplete === true || num(row.holesMissing) > 0)) line.incomplete = true;
      if (!row) continue;
      if (row.incomplete === true) line.incomplete = true;
      line.teamId = (row.teamId as string | null) ?? line.teamId;
      line.withdrawn = line.withdrawn || row.withdrawn === true;
      const rowTotal = typeof row.total === 'number' ? row.total : null;
      line.rounds[r.roundId] = { thru: num(row.thru), points: num(row.points), handicap: num(row.handicap), total: rowTotal };
      if (num(row.thru) > 0) {
        line.roundsPlayed += 1;
        line.thru += num(row.thru);
        line.points += num(row.points);
        line.handicap += num(row.handicap);
        if (row.needsHandicap === true) line.needsHandicap = true;
        if (rowTotal === null) complete = false;
        else total += rowTotal;
      }
    }
    line.total = line.roundsPlayed > 0 && complete ? total : null;
    lines.push(line);
  }
  const eligible = lines.filter((l) => l.total !== null && !l.incomplete);
  const ordered = [...eligible].sort((a, b) => (b.total ?? 0) - (a.total ?? 0) || a.playerId.localeCompare(b.playerId));
  let start = 0;
  ordered.forEach((l, i) => {
    if (i > 0 && ordered[i - 1].total !== l.total) start = i;
    l.rank = start + 1;
  });
  for (const l of ordered) l.tied = ordered.filter((o) => o.rank === l.rank).length > 1;
  return [...lines].sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9) || a.playerId.localeCompare(b.playerId));
}

export async function recomputeStablefordOverall(db: Firestore, tournamentId: string, usage: UsageTracker): Promise<void> {
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const ref = tournamentRef.collection('standings').doc(STABLEFORD_OVERALL_DOC);
  const roundSnaps = await tournamentRef.collection('rounds').where('status', 'in', COUNTED_STATUSES).get();
  const docs = roundSnaps.empty ? [] : await db.getAll(...roundSnaps.docs.map((d) => d.ref.collection('standings').doc('stableford')));
  usage.read(roundSnaps.size + docs.length);

  let basisMs = 0;
  const counted: CountedStablefordRound[] = [];
  roundSnaps.docs.forEach((snap, i) => {
    const sf = docs[i];
    if (!sf.exists) return;
    basisMs = Math.max(basisMs, snap.updateTime.toMillis(), sf.updateTime?.toMillis() ?? 0);
    const round = snap.data();
    counted.push({ roundId: snap.id, number: num(round.number), date: typeof round.date === 'string' ? round.date : null, status: round.status, ended: round.status === 'finalized', rows: (sf.data()?.rows ?? []) as DocumentData[] });
  });
  counted.sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || a.number - b.number || a.roundId.localeCompare(b.roundId));
  const roundIds = counted.map((r) => r.roundId);

  const allEnded = counted.length > 0 && counted.every((r) => r.ended);
  const doc = {
    formatId: STABLEFORD_OVERALL_DOC,
    version: VERSION,
    ready: counted.length > 0,
    roundsCounted: counted.length,
    provisional: !allEnded,
    ended: allEnded,
    rounds: counted.map((r) => ({ id: r.roundId, number: r.number, date: r.date, status: r.status, ended: r.ended })),
    rows: stablefordOverall(counted),
    roundIds,
    basisMs,
    updatedAt: FieldValue.serverTimestamp(),
  };
  await db.runTransaction(async (tx) => {
    const stored = (await tx.get(ref)).data();
    usage.read();
    const sameRounds = Array.isArray(stored?.roundIds) && (stored?.roundIds as string[]).join(',') === roundIds.join(',');
    if (stored && stored.version === VERSION && typeof stored.basisMs === 'number' && stored.basisMs >= basisMs && sameRounds) return;
    if (counted.length === 0) {
      if (stored) tx.delete(ref);
      return;
    }
    tx.set(ref, doc);
    usage.wrote();
  });
}

// Derived data: a failure here must never fail the score that triggered it (the next rebuild repairs it).
export async function refreshStablefordOverall(db: Firestore, tournamentId: string, usage: UsageTracker): Promise<void> {
  try {
    await recomputeStablefordOverall(db, tournamentId, usage);
  } catch (error) {
    logger.error('stableford_overall_failed', { event: 'stableford_overall_failed', tournamentId, error: String(error) });
  }
}
