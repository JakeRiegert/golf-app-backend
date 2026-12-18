import { DocumentData, FieldValue, Firestore } from 'firebase-admin/firestore';

import { UsageTracker } from './usage';

// The skins part of a round's recap (docs/skins-design.md; the recap itself is in recap.ts). Two documents beside the
// stroke-play ones, built from the results the skins engine already wrote (skins/field and skins/fieldMoney), so the
// numbers can never disagree with the round's skins screen:
//   recap/skins        who won what, hole by hole. Same audience as the recap summary, spectators of a public
//                      tournament included. No money.
//   recap/skinsMoney   the entry, the pot, what a skin was worth and each player's skins, paid in, won and balance.
//                      Roster members and admins only.
// Written once a round has ended and rewritten after every correction (the results rebuild calls it). A cancelled
// round gets none: nobody won anything.

export const SKINS_RECAP_VERSION = 1;

interface FieldHole {
  hole: number;
  status: string;
  winnerId: string | null;
  score: number | null;
  skins?: number;
  grossBreak?: boolean;
  carries?: boolean;
  cutShort?: boolean;
}

export interface SkinsWin {
  hole: number;
  playerId: string;
  // What the hole was worth: 1, or more when skins had carried onto it.
  skins: number;
  score: number | null;
  grossBreak: boolean;
}

export interface SkinsRecap {
  game: 'skins';
  version: number;
  scoring: 'net' | 'gross';
  grossBreaksTie: boolean;
  carryOver: boolean;
  totalSkins: number;
  // Players with at least one skin, most first (ties by player id).
  standings: { playerId: string; skins: number }[];
  wins: SkinsWin[];
  // The hole that paid the most skins, when it paid more than one (a carry landed on it).
  biggest: SkinsWin | null;
  holesInPlay: number;
  // Holes washed out (a tie with nothing carried), holes whose skin was carried on, holes a whole group never played
  // (void), and holes that gave no skin for another reason (nobody or only one player scored, or all picked up).
  washedHoles: number;
  carriedHoles: number;
  voidHoles: number;
  emptyHoles: number;
  // Skins still carried after the last hole: dead, nobody gets them.
  deadCarry: number;
}

export interface SkinsMoneyRecap {
  game: 'skins';
  version: number;
  entryCents: number;
  potCents: number;
  perSkinCents: number;
  players: { playerId: string; skins: number; paidInCents: number; winningsCents: number; netCents: number }[];
}

const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function buildSkinsRecap(field: DocumentData): SkinsRecap {
  const holes = ((field.holes ?? []) as FieldHole[]).slice().sort((a, b) => a.hole - b.hole);
  const wins: SkinsWin[] = holes
    .filter((h) => h.status === 'won' && h.winnerId)
    .map((h) => ({ hole: h.hole, playerId: h.winnerId as string, skins: h.skins ?? 1, score: h.score ?? null, grossBreak: h.grossBreak === true }));
  const won = (field.won ?? {}) as Record<string, number>;
  const standings = Object.entries(won)
    .filter(([, skins]) => skins > 0)
    .map(([playerId, skins]) => ({ playerId, skins }))
    .sort((a, b) => b.skins - a.skins || a.playerId.localeCompare(b.playerId));
  const biggest = wins.reduce<SkinsWin | null>((best, w) => (w.skins > 1 && (best === null || w.skins > best.skins) ? w : best), null);
  return {
    game: 'skins',
    version: SKINS_RECAP_VERSION,
    scoring: field.scoring === 'gross' ? 'gross' : 'net',
    grossBreaksTie: field.grossBreaksTie === true,
    carryOver: field.carryOver === true,
    totalSkins: int(field.totalSkins),
    standings,
    wins,
    biggest,
    holesInPlay: holes.length,
    washedHoles: holes.filter((h) => h.status === 'tied' && h.carries !== true).length,
    carriedHoles: holes.filter((h) => h.carries === true).length,
    voidHoles: holes.filter((h) => h.cutShort === true).length,
    emptyHoles: holes.filter((h) => h.status === 'none' && h.carries !== true && h.cutShort !== true && h.score === null).length,
    deadCarry: int(field.carryOut),
  };
}

export function buildSkinsMoneyRecap(field: DocumentData, money: DocumentData): SkinsMoneyRecap {
  const won = (field.won ?? {}) as Record<string, number>;
  const balances = (money.balances ?? {}) as Record<string, { paidIn?: number; winnings?: number; net?: number }>;
  const players = Object.entries(balances)
    .map(([playerId, b]) => ({
      playerId,
      skins: int(won[playerId]),
      paidInCents: int(b.paidIn),
      winningsCents: int(b.winnings),
      netCents: int(b.net),
    }))
    .sort((a, b) => b.netCents - a.netCents || a.playerId.localeCompare(b.playerId));
  return {
    game: 'skins',
    version: SKINS_RECAP_VERSION,
    entryCents: int(money.entryCents),
    potCents: int(money.potCents),
    perSkinCents: int(money.perSkinCents),
    players,
  };
}

// Write (or rewrite) a finished round's skins recap from its stored results. Does nothing for a round that has not
// ended, was cancelled or has no skins results; skips itself when nothing changed since the last build.
export async function refreshSkinsRecap(
  db: Firestore,
  tournamentId: string,
  roundId: string,
  usage: UsageTracker,
  options: { force?: boolean } = {},
): Promise<boolean> {
  const roundRef = db.collection('tournaments').doc(tournamentId).collection('rounds').doc(roundId);
  const recapRef = roundRef.collection('recap');
  const [fieldSnap, moneySnap, stored] = await Promise.all([
    roundRef.collection('skins').doc('field').get(),
    roundRef.collection('skins').doc('fieldMoney').get(),
    recapRef.doc('skins').get(),
  ]);
  usage.read(3);
  const field = fieldSnap.data();
  const money = moneySnap.data();
  if (!field || !money || field.status !== 'final') return false;
  const basisMs = int(field.basisMs);
  const old = stored.data();
  if (!options.force && old && old.version === SKINS_RECAP_VERSION && int(old.basisMs) >= basisMs) return false;
  const stamp = { roundId, basisMs, updatedAt: FieldValue.serverTimestamp() };
  const batch = db.batch();
  batch.set(recapRef.doc('skins'), { ...buildSkinsRecap(field), ...stamp });
  batch.set(recapRef.doc('skinsMoney'), { ...buildSkinsMoneyRecap(field, money), ...stamp });
  await batch.commit();
  usage.wrote(2);
  return true;
}
