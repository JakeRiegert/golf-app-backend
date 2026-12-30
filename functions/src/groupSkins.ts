import { DocumentData, DocumentReference, FieldValue, Firestore, Transaction } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { HttpsError } from 'firebase-functions/v2/https';
import { assertNoSideFormat } from './sideBoard';

import { logActivity } from './activity';
import { isAdminOf, readActiveTournament, requireId, requireTournamentId } from './authz';
import { getDb } from './firestore';
import {
  answersOf,
  cleanEntry,
  entryDoc,
  evaluateGame,
  flag,
  FrozenHandicap,
  logVoided,
  oneOf,
  readSkinsData,
  SkinsData,
  SkinsEvaluation,
  SkinsImpact,
  skinsImpact,
  skinsSettingsOf,
  voidedAnswers,
} from './skins';
import { refreshSkinsBoardSafely } from './skinsBoard';
import { resolveEntrant, SkinsAnswer, SkinsScoring, SkinsSettings } from './skinsRules';
import { callable, UsageTracker } from './usage';

// Group skins (docs/skins-design.md): a side game inside one playing group, informal and separate from the field game.
//   rounds/{rid}.hasGroupSkins                      true once any group has set one up (the score path skips rounds without)
//   rounds/{rid}/groupSkins/{gid}                   the terms and the entry, `lockAtMs` and `members` once the group has teed off
//   rounds/{rid}/groupSkins/{gid}/entries/{uid}     that player's in or out, with its history (same shape as a field entry)
//   rounds/{rid}/groupSkinsResults/{gid}            who won each hole, the pot and the balances, rebuilt after every change
// Everything here is for roster members and admins only (spectators never see a group's game). Written only by functions.
// Anyone in the group sets the terms and answers for themselves; the organizer can do either for the group. Players
// always choose (nobody is put in) and an unanswered player is out. The game locks when the group's first score was
// typed, belongs to whoever was in at that moment, and needs two of them (otherwise it is called off and nobody owes).

export const GROUP_SKINS_VERSION = 1;
export const GROUP_SKINS_MIN_PLAYERS = 2;
const SCHEDULED = 'scheduled';
const LIVE = 'live';

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// A group game is always "players choose, unanswered are out"; only the three game terms are the group's to set.
export function groupSettings(doc: DocumentData | undefined): SkinsSettings {
  const scoring: SkinsScoring = doc?.scoring === 'gross' ? 'gross' : 'net';
  return {
    participation: 'choose',
    unanswered: 'out',
    scoring,
    grossBreaksTie: scoring === 'net' && doc?.grossBreaksTie === true,
    carryOver: doc?.carryOver === true,
  };
}

// ---- the group's terms ---------------------------------------------------------------------------------------

export interface SetGroupSkinsInput {
  tournamentId?: unknown;
  roundId?: unknown;
  // Which group. Players leave it out (their own group); an organizer must give it.
  groupId?: unknown;
  enabled?: unknown;
  scoring?: unknown;
  grossBreaksTie?: unknown;
  carryOver?: unknown;
  // The entry per player, in dollars (up to two decimals).
  entry?: unknown;
}

export interface GroupSkinsView {
  roundId: string;
  groupId: string;
  enabled: boolean;
  scoring: SkinsScoring;
  grossBreaksTie: boolean;
  carryOver: boolean;
  entry: number | null;
  answersCleared: number;
}

// Where the caller's group is, and whether the caller may act for it: a member of it, or an organizer.
async function findGroup(
  tx: Transaction,
  roundRef: DocumentReference,
  groupId: string | null,
  playerId: string,
  usage: UsageTracker,
): Promise<{ id: string; ref: DocumentReference; playerIds: string[] }> {
  if (groupId !== null) {
    const snap = await tx.get(roundRef.collection('groups').doc(groupId));
    usage.read();
    if (!snap.exists) throw new HttpsError('not-found', 'That group is not in this round');
    return { id: snap.id, ref: snap.ref, playerIds: (snap.data()!.playerIds ?? []) as string[] };
  }
  const found = await tx.get(roundRef.collection('groups').where('playerIds', 'array-contains', playerId).limit(1));
  usage.read(found.size || 1);
  if (found.empty) throw new HttpsError('failed-precondition', 'That player is not in a group for this round');
  const doc = found.docs[0];
  return { id: doc.id, ref: doc.ref, playerIds: (doc.data().playerIds ?? []) as string[] };
}

