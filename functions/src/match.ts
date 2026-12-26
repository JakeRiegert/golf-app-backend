import { DocumentData, DocumentReference, FieldValue, Firestore, Query, Transaction } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';

import { playingHandicap, resolveTee, strokeIndexForTable } from './golfRules';
import {
  Decision,
  evaluateMatch,
  MATCH_VERSION,
  MatchPlayer,
  MatchResult,
  matchSettingsOf,
  SegmentKey,
  SideIndex,
} from './matchRules';
import { Course, MatchSpec, parForTable, playRange, RatingTable, Side } from './roundRules';
import { matchMoney } from './matchMoneyRules';
import { holesInPlayOf, indexFor, matchesOfGroup, SideMemberInfo, sideCardHoles, sideFormatOf, sidePlayingHandicap, sideStrokesTableOf } from './sideBoard';
import { refreshSkinsBoardSafely } from './skinsBoard';
import { UsageTracker } from './usage';

// Match play on a round (docs/match-play-design.md). One results document per round:
//   tournaments/{id}/rounds/{rid}/standings/match   every match, hole by hole, part by part, with the points
// beside the engine in matchRules.ts. Same audience as the leaderboard (spectators of a public tournament included): it
// holds no money. Written only here, rebuilt after every change that moves the numbers (see recomputeStandings) and
// after a concession or an organizer's decision. The inputs it reads:
//   rounds/{rid}.match                    the settings (net or gross, one point or front/back/total, values)
//   rounds/{rid}/groups/{gid}.matches     the matches in each group
//   rounds/{rid}/concessions/{mid}_{hole} a conceded hole (the side that conceded it)
//   rounds/{rid}.matchDecisions           the organizer's decision on each unfinished part, keyed `${matchId}_${part}`
// Handicaps follow the stroke-play standings: the index the round started with, the player's tee, then every player in a
// match plays off the lowest handicap in it.

export const MATCH_STANDINGS = 'match';
const SCHEDULED = 'scheduled';
const ENDED = 'finalized';
const CANCELLED = 'cancelled';

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export interface MatchGroup {
  id: string;
  order: number;
  teeHole: number;
  playerIds: string[];
  matches: MatchSpec[];
}

export interface MatchData {
  round: DocumentData;
  groups: MatchGroup[];
  picks: Map<string, DocumentData>;
  roster: Map<string, DocumentData>;
  cards: Map<string, DocumentData>;
  // A one-ball round (scramble, alternate shot) keeps each side's score on a side card instead.
  sideCards: Map<string, DocumentData>;
  // matchId -> hole -> the side that conceded it.
  concessions: Map<string, Map<number, SideIndex>>;
  basisMs: number;
}

// Inside a transaction every read must go through it; the rebuild reads directly.
export async function readMatchData(
  tx: Transaction | null,
  tournamentRef: DocumentReference,
  roundRef: DocumentReference,
  usage: UsageTracker,
): Promise<MatchData | null> {
  const doc = async (ref: DocumentReference) => (tx ? tx.get(ref) : ref.get());
  const query = async (q: Query) => (tx ? tx.get(q) : q.get());
  const [roundSnap, groups, picks, roster, cards, concessions] = await Promise.all([
    doc(roundRef),
    query(roundRef.collection('groups')),
    query(roundRef.collection('roundPlayers')),
    query(tournamentRef.collection('players')),
    query(roundRef.collection('cards')),
    query(roundRef.collection('concessions')),
  ]);
  const round = roundSnap.data();
  const sideCards = round && sideFormatOf(round) ? await query(roundRef.collection('sideCards')) : null;
  usage.read(1 + groups.size + picks.size + roster.size + cards.size + concessions.size + (sideCards?.size ?? 0));
  if (!round) return null;
  let basisMs = roundSnap.updateTime?.toMillis() ?? 0;
  for (const snap of [...groups.docs, ...picks.docs, ...roster.docs, ...cards.docs, ...concessions.docs, ...(sideCards?.docs ?? [])]) {
    basisMs = Math.max(basisMs, snap.updateTime.toMillis());
  }
  const byMatch = new Map<string, Map<number, SideIndex>>();
  for (const c of concessions.docs) {
    const d = c.data();
    if (typeof d.matchId !== 'string' || !Number.isInteger(d.hole) || (d.side !== 0 && d.side !== 1)) continue;
    const holes = byMatch.get(d.matchId) ?? new Map<number, SideIndex>();
    holes.set(d.hole, d.side);
    byMatch.set(d.matchId, holes);
  }
  return {
    round,
    groups: groups.docs
      .map((g) => ({
        id: g.id,
        order: num(g.data().order) ?? 0,
        teeHole: num(g.data().teeHole) ?? num(round.firstHole) ?? 1,
        playerIds: (g.data().playerIds ?? []) as string[],
        matches: matchesOfGroup(round, g.data()),
      }))
      .sort((a, b) => a.order - b.order),
    picks: new Map(picks.docs.map((d) => [d.id, d.data()])),
    roster: new Map(roster.docs.map((d) => [d.id, d.data()])),
    cards: new Map(cards.docs.map((d) => [d.id, d.data()])),
    sideCards: new Map((sideCards?.docs ?? []).map((d) => [d.id, d.data()])),
    concessions: byMatch,
    basisMs,
  };
}

