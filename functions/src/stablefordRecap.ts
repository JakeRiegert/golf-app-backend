import { DocumentData, FieldValue, Firestore } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';

import { buildHoleTable } from './golfRules';
import { Course, parForTable, playRange, RatingTable } from './roundRules';
import { cleanStablefordConfig, StablefordConfig, stablefordHolePoints } from './stablefordRules';
import { cardScores } from './standings';
import { ScoredHole } from './golfRules';
import { UsageTracker } from './usage';

// The Stableford part of a round's recap (recap.ts has the stroke play part, skinsRecap.ts the skins part). Two documents
// beside the others, built from the round's Stableford standings and the cards, so the numbers cannot disagree with the
// leaderboard:
//   recap/stableford        the field: the board, the winner and the margin, best nine, most birdies, which holes gave
//                           the most and fewest points. Same audience as the recap summary, spectators included.
//   recap/stablefordHoles   every player's points hole by hole (it shows scores, so roster members and admins only).
// Written once the round has ended, rebuilt after every correction, deleted if the round no longer plays Stableford.

export const STABLEFORD_RECAP_VERSION = 1;

export interface RecapPlayer {
  playerId: string;
  rank: number | null;
  tied: boolean;
  total: number | null;
  points: number;
  handicap: number;
  highRule: boolean;
  incomplete: boolean;
  holes: ScoredHole[];
}

export interface RecapHole {
  hole: number;
  par: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);

export interface StablefordRecapDoc {
  game: 'stableford';
  version: number;
  config: StablefordConfig;
  holesInPlay: number;
  standings: {
    playerId: string;
    rank: number | null;
    tied: boolean;
    total: number | null;
    points: number;
    handicap: number;
    front: number | null;
    back: number | null;
    // Counts of holes: birdie or better, par, bogey, double bogey or worse (a pickup counts there), and pickups.
    birdies: number;
    pars: number;
    bogeys: number;
    doubles: number;
    pickups: number;
    thru: number;
    incomplete: boolean;
  }[];
  winners: string[];
  // Points ahead of the next place; null when there is nobody behind.
  margin: number | null;
  bestNine: { nine: 'front' | 'back'; points: number; playerIds: string[] } | null;
  mostBirdies: { count: number; playerIds: string[] } | null;
  // Average points per scored hole across the field (2 decimals), in hole order, with the hardest and easiest hole.
  holes: { hole: number; par: number; avgPoints: number; scored: number }[];
  hardestHole: { hole: number; avgPoints: number } | null;
  easiestHole: { hole: number; avgPoints: number } | null;
}