function assertGroupOpen(round: DocumentData): void {
  if (round.status !== SCHEDULED && round.status !== LIVE) {
    throw new HttpsError('failed-precondition', `This round is ${round.status}, so group skins can no longer be changed`);
  }
}

// Tell each player whose answer was just cleared (everyone but the one who did it), so nobody finds out at the first tee.
function tellAnswersCleared(
  tx: Transaction,
  tournamentRef: DocumentReference,
  usage: UsageTracker,
  actorId: string,
  entries: FirebaseFirestore.QuerySnapshot,
  data: Record<string, unknown>,
): void {
  for (const id of entries.docs.map((d) => d.id).filter((id) => id !== actorId).sort()) {
    logActivity(tx, tournamentRef, usage, { type: 'group_skins_answers_cleared', actorId, level: 'affected', targetPlayerId: id, data });
  }
}

// Anyone in the group (or an organizer): turn the group's game on or off and set its terms, until the group tees off.
// Changing what a player agreed to (the entry, net or gross, how ties are settled) clears everyone's answer, so they
// confirm again. A member who sets the terms is in (they proposed it); an organizer who sets them is not.
export async function setGroupSkins(db: Firestore, uid: string, input: SetGroupSkinsInput, usage: UsageTracker): Promise<GroupSkinsView> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  const wantedGroup = input.groupId === undefined ? null : requireId('groupId', input.groupId);
  if (typeof input.enabled !== 'boolean') throw new HttpsError('invalid-argument', 'enabled must be true or false');
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);

  return db.runTransaction(async (tx) => {
    const tournament = await readActiveTournament(tx, tournamentRef, usage);
    const admin = isAdminOf(tournament, uid);
    const roundSnap = await tx.get(roundRef);
    usage.read();
    const round = roundSnap.data();
    if (!round) throw new HttpsError('not-found', 'Round not found in this tournament');
    assertGroupOpen(round);
    if (input.enabled) assertNoSideFormat(round, 'group skins');
    const group = await findGroup(tx, roundRef, wantedGroup, uid, usage);
    const member = group.playerIds.includes(uid);
    if (!member && !admin) throw new HttpsError('permission-denied', 'Only players in this group, or the organizer, can set up its skins');
    if (member) {
      const player = await tx.get(tournamentRef.collection('players').doc(uid));
      usage.read();
      if (!player.exists || player.data()?.withdrawn === true) throw new HttpsError('permission-denied', 'You are not playing in this tournament');
    }

    const gameRef = roundRef.collection('groupSkins').doc(group.id);
    const [gameSnap, entries, cards] = await Promise.all([
      tx.get(gameRef),
      tx.get(gameRef.collection('entries')),
      group.playerIds.length > 0
        ? tx.getAll(...group.playerIds.map((id) => roundRef.collection('cards').doc(id)))
        : Promise.resolve([] as FirebaseFirestore.DocumentSnapshot[]),
    ]);
    usage.read(1 + entries.size + cards.length);
    const game = gameSnap.data();
    if (num(game?.lockAtMs) !== null || cards.some((c) => Object.keys((c.data()?.holes ?? {}) as object).length > 0)) {
      throw new HttpsError('failed-precondition', 'This group has already started playing, so its skins can no longer be changed.');
    }

    const view: GroupSkinsView = {
      roundId,
      groupId: group.id,
      enabled: false,
      scoring: 'net',
      grossBreaksTie: false,
      carryOver: false,
      entry: null,
      answersCleared: 0,
    };

    if (!input.enabled) {
      if (!gameSnap.exists) return view;
      for (const entry of entries.docs) tx.delete(entry.ref);
      tx.delete(gameRef);
      usage.wrote(1 + entries.size);
      view.answersCleared = entries.size;
      tellAnswersCleared(tx, tournamentRef, usage, uid, entries, { roundId, number: round.number ?? null, groupId: group.id, off: true });
      return view;
    }

    // Starting from the field's choice when there is one, so the group sees the usual terms first.
    const field = skinsSettingsOf(round);
    const fallback: SkinsScoring = field.enabled ? field.scoring : round.scoring?.handicapMode === 'gross' ? 'gross' : 'net';
    const before = gameSnap.exists ? groupSettings(game) : null;
    const base: SkinsSettings = before ?? { ...groupSettings({ scoring: fallback }), grossBreaksTie: field.enabled && field.scoring === 'net' && field.grossBreaksTie, carryOver: field.enabled && field.carryOver };
    const scoring = oneOf('scoring', input.scoring, ['net', 'gross'] as const, base.scoring);
    const next = {
      scoring,
      // Low gross breaks a tie on the net score, so it only exists in a net game.
      grossBreaksTie: scoring === 'net' && flag('grossBreaksTie', input.grossBreaksTie, base.grossBreaksTie),
      carryOver: flag('carryOver', input.carryOver, base.carryOver),
    };
    const beforeCents = num(game?.entryCents);
    const cents = input.entry === undefined && beforeCents !== null ? beforeCents : cleanEntry(input.entry);
    const termsChanged =
      !before || before.scoring !== next.scoring || before.grossBreaksTie !== next.grossBreaksTie || before.carryOver !== next.carryOver || beforeCents !== cents;
    Object.assign(view, { enabled: true, ...next, entry: cents / 100 });

    // Nothing changed for a player who is already in: they stay in, and nobody else's answer moves.
    const now = Date.now();
    if (termsChanged) {
      for (const entry of entries.docs) tx.delete(entry.ref);
      usage.wrote(entries.size);
      view.answersCleared = entries.size;
      tellAnswersCleared(tx, tournamentRef, usage, uid, entries, {
        roundId,
        number: round.number ?? null,
        groupId: group.id,
        off: false,
        scoring: next.scoring,
        grossBreaksTie: next.grossBreaksTie,
        carryOver: next.carryOver,
        entry: cents / 100,
      });
      tx.set(gameRef, {
        groupId: group.id,
        roundId,
        ...next,
        entryCents: cents,
        lockAtMs: null,
        members: null,
        setBy: uid,
        version: GROUP_SKINS_VERSION,
        ...(gameSnap.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
        updatedAt: FieldValue.serverTimestamp(),
      });
      usage.wrote();
    }
    // The player who proposed it is in (the others have to say so).
    if (member && (termsChanged || answersOf(entries.docs.find((e) => e.id === uid)?.data()).length === 0)) {
      const history = termsChanged ? [] : answersOf(entries.docs.find((e) => e.id === uid)?.data());
      tx.set(gameRef.collection('entries').doc(uid), entryDoc(uid, [...history, { in: true, by: uid, byAdmin: false, atMs: now }]));
      usage.wrote();
    }
    if (round.hasGroupSkins !== true) {
      tx.update(roundRef, { hasGroupSkins: true, updatedAt: FieldValue.serverTimestamp() });
      usage.wrote();
    }
    return view;
  });
}

