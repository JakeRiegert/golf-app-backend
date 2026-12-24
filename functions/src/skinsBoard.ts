import { DocumentData, DocumentReference, FieldValue, Firestore, Transaction } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { HttpsError } from 'firebase-functions/v2/https';

import { logActivity } from './activity';
import { assertAdmin, isAdminOf, readActiveTournament, requireId, requireTournamentId } from './authz';
import { getDb } from './firestore';
import { matchSettingsOf } from './matchRules';
import { skinsSettingsOf } from './skins';
import { buildBoard, mergeTransfers, MoneyBoard, Payment, RoundMoney, Transfer } from './settleRules';
import { callable, UsageTracker } from './usage';

// The money board and settling up (docs/skins-design.md, "Settling up"). One board per tournament, for every round with
// skins, rebuilt after anything that moves the money.
//   tournaments/{tid}/skinsBoard/current     the board: each round's results, each player's balance, who pays whom
//   tournaments/{tid}/skinsPayments/{id}     one payment marked received (kept when undone, with who undid it)
//   tournaments/{tid}.skinsMoneyPublic       the organizer lets spectators of a public tournament see the board
// Nothing here moves money. A payment "received" is only a note that two people have squared up; it counts against
// what they owed, so a score fixed later shows up as a new difference rather than undoing what was paid.

export const SKINS_BOARD_VERSION = 1;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

interface PaymentDoc extends Payment {
  markedBy: string;
  byAdmin: boolean;
  atMs: number;
}

interface BoardState {
  rounds: RoundMoney[];
  payments: PaymentDoc[];
  previous: Transfer[] | null;
}

function boardRef(tournamentRef: DocumentReference) {
  return tournamentRef.collection('skinsBoard').doc('current');
}

