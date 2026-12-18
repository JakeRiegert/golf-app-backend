import { DocumentData, DocumentReference, FieldValue, Firestore, Transaction } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';

import { logActivity } from './activity';
import { assertAdmin, requireTournamentId } from './authz';
import { getDb } from './firestore';
import { cleanEntry, flag, oneOf, RoundSkins, SKINS_OFF, setRoundSkins } from './skins';
import { refreshSkinsBoardSafely } from './skinsBoard';
import { callable, UsageTracker } from './usage';

// Skins for the whole event (docs/skins-design.md, "Setting it up": "Same setup every round?").
//   tournaments/{tid}.skinsPlan          { mode: 'none' | 'each' }  or  { mode: 'same', terms: { ...the round's skins settings } }
//   tournaments/{tid}/private/skinsPlan  { entryCents }              the money: roster and admins only
// "same": one setup applies to every round, including rounds added later (the entry is still paid per round). Setting it
// replaces the skins setup of every round that has not started; a round that has started is never touched, because
// its entries and rules are locked. "each" and "none" change no round: set skins up round by round (or leave it off).
// The plan is only a template. Each round keeps its own copy, so one round can still be changed until it starts.

export type SkinsPlanMode = 'none' | 'each' | 'same';

export interface SkinsPlan {
  // 'unset' means the organizer was never asked.
  mode: SkinsPlanMode | 'unset';
  terms: RoundSkins | null;
}

const SCHEDULED = 'scheduled';

export function skinsPlanOf(tournament: DocumentData | undefined): SkinsPlan {
  const raw = (tournament?.skinsPlan ?? null) as { mode?: unknown; terms?: Partial<RoundSkins> } | null;
  if (!raw) return { mode: 'unset', terms: null };
  if (raw.mode === 'none' || raw.mode === 'each') return { mode: raw.mode, terms: null };
  const t = raw.terms;
  if (raw.mode !== 'same' || !t || (t.participation !== 'everyone' && t.participation !== 'choose')) return { mode: 'unset', terms: null };
  const scoring = t.scoring === 'gross' ? 'gross' : 'net';
  return {
    mode: 'same',
    terms: {
      enabled: true,
      participation: t.participation,
      unanswered: t.unanswered === 'in' ? 'in' : 'out',
      scoring,
      grossBreaksTie: scoring === 'net' && t.grossBreaksTie === true,
      carryOver: t.carryOver === true,
    },
  };
}

// For createRound: what a round made now starts with, or null when the plan is not "same every round". Reads inside the
// caller's transaction, so call it before any write.
export async function planForNewRound(
  tx: Transaction,
  tournamentRef: DocumentReference,
  tournament: DocumentData,
  usage: UsageTracker,
): Promise<{ terms: RoundSkins; entryCents: number } | null> {
  const plan = skinsPlanOf(tournament);
  if (plan.mode !== 'same' || !plan.terms) return null;
  const money = await tx.get(tournamentRef.collection('private').doc('skinsPlan'));
  usage.read();
  const cents = money.data()?.entryCents;
  return typeof cents === 'number' && cents > 0 ? { terms: plan.terms, entryCents: cents } : null;
}

export interface SetTournamentSkinsInput {
  tournamentId?: unknown;
  mode?: unknown;
  participation?: unknown;
  unanswered?: unknown;
  scoring?: unknown;
  grossBreaksTie?: unknown;
  carryOver?: unknown;
  // The entry per player, in dollars.
  entry?: unknown;
  // The organizer's "I understand" for "players choose".
  acknowledged?: unknown;
}

export interface TournamentSkinsView {
  mode: SkinsPlanMode;
  terms: RoundSkins | null;
  entry: number | null;
  // Rounds that had not started and took the plan, and the answers that had to be cleared on them.
  rounds: number;
  answersCleared: number;
}