// ---- in or out -----------------------------------------------------------------------------------------------

export interface SetGroupSkinsEntryInput {
  tournamentId?: unknown;
  roundId?: unknown;
  // Which group; leave it out for the answering player's own group.
  groupId?: unknown;
  // Organizers only: whose answer. Default: your own.
  playerId?: unknown;
  in?: unknown;
}

export interface GroupSkinsEntryView {
  roundId: string;
  groupId: string;
  playerId: string;
  in: boolean;
  byAdmin: boolean;
}

export async function setGroupSkinsEntry(
  db: Firestore,
  uid: string,
  input: SetGroupSkinsEntryInput,
  usage: UsageTracker,
  nowMs: () => number = Date.now,
): Promise<GroupSkinsEntryView> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  const wantedGroup = input.groupId === undefined ? null : requireId('groupId', input.groupId);
  const playerId = input.playerId === undefined ? uid : requireId('playerId', input.playerId);
  if (typeof input.in !== 'boolean') throw new HttpsError('invalid-argument', 'in must be true or false');
  const value = input.in;
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);

  return db.runTransaction(async (tx) => {
    const tournament = await readActiveTournament(tx, tournamentRef, usage);
    const forOther = playerId !== uid;
    if (forOther && !isAdminOf(tournament, uid)) {
      throw new HttpsError('permission-denied', 'Only the organizer or co-admin can answer for someone else');
    }
    const roundSnap = await tx.get(roundRef);
    usage.read();
    const round = roundSnap.data();
    if (!round) throw new HttpsError('not-found', 'Round not found in this tournament');
    assertGroupOpen(round);
    const group = await findGroup(tx, roundRef, wantedGroup, playerId, usage);
    if (!group.playerIds.includes(playerId)) {
      throw new HttpsError(forOther ? 'not-found' : 'permission-denied', 'That player is not in this group');
    }
    const gameRef = roundRef.collection('groupSkins').doc(group.id);
    const entryRef = gameRef.collection('entries').doc(playerId);
    const [gameSnap, entrySnap, member] = await Promise.all([tx.get(gameRef), tx.get(entryRef), tx.get(tournamentRef.collection('players').doc(playerId))]);
    usage.read(3);
    if (!gameSnap.exists) throw new HttpsError('failed-precondition', 'This group has not set up skins');
    if (num(gameSnap.data()?.lockAtMs) !== null) {
      throw new HttpsError('failed-precondition', 'This group has started playing. Nobody can opt in or out now.');
    }
    if (!member.exists || member.data()?.withdrawn === true) {
      throw new HttpsError(forOther ? 'not-found' : 'permission-denied', 'That player is not playing in this tournament');
    }
    const history = answersOf(entrySnap.data());
    const last = history[history.length - 1];
    if (!forOther && last?.byAdmin) throw new HttpsError('failed-precondition', 'The organizer answered for you. Ask them to change it.');
    const view: GroupSkinsEntryView = { roundId, groupId: group.id, playerId, in: value, byAdmin: forOther };
    if (last !== undefined && last.in === value && last.byAdmin === forOther) return view;
    tx.set(entryRef, entryDoc(playerId, [...history, { in: value, by: uid, byAdmin: forOther, atMs: nowMs() }]));
    usage.wrote();
    if (forOther) {
      logActivity(tx, tournamentRef, usage, {
        type: 'skins_entry_set',
        actorId: uid,
        level: 'affected',
        targetPlayerId: playerId,
        data: { roundId, number: round.number ?? null, in: value, groupId: group.id },
      });
    }
    return view;
  });
}