function cardHoles(card: DocumentData | undefined): Map<number, { strokes: number; kind: 'played' | 'pickup' }> {
  const out = new Map<number, { strokes: number; kind: 'played' | 'pickup' }>();
  for (const [key, value] of Object.entries((card?.holes ?? {}) as Record<string, { strokes?: unknown; kind?: unknown }>)) {
    const strokes = num(value?.strokes);
    if (Number.isInteger(Number(key)) && strokes !== null) out.set(Number(key), { strokes, kind: value.kind === 'pickup' ? 'pickup' : 'played' });
  }
  return out;
}

export const decisionKey = (matchId: string, part: SegmentKey) => `${matchId}_${part}`;

export interface EvaluatedMatch {
  groupId: string;
  groupOrder: number;
  teeHole: number;
  matchId: string;
  sides: [Side, Side];
  // Why there is no result: the course is missing, or the players are on different hole-ranking tables (men's and
  // women's), which a match does not compare yet.
  blocked: 'noCourse' | 'mixedTables' | null;
  result: MatchResult | null;
}

export function evaluateRoundMatches(data: MatchData, opts: { ended?: boolean } = {}): EvaluatedMatch[] {
  const { round } = data;
  const settings = matchSettingsOf(round);
  const course = (round.course ?? null) as Course | null;
  const range = playRange(round.firstHole, round.holesPlanned);
  const skipped = new Set<number>((round.skippedHoles ?? []) as number[]);
  const holesInPlay: number[] = [];
  for (let h = range.first; h <= range.last; h++) if (!skipped.has(h)) holesInPlay.push(h);
  const ended = opts.ended ?? round.status === ENDED;
  const started = round.status !== SCHEDULED;
  const snapshot = (round.playingHandicaps ?? {}) as Record<string, number>;
  const incomplete = (round.incomplete ?? {}) as Record<string, unknown>;
  const decisions = (round.matchDecisions ?? {}) as Record<string, { decision?: Decision } | undefined>;

  const tee = new Map<string, { table: RatingTable | null; playing: number | null }>();
  const teeOf = (playerId: string) => {
    let known = tee.get(playerId);
    if (!known) {
      const pick = data.picks.get(playerId);
      const resolved = resolveTee(course!, pick ? { teeId: pick.teeId ?? null, table: pick.table ?? null } : null, round.defaultTeeId ?? null);
      const index = started ? num(snapshot[playerId]) : num(data.roster.get(playerId)?.handicap);
      const par = holesInPlay.reduce((sum, h) => sum + (parForTable(course!, h, resolved.table) ?? 0), 0);
      // The full course handicap: the allowance is applied to the difference between players, not to each handicap.
      known = { table: resolved.table, playing: index === null ? null : playingHandicap(index, resolved.pair, par, round.holesPlanned, 1) };
      tee.set(playerId, known);
    }
    return known;
  };

  // A one-ball round: each side is one "player" with the side's own handicap and the side card's holes. The side's
  // handicap already carries the format's shares (scramble 35/15, alternate shot 50%), and the engine then plays the
  // higher side off the difference, the USGA 2024 way for one-ball matches.
  const oneBall = sideFormatOf(round);
  if (oneBall && course) {
    const out: EvaluatedMatch[] = [];
    const sideTable = sideStrokesTableOf(round, course);
    for (const group of data.groups) {
      for (const match of group.matches) {
        const base = { groupId: group.id, groupOrder: group.order, teeHole: group.teeHole, matchId: match.id as string, sides: match.sides };
        const sideIds = (match.id as string).split('_');
        const handicap = (playerIds: string[]) =>
          sidePlayingHandicap(
            round,
            course,
            oneBall,
            playerIds.map((playerId): SideMemberInfo => ({ playerId, index: indexFor(round, playerId, data.roster.get(playerId)?.handicap), pick: (data.picks.get(playerId) as SideMemberInfo['pick']) ?? null })),
            holesInPlay,
          ).playing;
        const players = new Map<string, MatchPlayer>(
          match.sides.map((side, i) => [
            sideIds[i],
            {
              id: sideIds[i],
              playing: handicap(side.playerIds),
              scores: new Map([...sideCardHoles(data.sideCards.get(sideIds[i]))].map(([hole, s]) => [hole, { strokes: s.strokes, kind: s.kind }])),
              // The match waits for the side unless every one of its players has withdrawn or been marked incomplete.
              active: side.playerIds.some((id) => data.roster.get(id)?.withdrawn !== true && incomplete[id] === undefined),
            },
          ]),
        );
        const decided: Partial<Record<SegmentKey, Decision>> = {};
        for (const part of ['front', 'back', 'total'] as const) {
          const value = decisions[decisionKey(base.matchId, part)]?.decision;
          if (value === 'leader' || value === 'halve' || value === 'drop') decided[part] = value;
        }
        const scratch = new Set<string>();
        for (const side of match.sides) {
          for (const id of side.playerIds) {
            const own: SideMemberInfo = { playerId: id, index: indexFor(round, id, data.roster.get(id)?.handicap), pick: (data.picks.get(id) as SideMemberInfo['pick']) ?? null };
            if (own.index === null) scratch.add(id);
          }
        }
        const raw = evaluateMatch({
            sides: [[sideIds[0]], [sideIds[1]]],
            players,
            holesInPlay,
            strokeIndex: new Map(holesInPlay.map((h) => [h, strokeIndexForTable(course, h, sideTable) ?? h])),
            holesPlanned: round.holesPlanned,
            teeHole: group.teeHole,
            settings,
            concessions: data.concessions.get(base.matchId) ?? new Map(),
            ended,
            decisions: decided,
          });
        // One ball per side: nobody's own ball counted, and the strokes belong to the side (shown for each of its players).
        const strokes: Record<string, number> = {};
        match.sides.forEach((side, i) => side.playerIds.forEach((id) => (strokes[id] = raw.strokes[sideIds[i]] ?? 0)));
        out.push({
          ...base,
          blocked: null,
          result: { ...raw, strokes, handicapMissing: settings.scoring === 'net' ? [...scratch].sort() : [], holes: raw.holes.map((h) => ({ ...h, counted: [null, null] as [string | null, string | null] })) },
        });
      }
    }
    return out;
  }

  const out: EvaluatedMatch[] = [];
  for (const group of data.groups) {
    for (const match of group.matches) {
      const base = { groupId: group.id, groupOrder: group.order, teeHole: group.teeHole, matchId: match.id as string, sides: match.sides };
      if (!course) {
        out.push({ ...base, blocked: 'noCourse', result: null });
        continue;
      }
      const ids = [...match.sides[0].playerIds, ...match.sides[1].playerIds];
      const tables = new Set(ids.map((id) => teeOf(id).table ?? 'men'));
      if (tables.size > 1) {
        out.push({ ...base, blocked: 'mixedTables', result: null });
        continue;
      }
      const table = teeOf(ids[0]).table;
      const players = new Map<string, MatchPlayer>(
        ids.map((id) => [
          id,
          {
            id,
            playing: teeOf(id).playing,
            scores: cardHoles(data.cards.get(id)),
            active: data.roster.get(id)?.withdrawn !== true && incomplete[id] === undefined,
          },
        ]),
      );
      const decided: Partial<Record<SegmentKey, Decision>> = {};
      for (const part of ['front', 'back', 'total'] as const) {
        const value = decisions[decisionKey(base.matchId, part)]?.decision;
        if (value === 'leader' || value === 'halve' || value === 'drop') decided[part] = value;
      }
      out.push({
        ...base,
        blocked: null,
        result: evaluateMatch({
          sides: [match.sides[0].playerIds, match.sides[1].playerIds],
          players,
          holesInPlay,
          strokeIndex: new Map(holesInPlay.map((h) => [h, strokeIndexForTable(course, h, table) ?? h])),
          holesPlanned: round.holesPlanned,
          teeHole: group.teeHole,
          settings,
          concessions: data.concessions.get(base.matchId) ?? new Map(),
          ended,
          decisions: decided,
        }),
      });
    }
  }
  return out;
}

