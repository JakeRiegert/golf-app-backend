import { DocumentData, DocumentReference, FieldValue, Firestore, Query, Transaction } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { HttpsError } from 'firebase-functions/v2/https';
import { assertNoSideFormat } from './sideBoard';

import { logActivity } from './activity';
import { assertAdmin, isAdminOf, readActiveTournament, requireId, requireTournamentId } from './authz';
import { getDb } from './firestore';
import { buildHoleTable, playingHandicap, resolveTee } from './golfRules';
import { MAX_SKINS_ENTRY } from './limits';
import { Course, parForTable, playRange, RatingTable } from './roundRules';
import {
  computeSkins,
  EntryPot,
  resolveEntrant,
  SkinsAnswer,
  SkinsCompetitor,
  SkinsEntrant,
  SkinsOutcome,
  SkinsSettings,
  splitEntryPot,
} from './skinsRules';
import { refreshSkinsBoardSafely } from './skinsBoard';
import { refreshSkinsRecap } from './skinsRecap';
import { callable, UsageTracker } from './usage';

// Field skins (docs/skins-design.md). One pot per round.
//   rounds/{rid}.skins                 { enabled, participation, unanswered, scoring, grossBreaksTie, carryOver }   (spectators can read)
//   rounds/{rid}/private/skins         { entryCents }              the money: roster and admins only
//   rounds/{rid}/skinsEntries/{uid}    that player's in or out, with its history
//   rounds/{rid}/skins/field           who won each hole           same audience as the leaderboard
//   rounds/{rid}/skins/fieldMoney      pot, who is in, balances    roster and admins only
// A tournament can also hold a plan for the whole event (skinsPlan.ts): rounds created later copy it, and setting it applies it to
// every round that has not started. The skins recap of a finished round is written beside the stroke-play recap (skinsRecap.ts).
// Entries and rules are fixed once play starts: the round keeps `skinsLockAt` (when), `skinsIndexes` (everyone's
// handicap index at that moment) and `skinsField` (who was there to be asked). Written only by functions; the two
// results documents are rebuilt after every change that moves the numbers (see recomputeStandings).

export const SKINS_VERSION = 1;
const MAX_ANSWER_HISTORY = 20;
const SCHEDULED = 'scheduled';
const ENDED = 'finalized';
const CANCELLED = 'cancelled';

export interface RoundSkins extends SkinsSettings {
  enabled: boolean;
}

export const SKINS_OFF: RoundSkins = { enabled: false, participation: 'choose', unanswered: 'out', scoring: 'net', grossBreaksTie: false, carryOver: false };