// Pure: the round's board and every player's scored holes in, the recap out.
export function buildStablefordRecap(config: StablefordConfig, holesInPlay: RecapHole[], players: RecapPlayer[]): { field: StablefordRecapDoc; perHole: Record<string, Record<string, number>> } {
  const nine = holesInPlay.length === 18 ? 9 : 0;
  const frontHoles = new Set(holesInPlay.slice(0, nine).map((h) => h.hole));
  const backHoles = new Set(holesInPlay.slice(nine).map((h) => h.hole));
  const perHole: Record<string, Record<string, number>> = {};
  const lines = players
    .filter((p) => p.holes.length > 0)
    .map((p) => {
      const pts = new Map<number, number>();
      for (const h of p.holes) pts.set(h.hole, stablefordHolePoints(config, p.highRule, h));
      perHole[p.playerId] = Object.fromEntries([...pts].map(([hole, v]) => [String(hole), v]));
      const nineSum = (set: Set<number>) => {
        const mine = p.holes.filter((h) => set.has(h.hole));
        return nine > 0 && mine.length === set.size ? sum(mine.map((h) => pts.get(h.hole) ?? 0)) : null;
      };
      const diffs = p.holes.map((h) => ({ kind: h.kind, diff: (config.scoring === 'net' ? h.net : h.strokes) - h.par }));
      return {
        p,
        pts,
        row: {
          playerId: p.playerId,
          rank: p.rank,
          tied: p.tied,
          total: p.total,
          points: p.points,
          handicap: p.handicap,
          front: nineSum(frontHoles),
          back: nineSum(backHoles),
          birdies: diffs.filter((d) => d.kind === 'played' && d.diff <= -1).length,
          pars: diffs.filter((d) => d.kind === 'played' && d.diff === 0).length,
          bogeys: diffs.filter((d) => d.kind === 'played' && d.diff === 1).length,
          doubles: diffs.filter((d) => d.kind === 'pickup' || d.diff >= 2).length,
          pickups: p.holes.filter((h) => h.kind === 'pickup').length,
          thru: p.holes.length,
          incomplete: p.incomplete,
        },
      };
    });
  lines.sort((a, b) => (a.row.rank ?? 1e9) - (b.row.rank ?? 1e9) || a.row.playerId.localeCompare(b.row.playerId));
  const standings = lines.map((l) => l.row);

  const ranked = standings.filter((r) => r.rank !== null && r.total !== null);
  const winners = ranked.filter((r) => r.rank === 1).map((r) => r.playerId);
  const firstTotal = ranked.find((r) => r.rank === 1)?.total ?? null;
  const next = ranked.find((r) => r.rank !== 1);
  const margin = firstTotal !== null && next && next.total !== null ? firstTotal - next.total : null;

  let bestNine: StablefordRecapDoc['bestNine'] = null;
  for (const which of ['front', 'back'] as const) {
    const values = standings.filter((r) => r[which] !== null && !r.incomplete);
    if (values.length === 0) continue;
    const top = Math.max(...values.map((r) => r[which] as number));
    if (bestNine === null || top > bestNine.points) {
      bestNine = { nine: which, points: top, playerIds: values.filter((r) => r[which] === top).map((r) => r.playerId) };
    }
  }

  const topBirdies = Math.max(0, ...standings.map((r) => r.birdies));
  const mostBirdies = topBirdies > 0 ? { count: topBirdies, playerIds: standings.filter((r) => r.birdies === topBirdies).map((r) => r.playerId) } : null;

  const holes = holesInPlay
    .map((info) => {
      const values = lines.map((l) => l.pts.get(info.hole)).filter((v): v is number => v !== undefined);
      return { hole: info.hole, par: info.par, avgPoints: values.length === 0 ? 0 : round2(sum(values) / values.length), scored: values.length };
    })
    .filter((h) => h.scored > 0);
  const byAvg = [...holes].sort((a, b) => a.avgPoints - b.avgPoints || a.hole - b.hole);
  const hardest = byAvg[0];
  const easiest = [...holes].sort((a, b) => b.avgPoints - a.avgPoints || a.hole - b.hole)[0];
  const spread = holes.length > 1 && hardest.avgPoints !== easiest.avgPoints;

  return {
    field: {
      game: 'stableford',
      version: STABLEFORD_RECAP_VERSION,
      config,
      holesInPlay: holesInPlay.length,
      standings,
      winners,
      margin,
      bestNine,
      mostBirdies,
      holes,
      hardestHole: spread ? { hole: hardest.hole, avgPoints: hardest.avgPoints } : null,
      easiestHole: spread ? { hole: easiest.hole, avgPoints: easiest.avgPoints } : null,
    },
    perHole,
  };
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export async function refreshStablefordRecap(
  db: Firestore,
  tournamentId: string,
  roundId: string,
  usage: UsageTracker,
  options: { force?: boolean } = {},
): Promise<boolean> {
  const roundRef = db.collection('tournaments').doc(tournamentId).collection('rounds').doc(roundId);
  const recapRef = roundRef.collection('recap');
  const [roundSnap, sfSnap, spSnap, cards, stored] = await Promise.all([
    roundRef.get(),
    roundRef.collection('standings').doc('stableford').get(),
    roundRef.collection('standings').doc('strokePlay').get(),
    roundRef.collection('cards').get(),
    recapRef.doc('stableford').get(),
  ]);
  usage.read(4 + cards.size);
  const round = roundSnap.data();
  if (!round) return false;
  const format = ((round.formats ?? []) as { formatId?: string; config?: unknown }[]).find((f) => f.formatId === 'stableford');
  if (!format) {
    // The round no longer plays Stableford: its recap goes with it.
    if (stored.exists) {
      await Promise.all([recapRef.doc('stableford').delete(), recapRef.doc('stablefordHoles').delete()]);
      usage.wrote(2);
    }
    return false;
  }
  const sf = sfSnap.data();
  const course = (round.course ?? null) as Course | null;
  if (round.status !== 'finalized' || !sf || !course) return false;
  const config = cleanStablefordConfig(format.config);
  if (typeof config === 'string') return false;

  const basisMs = num(sf.basisMs) ?? 0;
  const old = stored.data();
  if (!options.force && old && old.version === STABLEFORD_RECAP_VERSION && num(old.basisMs) !== null && (old.basisMs as number) >= basisMs && JSON.stringify(old.config) === JSON.stringify(config)) {
    return false;
  }

  const range = playRange(round.firstHole, round.holesPlanned);
  const skipped = new Set<number>((round.skippedHoles ?? []) as number[]);
  const inPlay: number[] = [];
  for (let h = range.first; h <= range.last; h++) if (!skipped.has(h)) inPlay.push(h);
  const holesInPlay: RecapHole[] = inPlay.map((hole) => ({ hole, par: parForTable(course, hole, null) ?? 0 }));

  const cardsById = new Map(cards.docs.map((d) => [d.id, d.data()]));
  const strokeRows = new Map<string, DocumentData>(((spSnap.data()?.rows ?? []) as DocumentData[]).map((r) => [String(r.playerId), r]));
  const players: RecapPlayer[] = [];
  for (const row of (sf.rows ?? []) as DocumentData[]) {
    const playerId = String(row.playerId);
    const scores = cardScores(cardsById.get(playerId));
    if (scores.size === 0) continue;
    const sp = strokeRows.get(playerId);
    const holes = buildHoleTable(course, (sp?.table ?? null) as RatingTable | null, num(sp?.playingHandicap), inPlay, scores);
    players.push({
      playerId,
      rank: num(row.rank),
      tied: row.tied === true,
      total: num(row.total),
      points: num(row.points) ?? 0,
      handicap: num(row.handicap) ?? 0,
      highRule: row.highRule === true,
      incomplete: row.incomplete === true,
      holes,
    });
  }
  if (players.length === 0) return false;

  const { field, perHole } = buildStablefordRecap(config, holesInPlay, players);
  const stamp = { roundId, basisMs, updatedAt: FieldValue.serverTimestamp() };
  const batch = db.batch();
  batch.set(recapRef.doc('stableford'), { ...field, ...stamp });
  batch.set(recapRef.doc('stablefordHoles'), { game: 'stableford', version: STABLEFORD_RECAP_VERSION, players: perHole, ...stamp });
  await batch.commit();
  usage.wrote(2);
  return true;
}

// Derived data: a failure here must never fail the end of the round or a correction; the next rebuild repairs it.
export async function refreshStablefordRecapSafely(db: Firestore, tournamentId: string, roundId: string, usage: UsageTracker, options: { force?: boolean } = {}): Promise<void> {
  try {
    await refreshStablefordRecap(db, tournamentId, roundId, usage, options);
  } catch (error) {
    logger.error('stableford_recap_failed', { event: 'stableford_recap_failed', tournamentId, roundId, error: String(error) });
  }
}
