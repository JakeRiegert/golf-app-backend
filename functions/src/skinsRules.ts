// The skins rules (docs/skins-design.md), as pure functions: no database, so every rule is tested against worked
// examples. The engine knows nothing about "the field" or "a group": it takes whatever competitors it is given, so
// the field game today, a group game or team skins later all use it. Paying out is a separate function for the same
// reason (dollars per skin would be another one, not a rewrite).
//
// All money is whole cents.

export type SkinsParticipation = 'everyone' | 'choose';
export type SkinsUnanswered = 'out' | 'in';
export type SkinsScoring = 'net' | 'gross';

export interface SkinsSettings {
  participation: SkinsParticipation;
  // What happens to a player who has not answered when play starts (participation 'choose').
  unanswered: SkinsUnanswered;
  scoring: SkinsScoring;
  // Net games only: when two or more players tie for the lowest net score, the lone lowest gross among them wins.
  grossBreaksTie: boolean;
  // A hole nobody wins adds its skin to the next hole (the winner of that one takes both), and so on. A carry still
  // running after the last hole is dead.
  carryOver: boolean;
}

export interface SkinsHoleScore {
  gross: number;
  net: number;
  pickup: boolean;
}

export interface SkinsCompetitor {
  id: string;
  scores: Map<number, SkinsHoleScore>;
  // False once the player is out of the round (withdrawn, or their card marked incomplete): nobody waits for them.
  stillPlaying: boolean;
}

export interface SkinsHole {
  hole: number;
  // open: waiting for scores (or, with carry over, for an earlier hole). won: one lone lowest score. tied: two or more
  // share the lowest. none: nobody could win it (every score a pickup, or fewer than two players scored it).
  status: 'open' | 'won' | 'tied' | 'none';
  winnerId: string | null;
  // The winning, tied or (while open) leading score, in the game's own terms (net or gross); null when there is none.
  score: number | null;
  // Who is on that score: the winner, the tied players, or the leaders so far.
  leaders: string[];
  // Players still playing who have not scored it yet.
  waitingOn: number;
  // Set on a hole nobody can win because part of the field never got to play it.
  cutShort?: true;
  // On a won hole: how many skins it is worth (1, or more when earlier holes carried into it).
  skins?: number;
  // On a won hole: the tie on the lowest net score was settled by the lowest gross.
  grossBreak?: true;
  // On a tied or unwinnable hole: its skin goes on to the next hole (carry over is on).
  carries?: true;
  // On an open hole whose own scores are all in: it is waiting for an earlier hole to be settled (carry over is on).
  waitingForEarlier?: true;
}

export interface SkinsOutcome {
  holes: SkinsHole[];
  // Skins won by each player who won any.
  won: Record<string, number>;
  totalSkins: number;
  // The winner of each skin in hole order (the spare penny goes to the first). A hole worth two skins lists its winner twice.
  winners: string[];
  // Skins still carried after the last hole. Dead once the round has ended; a carry in flight while play goes on.
  carryOut: number;
}

export function computeSkins(input: {
  holesInPlay: number[];
  competitors: SkinsCompetitor[];
  scoring: SkinsScoring;
  // Net games only (ignored in a gross game, where a tie on the score is a tie on the gross too).
  grossBreaksTie?: boolean;
  carryOver?: boolean;
  // The round has ended: nothing more is coming, so no hole waits.
  ended: boolean;
  // Holes that part of the field never got to play (see skins.ts): nobody wins them, whoever else scored them.
  cutShortHoles?: Set<number>;
}): SkinsOutcome {
  const value = (s: SkinsHoleScore) => (input.scoring === 'net' ? s.net : s.gross);
  const breakByGross = input.grossBreaksTie === true && input.scoring === 'net';
  const carryOver = input.carryOver === true;
  const holes: SkinsHole[] = [];
  const won: Record<string, number> = {};
  const winners: string[] = [];
  // Skins waiting on the next hole, and whether an earlier hole is still open (a later one then cannot be settled).
  let carry = 0;
  let blocked = false;

  for (const hole of input.holesInPlay) {
    // A hole part of the field never played is void: it makes no skin, and a carry passes over it.
    if (input.cutShortHoles?.has(hole)) {
      holes.push({ hole, status: 'none', winnerId: null, score: null, leaders: [], waitingOn: 0, cutShort: true });
      continue;
    }
    const scored = input.competitors.filter((c) => c.scores.has(hole));
    const waitingOn = input.ended ? 0 : input.competitors.filter((c) => c.stillPlaying && !c.scores.has(hole)).length;
    // A pickup is an assigned number, not a score: it can neither win a skin nor tie one.
    const real = scored.filter((c) => !c.scores.get(hole)!.pickup);
    const best = real.length > 0 ? Math.min(...real.map((c) => value(c.scores.get(hole)!))) : null;
    let leaders = best === null ? [] : real.filter((c) => value(c.scores.get(hole)!) === best).map((c) => c.id).sort();

    let status: SkinsHole['status'];
    if (waitingOn > 0 || (!input.ended && scored.length === 0)) status = 'open';
    else if (scored.length < 2 || leaders.length === 0) status = 'none';
    else status = leaders.length === 1 ? 'won' : 'tied';

    let grossBreak = false;
    if (status === 'tied' && breakByGross) {
      const gross = Math.min(...leaders.map((id) => input.competitors.find((c) => c.id === id)!.scores.get(hole)!.gross));
      const lowest = leaders.filter((id) => input.competitors.find((c) => c.id === id)!.scores.get(hole)!.gross === gross);
      if (lowest.length === 1) {
        status = 'won';
        grossBreak = true;
        leaders = lowest;
      }
    }

    // With carry over, a hole cannot be settled while an earlier one is still open: what it is worth depends on it.
    const behind = carryOver && blocked && status !== 'open';
    if (status === 'open' || behind) {
      if (carryOver) blocked = true;
      const open: SkinsHole = { hole, status: 'open', winnerId: null, score: best, leaders: status === 'none' ? [] : leaders, waitingOn };
      if (behind) open.waitingForEarlier = true;
      holes.push(open);
      continue;
    }

    const winnerId = status === 'won' ? leaders[0] : null;
    const entry: SkinsHole = { hole, status, winnerId, score: status === 'none' ? null : best, leaders: status === 'none' ? [] : leaders, waitingOn };
    if (winnerId) {
      const worth = 1 + carry;
      carry = 0;
      for (let i = 0; i < worth; i++) winners.push(winnerId);
      won[winnerId] = (won[winnerId] ?? 0) + worth;
      entry.skins = worth;
      if (grossBreak) entry.grossBreak = true;
    } else if (carryOver && scored.length > 0) {
      // Played and not won: its skin goes on. A hole nobody scored at all (the round ended before it) makes no skin.
      carry += 1;
      entry.carries = true;
    }
    holes.push(entry);
  }
  return { holes, won, totalSkins: winners.length, winners, carryOut: carry };
}