// ---- fixing who is in, once the game has locked ---------------------------------------------------------------

export interface FixGroupSkinsLineupInput {
  tournamentId?: unknown;
  roundId?: unknown;
  groupId?: unknown;
  playerId?: unknown;
  in?: unknown;
}

export interface FixGroupSkinsLineupView {
  roundId: string;
  groupId: string;
  playerId: string;
  in: boolean;
  // False when the player already counted that way and nothing was written.
  changed: boolean;
}

// The organizer's override (organizer only, any time until the round ends): put a player in or out of a game that has
// already locked. An organizer's answer always counts whenever it was given, so the whole game is simply worked out again
// from hole 1 with the new line-up (the results rebuild below). Someone who is in the group now but was not at the lock can
// be put in; they join the game's members. Everyone in the game, before or after, is told, and the feed keeps the record.
export async function fixGroupSkinsLineup(
  db: Firestore,
  uid: string,
  input: FixGroupSkinsLineupInput,
  usage: UsageTracker,
  nowMs: () => number = Date.now,
): Promise<FixGroupSkinsLineupView> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  const groupId = requireId('groupId', input.groupId);
  const playerId = requireId('playerId', input.playerId);
  if (typeof input.in !== 'boolean') throw new HttpsError('invalid-argument', 'in must be true or false');
  const value = input.in;
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);

  const view = await db.runTransaction(async (tx) => {
    const tournament = await readActiveTournament(tx, tournamentRef, usage);
    if (!isAdminOf(tournament, uid)) throw new HttpsError('permission-denied', 'Only the organizer or co-admin can fix who is in a group game');
    const roundSnap = await tx.get(roundRef);
    usage.read();
    const round = roundSnap.data();
    if (!round) throw new HttpsError('not-found', 'Round not found in this tournament');
    assertGroupOpen(round);
    const gameRef = roundRef.collection('groupSkins').doc(groupId);
    const [groupSnap, gameSnap, entries, member] = await Promise.all([
      tx.get(roundRef.collection('groups').doc(groupId)),
      tx.get(gameRef),
      tx.get(gameRef.collection('entries')),
      tx.get(tournamentRef.collection('players').doc(playerId)),
    ]);
    usage.read(3 + entries.size);
    if (!groupSnap.exists) throw new HttpsError('not-found', 'That group is not in this round');
    const game = gameSnap.data();
    if (!game) throw new HttpsError('failed-precondition', 'This group has not set up skins');
    const lockAtMs = num(game.lockAtMs);
    if (lockAtMs === null) {
      throw new HttpsError('failed-precondition', 'This group has not started playing yet. Answer for the player in the normal way.');
    }
    const members = ((game.members ?? []) as string[]).slice();
    const inGroupNow = ((groupSnap.data()!.playerIds ?? []) as string[]).includes(playerId);
    if (!members.includes(playerId) && !inGroupNow) throw new HttpsError('not-found', 'That player is not in this group game');
    if (value && (!member.exists || member.data()?.withdrawn === true)) {
      throw new HttpsError('failed-precondition', 'That player is not playing in this tournament, so they cannot be put in');
    }

    const settings = groupSettings(game);
    const history = new Map(entries.docs.map((d) => [d.id, answersOf(d.data())]));
    const standing = (id: string, answers: Map<string, SkinsAnswer[]>) => resolveEntrant({ settings, answers: answers.get(id) ?? [], lockAtMs, inFieldAtStart: true }).in;
    const view: FixGroupSkinsLineupView = { roundId, groupId, playerId, in: value, changed: false };
    if (standing(playerId, history) === value) return view;

    const answer: SkinsAnswer = { in: value, by: uid, byAdmin: true, atMs: nowMs() };
    const after = new Map(history);
    after.set(playerId, [...(history.get(playerId) ?? []), answer]);
    tx.set(gameRef.collection('entries').doc(playerId), entryDoc(playerId, after.get(playerId)!));
    usage.wrote();
    const nextMembers = members.includes(playerId) ? members : [...members, playerId].sort();
    tx.update(gameRef, { ...(nextMembers.length !== members.length ? { members: nextMembers } : {}), updatedAt: FieldValue.serverTimestamp() });
    usage.wrote();
    view.changed = true;

    // Told: everyone who was in the game, everyone who is in it now, and the player themselves. No money in the note.
    const told = new Set<string>([playerId]);
    for (const id of nextMembers) if (standing(id, history) || standing(id, after)) told.add(id);
    for (const id of [...told].sort()) {
      logActivity(tx, tournamentRef, usage, {
        type: 'group_skins_lineup_fixed',
        actorId: uid,
        level: 'affected',
        targetPlayerId: id,
        data: { roundId, number: round.number ?? null, groupId, playerId, in: value },
      });
    }
    return view;
  });
  // The money and the winners are worked out again from hole 1 with the new line-up.
  if (view.changed) await refreshGroupSkinsSafely(db, tournamentId, roundId, usage);
  return view;
}