// Reads everything the board is made of. Inside a transaction, as every read must be.
async function readBoardState(tx: Transaction, tournamentRef: DocumentReference, usage: UsageTracker): Promise<BoardState> {
  const [rounds, payments, board, pot] = await Promise.all([
    tx.get(tournamentRef.collection('rounds')),
    tx.get(tournamentRef.collection('skinsPayments')),
    tx.get(boardRef(tournamentRef)),
    tx.get(tournamentRef.collection('teamPot').doc('current')),
  ]);
  usage.read(3 + rounds.size + payments.size);
  // A round counts when it has field skins, or a group in it has played a skins game of its own (groupSkins.ts).
  const candidates = rounds.docs.filter((d) => skinsSettingsOf(d.data()).enabled || d.data().hasGroupSkins === true);
  const money = await Promise.all(
    candidates.map(async (d) => ({
      field: skinsSettingsOf(d.data()).enabled ? await tx.get(d.ref.collection('skins').doc('fieldMoney')) : null,
      groups: d.data().hasGroupSkins === true ? await tx.get(d.ref.collection('groupSkinsResults')) : null,
    })),
  );
  usage.read(money.reduce((sum, m) => sum + (m.field ? 1 : 0) + (m.groups ? Math.max(1, m.groups.size) : 0), 0));

  const roundsOut: RoundMoney[] = [];
  candidates.forEach((d, i) => {
    const round = d.data();
    const fieldOn = money[i].field !== null;
    const stored = money[i].field?.data() as DocumentData | undefined;
    const games = money[i].groups?.docs ?? [];
    if (!fieldOn && games.length === 0) return;
    const nets: Record<string, number> = {};
    for (const [id, b] of Object.entries((stored?.balances ?? {}) as Record<string, { net?: unknown }>)) nets[id] = num(b?.net) ?? 0;
    // Each group's own game adds to the same round: one line of money per player, however many games they were in.
    let groupPotCents = 0;
    let groupsEnded = true;
    for (const game of games) {
      const g = game.data();
      groupPotCents += num(g.potCents) ?? 0;
      if (g.ended !== true) groupsEnded = false;
      for (const [id, b] of Object.entries((g.balances ?? {}) as Record<string, { net?: unknown }>)) nets[id] = (nets[id] ?? 0) + (num(b?.net) ?? 0);
    }
    roundsOut.push({
      roundId: d.id,
      number: num(round.number),
      date: typeof round.date === 'string' ? round.date : null,
      status: String(round.status ?? ''),
      entryCents: num(stored?.entryCents) ?? 0,
      potCents: num(stored?.potCents) ?? 0,
      ...(games.length > 0 ? { groupPotCents, groupGames: games.length } : {}),
      nets,
      settled: (!fieldOn || stored?.status === 'final') && groupsEnded,
    });
  });
  roundsOut.sort((a, b) => (a.number ?? 0) - (b.number ?? 0) || (a.roundId < b.roundId ? -1 : 1));
  // A round with a match stake adds a line of its own: what the settled match parts have moved so far.
  const stakeRounds = rounds.docs.filter((d) => (matchSettingsOf(d.data()).stakeCents ?? 0) > 0 && d.data().status !== 'scheduled');
  const stakeDocs = await Promise.all(stakeRounds.map((d) => tx.get(d.ref.collection('private').doc('matchMoney'))));
  usage.read(stakeDocs.length);
  stakeRounds.forEach((d, i) => {
    const stored = stakeDocs[i].data();
    if (!stored) return;
    const round = d.data();
    roundsOut.push({
      kind: 'matchMoney',
      roundId: d.id,
      number: num(round.number),
      date: typeof round.date === 'string' ? round.date : null,
      status: String(round.status ?? ''),
      entryCents: num(stored.stakeCents) ?? 0,
      potCents: 0,
      nets: Object.fromEntries(Object.entries((stored.nets ?? {}) as Record<string, unknown>).map(([id, v]) => [id, num(v) ?? 0])),
      settled: stored.final === true,
    });
  });
  roundsOut.sort((a, b) => (a.kind === 'teamPot' ? 1 : 0) - (b.kind === 'teamPot' ? 1 : 0) || (a.number ?? 0) - (b.number ?? 0) || (a.roundId < b.roundId ? -1 : 1));
  // The team pot is one more line, last: its figures are final when every round is.
  const potData = pot.data();
  if (potData && num(potData.potCents) !== null && (potData.potCents as number) > 0) {
    roundsOut.push({
      kind: 'teamPot',
      roundId: 'teamPot',
      number: null,
      date: null,
      status: potData.final === true ? 'finalized' : 'live',
      entryCents: num(potData.entryCents) ?? 0,
      potCents: num(potData.potCents) ?? 0,
      nets: Object.fromEntries(Object.entries((potData.nets ?? {}) as Record<string, unknown>).map(([id, v]) => [id, num(v) ?? 0])),
      settled: potData.final === true,
    });
  }

  const paymentsOut: PaymentDoc[] = payments.docs
    .filter((d) => d.data().undone == null)
    .map((d) => {
      const p = d.data();
      return {
        id: d.id,
        fromId: String(p.fromId),
        toId: String(p.toId),
        cents: num(p.cents) ?? 0,
        markedBy: String(p.markedBy ?? ''),
        byAdmin: p.byAdmin === true,
        atMs: num(p.atMs) ?? 0,
      };
    })
    .sort((a, b) => a.atMs - b.atMs);

  const stored = board.data();
  const previous = Array.isArray(stored?.transfers) ? (stored!.transfers as Transfer[]) : null;
  return { rounds: roundsOut, payments: paymentsOut, previous };
}