// Admin: answer "Want to set up skins? Same setup every round?" for the whole event, at any time.
export async function setTournamentSkins(
  db: Firestore,
  uid: string,
  input: SetTournamentSkinsInput,
  usage: UsageTracker,
): Promise<TournamentSkinsView> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const mode = oneOf('mode', input.mode, ['none', 'each', 'same'] as const, 'none');
  if (input.mode === undefined) throw new HttpsError('invalid-argument', "mode must be 'none', 'each' or 'same'");
  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const planRef = tournamentRef.collection('private').doc('skinsPlan');

  const stored = await db.runTransaction(async (tx) => {
    const tournament = await assertAdmin(tx, tournamentRef, uid, usage);
    const moneySnap = await tx.get(planRef);
    usage.read();
    const before = skinsPlanOf(tournament);
    const beforeCents = typeof moneySnap.data()?.entryCents === 'number' ? (moneySnap.data()!.entryCents as number) : null;
    if (mode !== 'same') {
      tx.update(tournamentRef, { skinsPlan: { mode }, updatedAt: FieldValue.serverTimestamp() });
      if (moneySnap.exists) tx.delete(planRef);
      usage.wrote(2);
      return { terms: null as RoundSkins | null, cents: null as number | null, changed: before.mode !== mode };
    }
    const base = before.terms ?? {
      ...SKINS_OFF,
      scoring: (tournament.defaultScoring?.handicapMode === 'gross' ? 'gross' : 'net') as 'net' | 'gross',
    };
    const terms: RoundSkins = {
      enabled: true,
      participation: oneOf('participation', input.participation, ['everyone', 'choose'] as const, before.terms ? base.participation : 'everyone'),
      unanswered: oneOf('unanswered', input.unanswered, ['out', 'in'] as const, base.unanswered),
      scoring: oneOf('scoring', input.scoring, ['net', 'gross'] as const, base.scoring),
      grossBreaksTie: false,
      carryOver: flag('carryOver', input.carryOver, base.carryOver),
    };
    terms.grossBreaksTie = terms.scoring === 'net' && flag('grossBreaksTie', input.grossBreaksTie, base.grossBreaksTie);
    const cents = input.entry === undefined && beforeCents !== null ? beforeCents : cleanEntry(input.entry);
    if (terms.participation === 'choose' && !(before.terms?.participation === 'choose') && input.acknowledged !== true) {
      throw new HttpsError(
        'failed-precondition',
        'Confirm that you understand: players must answer in or out before a round starts, and nobody can change after.',
      );
    }
    tx.update(tournamentRef, { skinsPlan: { mode: 'same', terms }, updatedAt: FieldValue.serverTimestamp() });
    tx.set(planRef, { entryCents: cents, updatedAt: FieldValue.serverTimestamp() });
    usage.wrote(2);
    const b = before.terms;
    const same =
      before.mode === 'same' &&
      b !== null &&
      beforeCents === cents &&
      b.participation === terms.participation &&
      b.unanswered === terms.unanswered &&
      b.scoring === terms.scoring &&
      b.grossBreaksTie === terms.grossBreaksTie &&
      b.carryOver === terms.carryOver;
    return { terms, cents, changed: !same };
  });

  // Every round that has not started takes the plan. Each is its own small transaction, so a failure part way leaves
  // the rest to be applied by setting the plan again (a round already on the plan changes nothing).
  let rounds = 0;
  let answersCleared = 0;
  if (stored.terms && stored.cents !== null) {
    const snaps = await tournamentRef.collection('rounds').get();
    usage.read(snaps.size);
    const open = snaps.docs.filter((d) => d.data().status === SCHEDULED).sort((a, b) => ((a.data().number as number) ?? 0) - ((b.data().number as number) ?? 0));
    for (const round of open) {
      const view = await setRoundSkins(
        db,
        uid,
        {
          tournamentId,
          roundId: round.id,
          enabled: true,
          participation: stored.terms.participation,
          unanswered: stored.terms.unanswered,
          scoring: stored.terms.scoring,
          grossBreaksTie: stored.terms.grossBreaksTie,
          carryOver: stored.terms.carryOver,
          entry: stored.cents / 100,
          acknowledged: true,
        },
        usage,
        { quiet: true, boardLater: true },
      );
      rounds += 1;
      answersCleared += view.answersCleared;
    }
    if (rounds > 0) await refreshSkinsBoardSafely(db, tournamentId, usage);
  }

  if (stored.changed || answersCleared > 0) {
    await db.runTransaction(async (tx) => {
      logActivity(tx, tournamentRef, usage, {
        type: 'skins_plan_changed',
        actorId: uid,
        level: 'all',
        data: {
          mode,
          ...(stored.terms ?? {}),
          entry: stored.cents === null ? null : stored.cents / 100,
          rounds,
          answersCleared,
        },
      });
    });
  }
  return { mode, terms: stored.terms, entry: stored.cents === null ? null : stored.cents / 100, rounds, answersCleared };
}

export const setTournamentSkinsCallable = callable<SetTournamentSkinsInput, TournamentSkinsView>('setTournamentSkins', async (request, usage, uid) =>
  setTournamentSkins(getDb(), uid, request.data ?? {}, usage),
);