export interface PendingPart {
  groupId: string;
  matchId: string;
  part: SegmentKey;
  key: string;
  thru: number;
  of: number;
  leader: SideIndex | null;
  lead: number;
  sides: [Side, Side];
}

// The parts of matches that cannot be settled without the organizer: unfinished when the round ends.
export function pendingParts(matches: EvaluatedMatch[]): PendingPart[] {
  const out: PendingPart[] = [];
  for (const m of matches) {
    for (const s of m.result?.segments ?? []) {
      if (!s.needsDecision) continue;
      out.push({
        groupId: m.groupId,
        matchId: m.matchId,
        part: s.key,
        key: decisionKey(m.matchId, s.key),
        thru: s.thru,
        of: s.holes.length,
        leader: s.leader,
        lead: s.lead,
        sides: m.sides,
      });
    }
  }
  return out;
}

// Each player's tally over the parts that are settled.
function playerTally(matches: EvaluatedMatch[]): Record<string, { points: number; won: number; lost: number; halved: number }> {
  const tally: Record<string, { points: number; won: number; lost: number; halved: number }> = {};
  for (const m of matches) {
    if (!m.result) continue;
    for (const side of [0, 1] as const) {
      for (const id of m.sides[side].playerIds) {
        const t = (tally[id] ??= { points: 0, won: 0, lost: 0, halved: 0 });
        t.points += m.result.points[side];
        for (const s of m.result.segments) {
          if (!s.points) continue;
          if (s.points[side] === s.points[1 - side]) t.halved += 1;
          else if (s.points[side] > s.points[1 - side]) t.won += 1;
          else t.lost += 1;
        }
      }
    }
  }
  return tally;
}