// The settings stored on a round, tolerating a round written before skins existed.
export function skinsSettingsOf(round: DocumentData | undefined): RoundSkins {
  const raw = (round?.skins ?? {}) as Partial<RoundSkins>;
  if (raw.enabled !== true || (raw.participation !== 'everyone' && raw.participation !== 'choose')) return SKINS_OFF;
  const scoring = raw.scoring === 'gross' ? 'gross' : 'net';
  return {
    enabled: true,
    participation: raw.participation,
    unanswered: raw.unanswered === 'in' ? 'in' : 'out',
    scoring,
    // The tie switches start off, and a round written before they existed has neither. Low gross only means something net.
    grossBreaksTie: scoring === 'net' && raw.grossBreaksTie === true,
    carryOver: raw.carryOver === true,
  };
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export const answersOf = (data: DocumentData | undefined): SkinsAnswer[] => ((data?.answers ?? []) as SkinsAnswer[]).slice();

// ---- reading a round's skins --------------------------------------------------------------------------------

export interface FrozenHandicap {
  playing: number | null;
  teeId: string | null;
  table: RatingTable | null;
}

export interface SkinsData {
  round: DocumentData;
  entryCents: number;
  cards: Map<string, DocumentData>;
  answers: Map<string, SkinsAnswer[]>;
  picks: Map<string, DocumentData>;
  grouped: Set<string>;
  // Each group's players: who was out on the course together.
  groups: string[][];
  roster: Map<string, DocumentData>;
  // The handicaps already fixed by an earlier build (the stored money document).
  frozen: Record<string, FrozenHandicap>;
  // The newest input read, so an older run never overwrites a newer result.
  basisMs: number;
}

// Inside a transaction every read must go through it; the rebuild reads directly.
export async function readSkinsData(
  tx: Transaction | null,
  tournamentRef: DocumentReference,
  roundRef: DocumentReference,
  usage: UsageTracker,
): Promise<SkinsData | null> {
  const doc = async (ref: DocumentReference) => (tx ? tx.get(ref) : ref.get());
  const query = async (q: Query) => (tx ? tx.get(q) : q.get());
  const [roundSnap, configSnap, moneySnap, cards, entries, picks, groups, roster] = await Promise.all([
    doc(roundRef),
    doc(roundRef.collection('private').doc('skins')),
    doc(roundRef.collection('skins').doc('fieldMoney')),
    query(roundRef.collection('cards')),
    query(roundRef.collection('skinsEntries')),
    query(roundRef.collection('roundPlayers')),
    query(roundRef.collection('groups')),
    query(tournamentRef.collection('players')),
  ]);
  usage.read(3 + cards.size + entries.size + picks.size + groups.size + roster.size);
  const round = roundSnap.data();
  if (!round) return null;
  let basisMs = roundSnap.updateTime?.toMillis() ?? 0;
  for (const snap of [...cards.docs, ...entries.docs, ...picks.docs, ...groups.docs, ...roster.docs]) {
    basisMs = Math.max(basisMs, snap.updateTime.toMillis());
  }
  const grouped = new Set<string>();
  for (const g of groups.docs) for (const id of (g.data().playerIds ?? []) as string[]) grouped.add(id);
  return {
    round,
    entryCents: num(configSnap.data()?.entryCents) ?? 0,
    cards: new Map(cards.docs.map((d) => [d.id, d.data()])),
    answers: new Map(entries.docs.map((d) => [d.id, answersOf(d.data())])),
    picks: new Map(picks.docs.map((d) => [d.id, d.data()])),
    grouped,
    groups: groups.docs.map((g) => (g.data().playerIds ?? []) as string[]),
    roster: new Map(roster.docs.map((d) => [d.id, d.data()])),
    frozen: (moneySnap.data()?.handicaps ?? {}) as Record<string, FrozenHandicap>,
    basisMs,
  };
}

// ---- working it out ------------------------------------------------------------------------------------------

export interface SkinsEvaluation {
  status: 'provisional' | 'final' | 'cancelled';
  outcome: SkinsOutcome;
  pot: EntryPot;
  entrants: Record<string, SkinsEntrant & { counted: boolean }>;
  handicaps: Record<string, FrozenHandicap>;
}

function cardHoles(card: DocumentData | undefined): Map<number, { strokes: number; kind: 'played' | 'pickup' }> {
  const out = new Map<number, { strokes: number; kind: 'played' | 'pickup' }>();
  for (const [key, value] of Object.entries((card?.holes ?? {}) as Record<string, { strokes?: unknown; kind?: unknown }>)) {
    const strokes = num(value?.strokes);
    if (Number.isInteger(Number(key)) && strokes !== null) out.set(Number(key), { strokes, kind: value.kind === 'pickup' ? 'pickup' : 'played' });
  }
  return out;
}

// Holes a whole group never got to play (dark, weather). They give nobody a skin, because that group paid for a chance
// at them. One player leaving early is different: their group still played on. Only groups with someone who has money
// in count, and only once the group is not coming back: the round has ended, or all of them are marked incomplete or
// withdrawn. The app cannot tell why a whole group stopped.
function holesCutShort(data: SkinsData, holesInPlay: number[], inThePot: Set<string>, ended: boolean): Set<number> {
  const incomplete = (data.round.incomplete ?? {}) as Record<string, unknown>;
  const cut = new Set<number>();
  for (const members of data.groups) {
    if (!members.some((id) => inThePot.has(id))) continue;
    const gone = (id: string) => incomplete[id] !== undefined || data.roster.get(id)?.withdrawn === true;
    if (!ended && !members.every(gone)) continue;
    const played = new Set(members.flatMap((id) => [...cardHoles(data.cards.get(id)).keys()]));
    for (const hole of holesInPlay) if (!played.has(hole)) cut.add(hole);
  }
  return cut;
}

// Everything one game needs. The field game and a group's game both go through this: they differ only in who the
// candidates are, who is waited for, and which holes are void.
export interface GameInput {
  round: DocumentData;
  settings: SkinsSettings;
  entryCents: number;
  answers: Map<string, SkinsAnswer[]>;
  cards: Map<string, DocumentData>;
  picks: Map<string, DocumentData>;
  roster: Map<string, DocumentData>;
  // The handicaps already fixed by an earlier build.
  frozen: Record<string, FrozenHandicap>;
  lockAtMs: number | null;
  // Who was there to be asked when play started: they have no handicap if the start did not record one, and the
  // default for an unanswered player applies to them.
  fieldAtStart: Set<string>;
  // Everyone who might be in this game.
  candidates: Iterable<string>;
  // Whether a player who is in is playing this game (so it waits for their scores).
  isPlaying: (playerId: string, hasScore: boolean) => boolean;
  // Holes part of the field never got to play (the field game only).
  cutShortHoles?: (inThePot: Set<string>, holesInPlay: number[], ended: boolean) => Set<number>;
}

export function evaluateGame(g: GameInput): SkinsEvaluation {
  const { round, settings } = g;
  const course = (round.course ?? null) as Course | null;
  const range = playRange(round.firstHole, round.holesPlanned);
  const skipped = new Set<number>((round.skippedHoles ?? []) as number[]);
  const holesInPlay: number[] = [];
  for (let h = range.first; h <= range.last; h++) if (!skipped.has(h)) holesInPlay.push(h);

  const indexes = (round.skinsIndexes ?? {}) as Record<string, number>;
  const incomplete = (round.incomplete ?? {}) as Record<string, unknown>;
  const ended = round.status === ENDED;
  const cancelled = round.status === CANCELLED;

  const entrants: SkinsEvaluation['entrants'] = {};
  const handicaps: Record<string, FrozenHandicap> = {};
  const competitors: SkinsCompetitor[] = [];
  const counted: string[] = [];

  for (const playerId of [...new Set(g.candidates)].sort()) {
    const scores = cardHoles(g.cards.get(playerId));
    const entrant = resolveEntrant({
      settings,
      answers: g.answers.get(playerId) ?? [],
      lockAtMs: g.lockAtMs,
      inFieldAtStart: g.fieldAtStart.has(playerId),
    });
    const hasScore = scores.size > 0;
    entrants[playerId] = { ...entrant, counted: entrant.in && hasScore };
    if (!entrant.in) continue;
    // Waited for: anyone playing this game.
    if (!g.isPlaying(playerId, hasScore)) continue;
    if (hasScore) counted.push(playerId);

    // The handicap is the one from the start of the round, and the tee is fixed by the player's first score.
    let handicap = g.frozen[playerId];
    if (!handicap) {
      const pick = g.picks.get(playerId);
      const index = num(indexes[playerId]) ?? (g.fieldAtStart.has(playerId) ? null : num(g.roster.get(playerId)?.handicap));
      handicap = { playing: null, teeId: null, table: null };
      if (course) {
        const resolved = resolveTee(course, pick ? { teeId: pick.teeId ?? null, table: pick.table ?? null } : null, round.defaultTeeId ?? null);
        const par = holesInPlay.reduce((sum, h) => sum + (parForTable(course, h, resolved.table) ?? 0), 0);
        handicap = {
          playing: index === null ? null : playingHandicap(index, resolved.pair, par, round.holesPlanned),
          teeId: resolved.tee?.id ?? null,
          table: resolved.table,
        };
      }
    }
    if (hasScore) handicaps[playerId] = handicap;

    const holes = course ? buildHoleTable(course, handicap.table, handicap.playing, holesInPlay, scores) : [];
    competitors.push({
      id: playerId,
      scores: new Map(holes.map((h) => [h.hole, { gross: h.strokes, net: h.net, pickup: h.kind === 'pickup' }])),
      stillPlaying: g.roster.get(playerId)?.withdrawn !== true && incomplete[playerId] === undefined,
    });
  }

  const cutShortHoles = g.cutShortHoles ? g.cutShortHoles(new Set(counted), holesInPlay, ended) : new Set<number>();
  const outcome = computeSkins({
    holesInPlay,
    competitors,
    scoring: settings.scoring,
    grossBreaksTie: settings.grossBreaksTie,
    carryOver: settings.carryOver,
    ended: ended || cancelled,
    cutShortHoles,
  });
  const pot = splitEntryPot({ entryCents: g.entryCents, playerIds: counted, winners: outcome.winners, refund: cancelled });
  return { status: cancelled ? 'cancelled' : ended ? 'final' : 'provisional', outcome, pot, entrants, handicaps };
}

export function evaluateSkins(data: SkinsData): SkinsEvaluation {
  const { round } = data;
  const fieldAtStart = new Set<string>((round.skinsField ?? []) as string[]);
  return evaluateGame({
    round,
    settings: skinsSettingsOf(round),
    entryCents: data.entryCents,
    answers: data.answers,
    cards: data.cards,
    picks: data.picks,
    roster: data.roster,
    frozen: data.frozen,
    lockAtMs: num(round.skinsLockAt),
    fieldAtStart,
    candidates: [...fieldAtStart, ...data.grouped, ...data.cards.keys(), ...data.answers.keys()],
    // Anyone playing this round: in a group, or holding a card. Without groups, whoever was asked.
    isPlaying: (id, hasScore) => hasScore || data.grouped.has(id) || (data.grouped.size === 0 && fieldAtStart.has(id)),
    cutShortHoles: (inThePot, holesInPlay, ended) => holesCutShort(data, holesInPlay, inThePot, ended),
  });
}

// What a changed card would do to the skins and the money, for the announcement of a correction.
export interface SkinsImpact {
  holes: { hole: number; from: string | null; to: string | null }[];
  // Change in each player's balance, in cents.
  money: Record<string, number>;
}

export function skinsImpact(before: SkinsEvaluation, after: SkinsEvaluation): SkinsImpact | null {
  const holes: SkinsImpact['holes'] = [];
  before.outcome.holes.forEach((hole, i) => {
    const next = after.outcome.holes[i];
    if (next && next.winnerId !== hole.winnerId) holes.push({ hole: hole.hole, from: hole.winnerId, to: next.winnerId });
  });
  const money: Record<string, number> = {};
  for (const id of new Set([...Object.keys(before.pot.balances), ...Object.keys(after.pot.balances)])) {
    const change = (after.pot.balances[id]?.net ?? 0) - (before.pot.balances[id]?.net ?? 0);
    if (change !== 0) money[id] = change;
  }
  return holes.length === 0 && Object.keys(money).length === 0 ? null : { holes, money };
}

// The results are derived data: a failure here must not fail the score or the change that triggered it. It is logged
// as an error (so it reaches error reporting) and the next change rebuilds them.
export async function refreshSkinsSafely(db: Firestore, tournamentId: string, roundId: string, usage: UsageTracker): Promise<void> {
  try {
    if (await refreshSkins(db, tournamentId, roundId, usage)) {
      await refreshSkinsBoardSafely(db, tournamentId, usage);
      await refreshSkinsRecap(db, tournamentId, roundId, usage);
    }
  } catch (error) {
    logger.error('skins_failed', { event: 'skins_failed', tournamentId, roundId, error: String(error) });
  }
}

// Rebuild the two results documents. Safe to run any number of times.
export async function refreshSkins(db: Firestore, tournamentId: string, roundId: string, usage: UsageTracker): Promise<boolean> {
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const fieldRef = roundRef.collection('skins').doc('field');
  const moneyRef = roundRef.collection('skins').doc('fieldMoney');
  const data = await readSkinsData(null, tournamentRef, roundRef, usage);
  if (!data || !skinsSettingsOf(data.round).enabled || data.round.status === SCHEDULED || !data.round.course) return false;

  return db.runTransaction(async (tx) => {
    const existing = (await tx.get(moneyRef)).data();
    usage.read();
    if (existing && existing.version === SKINS_VERSION && num(existing.basisMs) !== null && existing.basisMs >= data.basisMs) return false;
    // Handicaps fixed by a run that finished while this one was reading win.
    const result = evaluateSkins({ ...data, frozen: { ...data.frozen, ...((existing?.handicaps ?? {}) as Record<string, FrozenHandicap>) } });
    const stamp = { game: 'field', version: SKINS_VERSION, status: result.status, basisMs: data.basisMs, updatedAt: FieldValue.serverTimestamp() };
    tx.set(fieldRef, {
      ...stamp,
      scoring: skinsSettingsOf(data.round).scoring,
      grossBreaksTie: skinsSettingsOf(data.round).grossBreaksTie,
      carryOver: skinsSettingsOf(data.round).carryOver,
      carryOut: result.outcome.carryOut,
      holes: result.outcome.holes,
      won: result.outcome.won,
      totalSkins: result.outcome.totalSkins,
    });
    tx.set(moneyRef, {
      ...stamp,
      entryCents: data.entryCents,
      potCents: result.pot.potCents,
      perSkinCents: result.pot.perSkinCents,
      entrants: result.entrants,
      balances: result.pot.balances,
      handicaps: { ...((existing?.handicaps ?? {}) as Record<string, FrozenHandicap>), ...result.handicaps },
    });
    usage.wrote(2);
    return true;
  });
}

// ---- when play starts ----------------------------------------------------------------------------------------

// Called while a round is starting (planRoundStart), before the transaction's writes. Returns what to put on the
// round and writes the organizer's Start-screen answers. With `requireAll` (the Start button) a "players choose"
// round cannot start while someone has not answered.
export async function planSkinsStart(
  tx: Transaction,
  tournamentRef: DocumentReference,
  roundRef: DocumentReference,
  round: DocumentData,
  eligible: Map<string, number | null>,
  options: { requireAll: boolean; answers?: Record<string, boolean> },
  usage: UsageTracker,
): Promise<{ apply: (actorId: string, lockAtMs: number) => Record<string, unknown> }> {
  const settings = skinsSettingsOf(round);
  if (!settings.enabled) {
    // No field skins, but a group may still play its own game (groupSkins.ts): everyone's handicap is fixed now all the same.
    const fixed: Record<string, number> = {};
    for (const [id, handicap] of eligible) if (handicap !== null) fixed[id] = handicap;
    return { apply: () => ({ skinsIndexes: fixed, skinsRoster: [...eligible.keys()].sort() }) };
  }
  const [groups, entries] = await Promise.all([tx.get(roundRef.collection('groups')), tx.get(roundRef.collection('skinsEntries'))]);
  usage.read(groups.size + entries.size);
  const grouped = new Set<string>();
  for (const g of groups.docs) for (const id of (g.data().playerIds ?? []) as string[]) grouped.add(id);
  // The field: everyone in a group for this round, or the whole roster when no groups were made.
  const field = [...eligible.keys()].filter((id) => grouped.size === 0 || grouped.has(id)).sort();
  const existing = new Map(entries.docs.map((d) => [d.id, answersOf(d.data())]));

  const given = settings.participation === 'choose' ? (options.answers ?? {}) : {};
  for (const id of Object.keys(given)) {
    if (!eligible.has(id)) throw new HttpsError('invalid-argument', 'skinsAnswers names a player who is not in this tournament');
  }
  if (options.requireAll && settings.participation === 'choose') {
    const unanswered = field.filter((id) => (existing.get(id)?.length ?? 0) === 0 && given[id] === undefined);
    if (unanswered.length > 0) {
      throw new HttpsError(
        'failed-precondition',
        `${unanswered.length} ${unanswered.length === 1 ? 'player has' : 'players have'} not answered for skins. Answer for them to start the round.`,
        { skinsUnanswered: unanswered },
      );
    }
  }
  const indexes: Record<string, number> = {};
  for (const [id, handicap] of eligible) if (handicap !== null) indexes[id] = handicap;

  return {
    apply(actorId: string, lockAtMs: number) {
      for (const [playerId, value] of Object.entries(given)) {
        const answers = [...(existing.get(playerId) ?? []), { in: value, by: actorId, byAdmin: true, atMs: lockAtMs }];
        tx.set(roundRef.collection('skinsEntries').doc(playerId), entryDoc(playerId, answers));
        usage.wrote();
      }
      // A round started by a score typed a while ago: answers given since then no longer count, and each is told.
      const voided = voidedAnswers(settings, existing, new Set(field), Date.now(), lockAtMs).filter((p) => given[p.playerId] === undefined);
      logVoided(tx, tournamentRef, roundRef.id, round, voided, actorId, usage);
      return { skinsLockAt: lockAtMs, skinsIndexes: indexes, skinsField: field, skinsRoster: [...eligible.keys()].sort() };
    },
  };
}

export function entryDoc(playerId: string, answers: SkinsAnswer[]) {
  const last = answers[answers.length - 1];
  return {
    playerId,
    in: last.in,
    byAdmin: last.byAdmin,
    answers: answers.slice(-MAX_ANSWER_HISTORY),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

// Whose in or out differs when the lock is at `to` instead of `from`.
export function voidedAnswers(
  settings: SkinsSettings,
  entries: Map<string, SkinsAnswer[]>,
  field: Set<string>,
  from: number,
  to: number,
): { playerId: string; in: boolean }[] {
  return [...entries].flatMap(([playerId, answers]) => {
    const inFieldAtStart = field.has(playerId);
    const was = resolveEntrant({ settings, answers, lockAtMs: from, inFieldAtStart });
    const now = resolveEntrant({ settings, answers, lockAtMs: to, inFieldAtStart });
    return was.in === now.in ? [] : [{ playerId, in: now.in }];
  });
}

export function logVoided(
  tx: Transaction,
  tournamentRef: DocumentReference,
  roundId: string,
  round: DocumentData,
  players: { playerId: string; in: boolean }[],
  actorId: string,
  usage: UsageTracker,
): void {
  for (const player of players) {
    logActivity(tx, tournamentRef, usage, {
      type: 'skins_answer_voided',
      actorId,
      level: 'affected',
      targetPlayerId: player.playerId,
      data: { roundId, number: round.number ?? null, in: player.in },
    });
  }
}

// A score typed before the lock that only now arrives moves the lock back: a player's changes made after it no
// longer count, and each affected player is told. Reads first; apply() writes.
export async function planEarlierLock(
  tx: Transaction,
  tournamentRef: DocumentReference,
  roundRef: DocumentReference,
  round: DocumentData,
  lockAtMs: number,
  usage: UsageTracker,
): Promise<{ apply: (actorId: string) => void } | null> {
  const settings = skinsSettingsOf(round);
  const current = num(round.skinsLockAt);
  if (!settings.enabled || current === null || lockAtMs >= current) return null;
  const entries = await tx.get(roundRef.collection('skinsEntries'));
  usage.read(entries.size);
  const field = new Set<string>((round.skinsField ?? []) as string[]);
  const changed = voidedAnswers(settings, new Map(entries.docs.map((d) => [d.id, answersOf(d.data())])), field, current, lockAtMs);
  return {
    apply(actorId: string) {
      tx.update(roundRef, { skinsLockAt: lockAtMs, updatedAt: FieldValue.serverTimestamp() });
      usage.wrote();
      logVoided(tx, tournamentRef, roundRef.id, round, changed, actorId, usage);
    },
  };
}

// ---- the organizer's settings --------------------------------------------------------------------------------

export interface SetRoundSkinsInput {
  tournamentId?: unknown;
  roundId?: unknown;
  enabled?: unknown;
  participation?: unknown;
  unanswered?: unknown;
  scoring?: unknown;
  // The two tie switches (both off unless given). Low gross only applies to a net game.
  grossBreaksTie?: unknown;
  carryOver?: unknown;
  // The entry per player, in dollars (up to two decimals).
  entry?: unknown;
  // The organizer's "I understand" for "players choose".
  acknowledged?: unknown;
}

export interface RoundSkinsView extends RoundSkins {
  roundId: string;
  entry: number | null;
  answersCleared: number;
}

export function oneOf<T extends string>(name: string, value: unknown, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new HttpsError('invalid-argument', `${name} must be ${allowed.map((a) => `'${a}'`).join(' or ')}`);
  }
  return value as T;
}

export function flag(name: string, value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new HttpsError('invalid-argument', `${name} must be true or false`);
  return value;
}

export function cleanEntry(value: unknown): number {
  const cents = typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) : NaN;
  if (!(cents >= 1 && cents <= MAX_SKINS_ENTRY * 100) || Math.abs(cents - (value as number) * 100) > 1e-6) {
    throw new HttpsError('invalid-argument', `entry must be an amount from 0.01 to ${MAX_SKINS_ENTRY}, with at most two decimals`);
  }
  return cents;
}

// Admin: turn a round's field skins on or off and set its terms, until the round starts. Changing what a player
// agreed to (the entry, net or gross, how ties are settled, or how players get in) clears everyone's answer, so they
// confirm again.
export async function setRoundSkins(
  db: Firestore,
  uid: string,
  input: SetRoundSkinsInput,
  usage: UsageTracker,
  // `quiet`: the caller (the event-wide plan) announces the change once itself; `boardLater`: it also refreshes the board once.
  options: { quiet?: boolean; boardLater?: boolean } = {},
): Promise<RoundSkinsView> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  if (typeof input.enabled !== 'boolean') throw new HttpsError('invalid-argument', 'enabled must be true or false');
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const configRef = roundRef.collection('private').doc('skins');

  let changed = false;
  const view = await db.runTransaction(async (tx) => {
    changed = false;
    await assertAdmin(tx, tournamentRef, uid, usage);
    const [roundSnap, configSnap, entries] = await Promise.all([
      tx.get(roundRef),
      tx.get(configRef),
      tx.get(roundRef.collection('skinsEntries')),
    ]);
    usage.read(2 + entries.size);
    const round = roundSnap.data();
    if (!round) throw new HttpsError('not-found', 'Round not found in this tournament');
    if (round.status !== SCHEDULED) {
      throw new HttpsError('failed-precondition', 'Skins are fixed once a round starts, so they can no longer be changed');
    }
    if (input.enabled) assertNoSideFormat(round, 'skins');
    const before = skinsSettingsOf(round);
    const beforeCents = num(configSnap.data()?.entryCents);
    const base = before.enabled ? before : { ...SKINS_OFF, scoring: (round.scoring?.handicapMode === 'gross' ? 'gross' : 'net') as 'net' | 'gross' };

    let next: RoundSkins = SKINS_OFF;
    let cents: number | null = null;
    if (input.enabled) {
      next = {
        enabled: true,
        participation: oneOf('participation', input.participation, ['everyone', 'choose'] as const, base.participation),
        unanswered: oneOf('unanswered', input.unanswered, ['out', 'in'] as const, base.unanswered),
        scoring: oneOf('scoring', input.scoring, ['net', 'gross'] as const, base.scoring),
        grossBreaksTie: false,
        carryOver: flag('carryOver', input.carryOver, base.carryOver),
      };
      // Low gross breaks a tie on the net score, so it only exists in a net game.
      next.grossBreaksTie = next.scoring === 'net' && flag('grossBreaksTie', input.grossBreaksTie, base.grossBreaksTie);
      cents = input.entry === undefined && before.enabled ? beforeCents : cleanEntry(input.entry);
      const newlyChoose = next.participation === 'choose' && !(before.enabled && before.participation === 'choose');
      if (newlyChoose && input.acknowledged !== true) {
        throw new HttpsError(
          'failed-precondition',
          'Confirm that you understand: players must answer in or out before the round starts, and nobody can change after.',
        );
      }
    }

    const termsChanged =
      before.enabled !== next.enabled ||
      before.participation !== next.participation ||
      before.scoring !== next.scoring ||
      before.grossBreaksTie !== next.grossBreaksTie ||
      before.carryOver !== next.carryOver ||
      beforeCents !== cents;
    const unchanged = !termsChanged && before.unanswered === next.unanswered;
    const view: RoundSkinsView = {
      roundId,
      ...next,
      entry: cents === null ? null : cents / 100,
      answersCleared: 0,
    };
    if (unchanged || (!before.enabled && !next.enabled)) return view;

    changed = true;
    tx.update(roundRef, { skins: next, updatedAt: FieldValue.serverTimestamp() });
    if (cents === null) tx.delete(configRef);
    else tx.set(configRef, { entryCents: cents, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote(2);
    if (termsChanged) {
      for (const entry of entries.docs) tx.delete(entry.ref);
      usage.wrote(entries.size);
      view.answersCleared = entries.size;
    }
    // Money is involved, so everyone on the trip hears about it (spectators do not see the feed).
    if (!options.quiet) logActivity(tx, tournamentRef, usage, {
      type: 'skins_settings_changed',
      actorId: uid,
      level: 'all',
      data: {
        roundId,
        number: round.number ?? null,
        ...next,
        entry: view.entry,
        previousEntry: beforeCents === null ? null : beforeCents / 100,
        answersCleared: view.answersCleared,
      },
    });
    return view;
  });
  // A round with skins is one more to wait for before the tournament can be settled.
  if (changed && !options.boardLater) await refreshSkinsBoardSafely(db, tournamentId, usage);
  return view;
}

// ---- in or out ---------------------------------------------------------------------------------------------

export interface SetSkinsEntryInput {
  tournamentId?: unknown;
  roundId?: unknown;
  // Admins only: whose answer. Default: your own.
  playerId?: unknown;
  in?: unknown;
  // Your own answer only: give the same answer on every other round that has not started and where players choose.
  allRounds?: unknown;
}

export interface SkinsEntryView {
  roundId: string;
  playerId: string;
  in: boolean;
  byAdmin: boolean;
  // Only with allRounds: the numbers of the other rounds that took the answer.
  alsoRounds?: number[];
}

export async function setSkinsEntry(
  db: Firestore,
  uid: string,
  input: SetSkinsEntryInput,
  usage: UsageTracker,
  nowMs: () => number = Date.now,
): Promise<SkinsEntryView> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  const playerId = input.playerId === undefined ? uid : requireId('playerId', input.playerId);
  if (typeof input.in !== 'boolean') throw new HttpsError('invalid-argument', 'in must be true or false');
  if (input.allRounds !== undefined && typeof input.allRounds !== 'boolean') throw new HttpsError('invalid-argument', 'allRounds must be true or false');
  const allRounds = input.allRounds === true;
  if (allRounds && playerId !== uid) throw new HttpsError('invalid-argument', 'The same answer for every round is for your own answer only');
  const value = input.in;
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const entryRef = roundRef.collection('skinsEntries').doc(playerId);

  return db.runTransaction(async (tx) => {
    const tournament = await readActiveTournament(tx, tournamentRef, usage);
    const forOther = playerId !== uid;
    if (forOther && !isAdminOf(tournament, uid)) {
      throw new HttpsError('permission-denied', "Only the organizer or co-admin can answer for someone else");
    }
    const [roundSnap, member, entrySnap] = await Promise.all([
      tx.get(roundRef),
      tx.get(tournamentRef.collection('players').doc(playerId)),
      tx.get(entryRef),
    ]);
    usage.read(3);
    const round = roundSnap.data();
    if (!round) throw new HttpsError('not-found', 'Round not found in this tournament');
    if (!member.exists || member.data()?.withdrawn === true) {
      throw new HttpsError(forOther ? 'not-found' : 'permission-denied', 'That player is not playing in this tournament');
    }
    const settings = skinsSettingsOf(round);
    if (!settings.enabled) throw new HttpsError('failed-precondition', 'Skins are not on for this round');
    if (settings.participation === 'everyone') {
      throw new HttpsError('failed-precondition', 'Everyone is in for this round, so there is nothing to choose');
    }
    if (round.status !== SCHEDULED) {
      throw new HttpsError('failed-precondition', 'Skins entries locked when the round started. Nobody can opt in or out now.');
    }
    const history = answersOf(entrySnap.data());
    const last = history[history.length - 1];
    if (!forOther && last?.byAdmin) {
      throw new HttpsError('failed-precondition', 'The organizer answered for you. Ask them to change it.');
    }
    const same = last !== undefined && last.in === value && last.byAdmin === forOther;
    // Every other round still to be played where players choose (reads first, writes after).
    const others = allRounds ? await otherChooseRounds(tx, roundRef, uid, value, usage) : [];
    const atMs = nowMs();
    for (const other of others) {
      tx.set(other.ref, entryDoc(uid, [...other.history, { in: value, by: uid, byAdmin: false, atMs }]));
      usage.wrote();
    }
    const also = allRounds ? { alsoRounds: others.map((o) => o.number) } : {};
    if (same) return { roundId, playerId, in: value, byAdmin: forOther, ...also };
    tx.set(entryRef, entryDoc(playerId, [...history, { in: value, by: uid, byAdmin: forOther, atMs }]));
    usage.wrote();
    if (forOther) {
      logActivity(tx, tournamentRef, usage, {
        type: 'skins_entry_set',
        actorId: uid,
        level: 'affected',
        targetPlayerId: playerId,
        data: { roundId, number: round.number ?? null, in: value },
      });
    }
    return { roundId, playerId, in: value, byAdmin: forOther, ...also };
  });
}

// The player's entry on every other round that has not started and where players choose, minus the ones that already
// say the same and the ones the organizer answered (that answer is final in the app).
async function otherChooseRounds(
  tx: Transaction,
  roundRef: DocumentReference,
  uid: string,
  value: boolean,
  usage: UsageTracker,
): Promise<{ ref: DocumentReference; number: number; history: SkinsAnswer[] }[]> {
  const rounds = await tx.get(roundRef.parent);
  usage.read(rounds.size);
  const open = rounds.docs.filter((d) => {
    if (d.id === roundRef.id || d.data().status !== SCHEDULED) return false;
    const skins = skinsSettingsOf(d.data());
    return skins.enabled && skins.participation === 'choose';
  });
  const entries = await Promise.all(open.map((d) => tx.get(d.ref.collection('skinsEntries').doc(uid))));
  usage.read(entries.length);
  const out: { ref: DocumentReference; number: number; history: SkinsAnswer[] }[] = [];
  open.forEach((d, i) => {
    const history = answersOf(entries[i].data());
    const last = history[history.length - 1];
    if (last?.byAdmin || (last && last.in === value)) return;
    out.push({ ref: entries[i].ref, number: (d.data().number as number) ?? 0, history });
  });
  return out.sort((a, b) => a.number - b.number);
}

export const setRoundSkinsCallable = callable<SetRoundSkinsInput, RoundSkinsView>('setRoundSkins', async (request, usage, uid) =>
  setRoundSkins(getDb(), uid, request.data ?? {}, usage),
);

export const setSkinsEntryCallable = callable<SetSkinsEntryInput, SkinsEntryView>('setSkinsEntry', async (request, usage, uid) =>
  setSkinsEntry(getDb(), uid, request.data ?? {}, usage),
);