export interface SkinsBalance {
  // What this player put in, and what comes back to them.
  paidIn: number;
  winnings: number;
  // winnings - paidIn. The balances of a pot always add up to zero.
  net: number;
}

export interface EntryPot {
  potCents: number;
  // What one skin is worth; 0 while no skin has been won.
  perSkinCents: number;
  balances: Record<string, SkinsBalance>;
}

// The entry pot: everyone in puts in one entry, and the pot is split across the skins won. With no skin won, every
// entry goes back. A pot that does not split evenly gives the spare pennies to whoever won the earliest skin.
export function splitEntryPot(input: { entryCents: number; playerIds: string[]; winners: string[]; refund?: boolean }): EntryPot {
  const ids = [...new Set(input.playerIds)].sort();
  const potCents = input.entryCents * ids.length;
  const winners = input.refund ? [] : input.winners.filter((id) => ids.includes(id));
  const perSkinCents = winners.length > 0 ? Math.floor(potCents / winners.length) : 0;
  const spare = winners.length > 0 ? potCents - perSkinCents * winners.length : 0;
  const balances: Record<string, SkinsBalance> = {};
  for (const id of ids) {
    const count = winners.filter((w) => w === id).length;
    const winnings = winners.length === 0 ? input.entryCents : count * perSkinCents + (winners[0] === id ? spare : 0);
    balances[id] = { paidIn: input.entryCents, winnings, net: winnings - input.entryCents };
  }
  return { potCents, perSkinCents, balances };
}

// ---- who is in ------------------------------------------------------------------------------------------------

export interface SkinsAnswer {
  in: boolean;
  by: string;
  // The organizer answering for someone else (or on the Start screen). It stands whenever it was given.
  byAdmin: boolean;
  atMs: number;
}

export interface SkinsEntrant {
  in: boolean;
  // player: their own answer. admin: the organizer's. default: nobody answered. everyone: skins are mandatory.
  source: 'player' | 'admin' | 'default' | 'everyone';
}

// Whether one player is in, as of the lock. A player's own change typed or tapped after the lock does not count (this
// is what stops someone with no signal from scoring a few holes and then opting in). An organizer's answer always
// counts. `inFieldAtStart` is false for someone added after play began: they cannot join a "players choose" game.
export function resolveEntrant(input: {
  settings: Pick<SkinsSettings, 'participation' | 'unanswered'>;
  answers: SkinsAnswer[];
  lockAtMs: number | null;
  inFieldAtStart: boolean;
}): SkinsEntrant {
  if (input.settings.participation === 'everyone') return { in: true, source: 'everyone' };
  const counted = input.answers
    .filter((a) => a.byAdmin || input.lockAtMs === null || a.atMs <= input.lockAtMs)
    .sort((a, b) => a.atMs - b.atMs);
  // An organizer's answer is final: a player's own answer only counts where the organizer has not given one.
  const fromAdmin = counted.filter((a) => a.byAdmin);
  const decisive = fromAdmin.length > 0 ? fromAdmin : counted;
  const last = decisive[decisive.length - 1];
  if (last) return { in: last.in, source: last.byAdmin ? 'admin' : 'player' };
  // Before play starts nobody is defaulted yet: unanswered is unanswered.
  const started = input.lockAtMs !== null;
  return { in: started && input.inFieldAtStart && input.settings.unanswered === 'in', source: 'default' };
}

// A phone clock that is far behind must not wipe out everyone's answers: the lock is never pulled back further than
// this from the moment the server hears about the score (no round, with no signal at all, is longer).
export const MAX_LOCK_BACKDATE_MS = 12 * 60 * 60 * 1000;

export function lockTimeFor(typedAtMs: number, receivedAtMs: number): number {
  return Math.max(Math.min(typedAtMs, receivedAtMs), receivedAtMs - MAX_LOCK_BACKDATE_MS);
}