function boardDoc(state: BoardState, board: MoneyBoard) {
  return {
    version: SKINS_BOARD_VERSION,
    final: board.final,
    openRounds: board.openRounds,
    rounds: state.rounds,
    players: board.players,
    transfers: board.transfers,
    outstandingCents: board.outstandingCents,
    paidCents: board.paidCents,
    payments: state.payments,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

// Rebuild the board from the rounds' money and the payments so far. Safe to run any number of times.
export async function refreshSkinsBoard(db: Firestore, tournamentId: string, usage: UsageTracker): Promise<void> {
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  await db.runTransaction(async (tx) => {
    const state = await readBoardState(tx, tournamentRef, usage);
    const existing = await tx.get(boardRef(tournamentRef));
    usage.read();
    if (state.rounds.length === 0 && !existing.exists) return;
    tx.set(boardRef(tournamentRef), boardDoc(state, buildBoard({ rounds: state.rounds, payments: state.payments, previous: state.previous })));
    usage.wrote();
  });
}

// Like the rounds' own results, the board is derived: a failure must not fail the change that triggered it.
export async function refreshSkinsBoardSafely(db: Firestore, tournamentId: string, usage: UsageTracker): Promise<void> {
  try {
    await refreshSkinsBoard(db, tournamentId, usage);
  } catch (error) {
    logger.error('skins_board_failed', { event: 'skins_board_failed', tournamentId, error: String(error) });
  }
}

// ---- marking a payment received ---------------------------------------------------------------------------------

export interface MarkPaymentInput {
  tournamentId?: unknown;
  // Who paid and who was paid, as shown on the settle-up list.
  fromId?: unknown;
  toId?: unknown;
  // Defaults to the whole amount on the list; less than that is a part payment.
  cents?: unknown;
}

export interface PaymentView {
  paymentId: string;
  fromId: string;
  toId: string;
  cents: number;
}

// The person being paid marks it received (an organizer can too). Only a payment that is on the settle-up list can be
// marked, and only once every skins round has ended: until then the amounts can still move.
export async function markSkinsPayment(db: Firestore, uid: string, input: MarkPaymentInput, usage: UsageTracker): Promise<PaymentView> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const fromId = requireId('fromId', input.fromId);
  const toId = requireId('toId', input.toId);
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);

  return db.runTransaction(async (tx) => {
    const tournament = await readActiveTournament(tx, tournamentRef, usage);
    const admin = isAdminOf(tournament, uid);
    if (!admin && uid !== toId) {
      throw new HttpsError('permission-denied', 'Only the person being paid, or an organizer, can mark a payment received');
    }
    const state = await readBoardState(tx, tournamentRef, usage);
    const board = buildBoard({ rounds: state.rounds, payments: state.payments, previous: state.previous });
    if (!board.final) {
      throw new HttpsError(
        'failed-precondition',
        `Payments can be marked once every skins round has ended or been cancelled (${board.openRounds} still to go)`,
      );
    }
    const owed = board.transfers.find((t) => t.fromId === fromId && t.toId === toId);
    if (!owed) {
      throw new HttpsError('failed-precondition', 'That payment is not on the list. It may already be marked, or the amounts changed. Refresh and look again.');
    }
    const cents = input.cents === undefined ? owed.cents : input.cents;
    if (typeof cents !== 'number' || !Number.isInteger(cents) || cents < 1 || cents > owed.cents) {
      throw new HttpsError('invalid-argument', `cents must be a whole number from 1 to ${owed.cents}`);
    }

    const paymentRef = tournamentRef.collection('skinsPayments').doc();
    const payment: PaymentDoc = { id: paymentRef.id, fromId, toId, cents, markedBy: uid, byAdmin: admin && uid !== toId, atMs: Date.now() };
    // The rest of the list stays as it was: only this payment gets smaller.
    const previous = board.transfers.map((t) => (t === owed ? { ...t, cents: t.cents - cents } : t)).filter((t) => t.cents > 0);
    const state2 = { ...state, payments: [...state.payments, payment] };
    const next = buildBoard({ rounds: state.rounds, payments: state2.payments, previous });

    tx.create(paymentRef, {
      fromId,
      toId,
      cents,
      markedBy: uid,
      byAdmin: payment.byAdmin,
      atMs: payment.atMs,
      undone: null,
      at: FieldValue.serverTimestamp(),
    });
    tx.set(boardRef(tournamentRef), boardDoc(state2, next));
    usage.wrote(2);
    logActivity(tx, tournamentRef, usage, {
      type: 'skins_payment_received',
      actorId: uid,
      level: 'affected',
      targetPlayerId: fromId,
      data: { fromId, toId, cents, byAdmin: payment.byAdmin },
    });
    // The person paid hears about it too, unless they are the one who marked it.
    if (uid !== toId) {
      logActivity(tx, tournamentRef, usage, {
        type: 'skins_payment_received',
        actorId: uid,
        level: 'affected',
        targetPlayerId: toId,
        data: { fromId, toId, cents, byAdmin: payment.byAdmin },
      });
    }
    return { paymentId: paymentRef.id, fromId, toId, cents };
  });
}