// The results are derived data: a failure here must not fail the score or the change that triggered it. It is logged as
// an error (so it reaches error reporting) and the next change rebuilds the document.
export async function refreshMatchSafely(db: Firestore, tournamentId: string, roundId: string, usage: UsageTracker): Promise<void> {
  try {
    await refreshMatch(db, tournamentId, roundId, usage);
  } catch (error) {
    logger.error('match_failed', { event: 'match_failed', tournamentId, roundId, error: String(error) });
  }
}

// Rebuild the results document. Safe to run any number of times.
export async function refreshMatch(db: Firestore, tournamentId: string, roundId: string, usage: UsageTracker): Promise<boolean> {
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const standingsRef = roundRef.collection('standings').doc(MATCH_STANDINGS);
  const data = await readMatchData(null, tournamentRef, roundRef, usage);
  if (!data) return false;
  const settings = matchSettingsOf(data.round);
  const moneyRef = roundRef.collection('private').doc('matchMoney');
  if (!settings.enabled) {
    // Match play switched off: whatever money it had goes with it.
    const gone = await moneyRef.get();
    usage.read();
    if (gone.exists) {
      await moneyRef.delete();
      usage.wrote();
      await refreshSkinsBoardSafely(db, tournamentId, usage);
    }
    return false;
  }
  if (data.round.status === SCHEDULED || data.round.status === CANCELLED) return false;

  const matches = evaluateRoundMatches(data);
  const pending = pendingParts(matches);
  const doc = {
    formatId: MATCH_STANDINGS,
    version: MATCH_VERSION,
    roundStatus: data.round.status,
    provisional: data.round.status !== ENDED,
    ended: data.round.status === ENDED,
    settings,
    holesInPlay: data.round.holesPlanned,
    matchCount: matches.length,
    pending,
    matches: matches.map((m) => ({
      groupId: m.groupId,
      groupOrder: m.groupOrder,
      matchId: m.matchId,
      teeHole: m.teeHole,
      sides: m.sides,
      blocked: m.blocked,
      ...(m.result ? { result: m.result } : {}),
    })),
    players: playerTally(matches),
    basisMs: data.basisMs,
    updatedAt: FieldValue.serverTimestamp(),
  };

  // The money, if the round has a stake: private (roster and organizers), one document, rebuilt with the results.
  const money = matchMoney(
    matches.filter((m) => m.result !== null).map((m) => ({ sides: m.sides, segments: m.result!.segments })),
    settings.stakeCents,
  );
  let boardChanged = false;
  const wrote = await db.runTransaction(async (tx) => {
    boardChanged = false;
    const existing = (await tx.get(standingsRef)).data();
    const moneyExisting = await tx.get(moneyRef);
    usage.read(2);
    if (existing && existing.version === MATCH_VERSION && num(existing.basisMs) !== null && existing.basisMs >= data.basisMs) return false;
    tx.set(standingsRef, doc);
    usage.wrote();
    if (settings.stakeCents > 0) {
      tx.set(moneyRef, { version: MATCH_VERSION, stakeCents: settings.stakeCents, nets: money.nets, settledParts: money.settledParts, final: data.round.status === ENDED, updatedAt: FieldValue.serverTimestamp() });
      usage.wrote();
      boardChanged = true;
    } else if (moneyExisting.exists) {
      tx.delete(moneyRef);
      usage.wrote();
      boardChanged = true;
    }
    return true;
  });
  if (wrote && boardChanged) await refreshSkinsBoardSafely(db, tournamentId, usage);
  return wrote;
}
