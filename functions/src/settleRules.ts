// Settling up (docs/skins-design.md, "Settling up"). Pure rules, no Firestore.
//
// A balance is in cents: positive means the player is owed money, negative means they owe it. The balances of a
// whole tournament add up to zero. A payment marked received moves money from the payer to the payee, so it
// raises the payer's balance and lowers the payee's: once everything owed has been paid, every balance is zero.

export interface Transfer {
  fromId: string;
  toId: string;
  cents: number;
}

// Up to this many people with a balance get the true minimum number of payments (a search over every way of
// splitting them into groups that settle among themselves). Larger crowds get a close, fast answer instead.
const EXACT_LIMIT = 16;

function settleGroup(group: { id: string; cents: number }[]): Transfer[] {
  const owed = group.filter((p) => p.cents > 0).map((p) => ({ ...p }));
  const owing = group.filter((p) => p.cents < 0).map((p) => ({ id: p.id, cents: -p.cents }));
  const bySize = (a: { id: string; cents: number }, b: { id: string; cents: number }) => b.cents - a.cents || (a.id < b.id ? -1 : 1);
  const transfers: Transfer[] = [];
  while (owed.length > 0 && owing.length > 0) {
    owed.sort(bySize);
    owing.sort(bySize);
    const cents = Math.min(owed[0].cents, owing[0].cents);
    transfers.push({ fromId: owing[0].id, toId: owed[0].id, cents });
    owed[0].cents -= cents;
    owing[0].cents -= cents;
    if (owed[0].cents === 0) owed.shift();
    if (owing[0].cents === 0) owing.shift();
  }
  return transfers;
}

// The fewest payments that clear every balance. A group of k people who owe each other exactly needs k - 1 payments,
// so the fewest payments come from splitting everyone into as many such groups as possible.
export function planTransfers(balances: Record<string, number>): Transfer[] {
  const people = Object.entries(balances)
    .filter(([, cents]) => cents !== 0)
    .map(([id, cents]) => ({ id, cents }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  if (people.length < 2) return [];
  if (people.length > EXACT_LIMIT) return settleGroup(people);

  const k = people.length;
  const size = 1 << k;
  const sum = new Int32Array(size);
  const best = new Int8Array(size);
  const last = new Int8Array(size);
  for (let mask = 1; mask < size; mask++) {
    const low = 31 - Math.clz32(mask & -mask);
    sum[mask] = sum[mask & (mask - 1)] + people[low].cents;
    let top = -1;
    let pick = 0;
    for (let i = 0; i < k; i++) {
      if (!(mask & (1 << i))) continue;
      const score = best[mask ^ (1 << i)];
      if (score > top) {
        top = score;
        pick = i;
      }
    }
    best[mask] = top + (sum[mask] === 0 ? 1 : 0);
    last[mask] = pick;
  }
  const order: number[] = [];
  for (let mask = size - 1; mask > 0; mask ^= 1 << last[mask]) order.push(last[mask]);
  order.reverse();

  const transfers: Transfer[] = [];
  let group: { id: string; cents: number }[] = [];
  let running = 0;
  for (const i of order) {
    group.push(people[i]);
    running += people[i].cents;
    if (running === 0) {
      transfers.push(...settleGroup(group));
      group = [];
    }
  }
  return transfers;
}

// What everyone still has to settle once the payments in `transfers` have been made.
export function afterTransfers(balances: Record<string, number>, transfers: Transfer[]): Record<string, number> {
  const out: Record<string, number> = { ...balances };
  for (const t of transfers) {
    out[t.fromId] = (out[t.fromId] ?? 0) + t.cents;
    out[t.toId] = (out[t.toId] ?? 0) - t.cents;
  }
  return out;
}

export function settlesEverything(balances: Record<string, number>, transfers: Transfer[]): boolean {
  return Object.values(afterTransfers(balances, transfers)).every((cents) => cents === 0);
}

// Two payments between the same people are one payment.
export function mergeTransfers(transfers: Transfer[]): Transfer[] {
  const merged = new Map<string, Transfer>();
  for (const t of transfers) {
    if (t.cents <= 0) continue;
    const key = `${t.fromId}\n${t.toId}`;
    const found = merged.get(key);
    if (found) found.cents += t.cents;
    else merged.set(key, { ...t });
  }
  return [...merged.values()].sort((a, b) => b.cents - a.cents || (a.fromId + a.toId < b.fromId + b.toId ? -1 : 1));
}

export interface RoundMoney {
  // 'teamPot' for the tournament-wide team pot, which rides on the board as one more line (teamPot.ts); a round otherwise.
  kind?: 'teamPot' | 'matchMoney';
  roundId: string;
  number: number | null;
  date: string | null;
  // scheduled | live | pending_review | finalized | cancelled
  status: string;
  entryCents: number;
  potCents: number;
  // Group games played inside this round (groupSkins.ts): how many, and their pots added up. `nets` already includes them.
  groupPotCents?: number;
  groupGames?: number;
  // Each player's result for this round, in cents (positive: won money).
  nets: Record<string, number>;
  // Whether the stored money for this round is its final result (the round ended and the results were rebuilt).
  settled: boolean;
}

export interface Payment {
  id: string;
  fromId: string;
  toId: string;
  cents: number;
}

export interface PlayerBoard {
  // What the rounds gave or cost this player.
  net: number;
  // Payments this player has made and received (marked received), in cents.
  paid: number;
  received: number;
  // Still to settle: positive, they are owed it; negative, they owe it.
  balance: number;
}

export interface MoneyBoard {
  // Every skins round has ended or been cancelled, so the amounts owed are final.
  final: boolean;
  openRounds: number;
  players: Record<string, PlayerBoard>;
  transfers: Transfer[];
  outstandingCents: number;
  paidCents: number;
}

// The money board: every round's results, less the payments already marked received, settled in the fewest payments.
// `previous` is the list shown before: when it still clears everyone's balance exactly it stays as it is, so a payment
// being marked never shuffles who owes whom among the others.
export function buildBoard(input: { rounds: RoundMoney[]; payments: Payment[]; previous?: Transfer[] | null }): MoneyBoard {
  const players: Record<string, PlayerBoard> = {};
  const row = (id: string) => (players[id] ??= { net: 0, paid: 0, received: 0, balance: 0 });
  for (const round of input.rounds) {
    // A cancelled round returned every entry: whatever is stored for it counts for nothing.
    if (round.status === 'cancelled') continue;
    for (const [id, cents] of Object.entries(round.nets)) row(id).net += cents;
  }
  for (const p of input.payments) {
    row(p.fromId).paid += p.cents;
    row(p.toId).received += p.cents;
  }
  const balances: Record<string, number> = {};
  for (const [id, r] of Object.entries(players)) {
    r.balance = r.net + r.paid - r.received;
    balances[id] = r.balance;
  }
  const previous = input.previous ? mergeTransfers(input.previous) : null;
  const transfers = previous && settlesEverything(balances, previous) ? previous : planTransfers(balances);
  const open = input.rounds.filter((r) => r.status !== 'cancelled' && !(r.status === 'finalized' && r.settled));
  return {
    final: open.length === 0 && input.rounds.length > 0,
    openRounds: open.length,
    players,
    transfers,
    outstandingCents: transfers.reduce((sum, t) => sum + t.cents, 0),
    paidCents: input.payments.reduce((sum, p) => sum + p.cents, 0),
  };
}