export interface UndoPaymentInput {
  tournamentId?: unknown;
  paymentId?: unknown;
}

// A payment marked by mistake: whoever was paid, or an organizer, takes it back. The payment goes back on the list.
export async function undoSkinsPayment(db: Firestore, uid: string, input: UndoPaymentInput, usage: UsageTracker): Promise<PaymentView> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const paymentId = requireId('paymentId', input.paymentId);
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const paymentRef = tournamentRef.collection('skinsPayments').doc(paymentId);

  return db.runTransaction(async (tx) => {
    const tournament = await readActiveTournament(tx, tournamentRef, usage);
    const snap = await tx.get(paymentRef);
    usage.read();
    const found = snap.data();
    if (!found || found.undone != null) throw new HttpsError('not-found', 'That payment is not marked received');
    const toId = String(found.toId);
    const fromId = String(found.fromId);
    const cents = num(found.cents) ?? 0;
    if (!isAdminOf(tournament, uid) && uid !== toId) {
      throw new HttpsError('permission-denied', 'Only the person who was paid, or an organizer, can undo a payment');
    }
    const state = await readBoardState(tx, tournamentRef, usage);
    const remaining = state.payments.filter((p) => p.id !== paymentId);
    const previous = state.previous ? mergeTransfers([...state.previous, { fromId, toId, cents }]) : null;
    const next = buildBoard({ rounds: state.rounds, payments: remaining, previous });

    tx.update(paymentRef, { undone: { by: uid, atMs: Date.now() } });
    tx.set(boardRef(tournamentRef), boardDoc({ ...state, payments: remaining }, next));
    usage.wrote(2);
    logActivity(tx, tournamentRef, usage, {
      type: 'skins_payment_undone',
      actorId: uid,
      level: 'affected',
      targetPlayerId: fromId,
      data: { fromId, toId, cents },
    });
    if (uid !== toId) {
      logActivity(tx, tournamentRef, usage, {
        type: 'skins_payment_undone',
        actorId: uid,
        level: 'affected',
        targetPlayerId: toId,
        data: { fromId, toId, cents },
      });
    }
    return { paymentId, fromId, toId, cents };
  });
}

// ---- who may see the money --------------------------------------------------------------------------------------

export interface MoneyVisibilityInput {
  tournamentId?: unknown;
  visible?: unknown;
}

// Organizer: let spectators of a public tournament see the money board (default off). Players on the roster always see it.
export async function setSkinsMoneyVisibility(
  db: Firestore,
  uid: string,
  input: MoneyVisibilityInput,
  usage: UsageTracker,
): Promise<{ visible: boolean }> {
  const tournamentId = requireTournamentId(input.tournamentId);
  if (typeof input.visible !== 'boolean') throw new HttpsError('invalid-argument', 'visible must be true or false');
  const visible = input.visible;
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);

  return db.runTransaction(async (tx) => {
    const tournament = await assertAdmin(tx, tournamentRef, uid, usage);
    if ((tournament.skinsMoneyPublic === true) === visible) return { visible };
    tx.update(tournamentRef, { skinsMoneyPublic: visible, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote();
    logActivity(tx, tournamentRef, usage, { type: 'skins_money_visibility_changed', actorId: uid, level: 'all', data: { visible } });
    return { visible };
  });
}

export const markSkinsPaymentCallable = callable<MarkPaymentInput, PaymentView>('markSkinsPayment', async (request, usage, uid) =>
  markSkinsPayment(getDb(), uid, request.data ?? {}, usage),
);

export const undoSkinsPaymentCallable = callable<UndoPaymentInput, PaymentView>('undoSkinsPayment', async (request, usage, uid) =>
  undoSkinsPayment(getDb(), uid, request.data ?? {}, usage),
);

export const setSkinsMoneyVisibilityCallable = callable<MoneyVisibilityInput, { visible: boolean }>(
  'setSkinsMoneyVisibility',
  async (request, usage, uid) => setSkinsMoneyVisibility(getDb(), uid, request.data ?? {}, usage),
);