// ---- the lock ------------------------------------------------------------------------------------------------

// Called for every score that is accepted, before the transaction's writes. The group's first score fixes the lock at
// the time it was typed and who was in the group; a score typed earlier that only arrives now moves the lock back, and a
// player's own answers given after it stop counting (each is told). Rounds with no group game cost nothing.
export async function planGroupSkinsLock(
  tx: Transaction,
  tournamentRef: DocumentReference,
  roundRef: DocumentReference,
  round: DocumentData,
  groupId: string,
  memberIds: string[],
  lockAtMs: number,
  usage: UsageTracker,
): Promise<{ apply: (actorId: string) => void } | null> {
  if (round.hasGroupSkins !== true) return null;
  const gameRef = roundRef.collection('groupSkins').doc(groupId);
  const gameSnap = await tx.get(gameRef);
  usage.read();
  const game = gameSnap.data();
  if (!game) return null;
  const current = num(game.lockAtMs);
  if (current !== null && lockAtMs >= current) return null;
  let voided: { playerId: string; in: boolean }[] = [];
  if (current !== null) {
    const entries = await tx.get(gameRef.collection('entries'));
    usage.read(entries.size);
    voided = voidedAnswers(
      groupSettings(game),
      new Map(entries.docs.map((d) => [d.id, answersOf(d.data())])),
      new Set<string>((game.members ?? []) as string[]),
      current,
      lockAtMs,
    );
  }
  return {
    apply(actorId: string) {
      tx.update(gameRef, {
        lockAtMs,
        ...(current === null ? { members: [...memberIds].sort() } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
      usage.wrote();
      logVoided(tx, tournamentRef, roundRef.id, round, voided, actorId, usage);
    },
  };
}

// ---- the results ---------------------------------------------------------------------------------------------

// Rebuild the results of every group game that has locked. Safe to run any number of times. Returns whether anything
// was written.
export async function refreshGroupSkins(db: Firestore, tournamentId: string, roundId: string, usage: UsageTracker): Promise<boolean> {
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const games = await roundRef.collection('groupSkins').get();
  usage.read(games.size || 1);
  const locked = games.docs.filter((d) => num(d.data().lockAtMs) !== null);
  if (locked.length === 0) return false;
  const data = await readSkinsData(null, tournamentRef, roundRef, usage);
  if (!data || data.round.status === SCHEDULED) return false;

  let wroteAny = false;
  for (const gameDoc of locked) {
    const game = gameDoc.data();
    const entries = await gameDoc.ref.collection('entries').get();
    usage.read(entries.size);
    let basisMs = Math.max(data.basisMs, gameDoc.updateTime.toMillis());
    for (const e of entries.docs) basisMs = Math.max(basisMs, e.updateTime.toMillis());
    const resultRef = roundRef.collection('groupSkinsResults').doc(gameDoc.id);
    const wrote = await db.runTransaction(async (tx) => {
      const existing = (await tx.get(resultRef)).data();
      usage.read();
      if (existing && existing.version === GROUP_SKINS_VERSION && num(existing.basisMs) !== null && existing.basisMs >= basisMs) return false;
      const settings = groupSettings(game);
      const members = ((game.members ?? []) as string[]).slice().sort();
      const entryCents = num(game.entryCents) ?? 0;
      const { result, calledOff } = evaluateGroupGame(
        data,
        game,
        new Map(entries.docs.map((d) => [d.id, answersOf(d.data())])),
        (existing?.handicaps ?? {}) as Record<string, FrozenHandicap>,
      );
      const status = calledOff ? 'calledOff' : result.status;
      tx.set(resultRef, {
        game: 'group',
        groupId: gameDoc.id,
        version: GROUP_SKINS_VERSION,
        status,
        // The round has ended or been cancelled: the amounts are final (the money board waits for this).
        ended: data.round.status === 'finalized' || data.round.status === 'cancelled',
        basisMs,
        lockAtMs: num(game.lockAtMs),
        members,
        scoring: settings.scoring,
        grossBreaksTie: settings.grossBreaksTie,
        carryOver: settings.carryOver,
        entryCents,
        carryOut: calledOff ? 0 : result.outcome.carryOut,
        holes: calledOff ? [] : result.outcome.holes,
        won: calledOff ? {} : result.outcome.won,
        totalSkins: calledOff ? 0 : result.outcome.totalSkins,
        potCents: calledOff ? 0 : result.pot.potCents,
        perSkinCents: calledOff ? 0 : result.pot.perSkinCents,
        entrants: result.entrants,
        balances: calledOff ? {} : result.pot.balances,
        handicaps: { ...((existing?.handicaps ?? {}) as Record<string, FrozenHandicap>), ...result.handicaps },
        updatedAt: FieldValue.serverTimestamp(),
      });
      usage.wrote();
      return true;
    });
    wroteAny = wroteAny || wrote;
  }
  return wroteAny;
}

// One group's game as the money and the winners stand now. Fewer than two players in at the lock means it is called off.
export function evaluateGroupGame(
  data: SkinsData,
  game: DocumentData,
  answers: Map<string, SkinsAnswer[]>,
  frozen: Record<string, FrozenHandicap> = {},
): { result: SkinsEvaluation; calledOff: boolean } {
  const result = evaluateGame({
    round: data.round,
    settings: groupSettings(game),
    entryCents: num(game.entryCents) ?? 0,
    answers,
    cards: data.cards,
    picks: data.picks,
    roster: data.roster,
    frozen: { ...data.frozen, ...frozen },
    lockAtMs: num(game.lockAtMs),
    fieldAtStart: new Set<string>(((data.round.skinsRoster ?? data.round.skinsField) ?? []) as string[]),
    candidates: ((game.members ?? []) as string[]).slice().sort(),
    // Everyone who is in is playing: the game waits for their scores like the field game does.
    isPlaying: () => true,
  });
  const inCount = Object.values(result.entrants).filter((e) => e.in).length;
  return { result, calledOff: inCount < GROUP_SKINS_MIN_PLAYERS };
}

// For the announcement of a correction: what a changed card does to the group's skins and money. The reads happen
// first (readGroupGame), the working out after, because a transaction cannot read once it has written.
export async function readGroupGame(
  tx: Transaction,
  roundRef: DocumentReference,
  groupId: string,
  usage: UsageTracker,
): Promise<{ game: DocumentData; answers: Map<string, SkinsAnswer[]> } | null> {
  const gameRef = roundRef.collection('groupSkins').doc(groupId);
  const [gameSnap, entries] = await Promise.all([tx.get(gameRef), tx.get(gameRef.collection('entries'))]);
  usage.read(1 + entries.size);
  const game = gameSnap.data();
  if (!game || num(game.lockAtMs) === null) return null;
  return { game, answers: new Map(entries.docs.map((d) => [d.id, answersOf(d.data())])) };
}

export function groupSkinsImpact(
  read: { game: DocumentData; answers: Map<string, SkinsAnswer[]> },
  data: SkinsData,
  changedCards: Map<string, DocumentData>,
): SkinsImpact | null {
  const before = evaluateGroupGame(data, read.game, read.answers);
  if (before.calledOff) return null;
  const after = evaluateGroupGame({ ...data, cards: changedCards }, read.game, read.answers);
  return skinsImpact(before.result, after.result);
}

// Derived data: a failure here must not fail the score that triggered it. It is logged and the next change rebuilds it.
export async function refreshGroupSkinsSafely(db: Firestore, tournamentId: string, roundId: string, usage: UsageTracker): Promise<void> {
  try {
    // A group game's money is part of the settle-up board, so a change in it refreshes the board too.
    if (await refreshGroupSkins(db, tournamentId, roundId, usage)) await refreshSkinsBoardSafely(db, tournamentId, usage);
  } catch (error) {
    logger.error('group_skins_failed', { event: 'group_skins_failed', tournamentId, roundId, error: String(error) });
  }
}

export const setGroupSkinsCallable = callable<SetGroupSkinsInput, GroupSkinsView>('setGroupSkins', async (request, usage, uid) =>
  setGroupSkins(getDb(), uid, request.data ?? {}, usage),
);

export const fixGroupSkinsLineupCallable = callable<FixGroupSkinsLineupInput, FixGroupSkinsLineupView>('fixGroupSkinsLineup', async (request, usage, uid) =>
  fixGroupSkinsLineup(getDb(), uid, request.data ?? {}, usage),
);

export const setGroupSkinsEntryCallable = callable<SetGroupSkinsEntryInput, GroupSkinsEntryView>('setGroupSkinsEntry', async (request, usage, uid) =>
  setGroupSkinsEntry(getDb(), uid, request.data ?? {}, usage),
);
