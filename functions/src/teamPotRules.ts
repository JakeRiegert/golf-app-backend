// The team pot (docs/team-competition-design.md, "The team pot"). Pure rules, no Firestore.
//
// Every player on a team who has scored puts in one entry. The pot goes by the final team standings: places pay a percentage
// (default: 1st takes all). Teams tied for a place share the money of the places they span, or, when the organizer chose a
// tiebreaker, the winner of a tie for first takes first place's money and the rest share what is left. A team's share is
// split equally among its players. All in cents; what is paid out is exactly what was paid in.

export const MAX_POT_PLACES = 8;

export interface PotTeam {
  teamId: string;
  points: number;
  // The players of this team who are in the pot (on the team, with a score in at least one round), in any order.
  playerIds: string[];
}

export interface PotSettings {
  entryCents: number;
  // Percent of the pot for 1st, 2nd and so on, whole numbers adding to 100, highest first.
  places: number[];
  tie: 'split' | 'tiebreak';
  // With tie === 'tiebreak': the team the organizer named as winner of the tie for first, once they have.
  tiebreakTeamId: string | null;
}

export interface PotTeamResult {
  teamId: string;
  // 1 for the leader; tied teams share a rank.
  rank: number;
  tied: boolean;
  shareCents: number;
  playerIds: string[];
  // What each of the team's players is paid, before taking off their entry.
  payouts: Record<string, number>;
}

export interface PotResult {
  potCents: number;
  playerCount: number;
  // Nobody has any team points, so every entry goes back.
  returned: boolean;
  // A tiebreaker was asked for and nobody has been named yet: the figures are the split ones for now.
  pending: boolean;
  teams: PotTeamResult[];
  // Each paying player's result, in cents: what they are paid less their entry. Adds up to zero.
  nets: Record<string, number>;
}

export function validPotPlaces(places: unknown): places is number[] {
  if (!Array.isArray(places) || places.length < 1 || places.length > MAX_POT_PLACES) return false;
  let sum = 0;
  for (let i = 0; i < places.length; i++) {
    const p = places[i];
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 0 || p > 100) return false;
    if (i > 0 && p > places[i - 1]) return false;
    sum += p;
  }
  return sum === 100;
}

// `total` cents shared out as evenly as whole cents allow among `ids`; the odd cents go to the first ids in order.
function shareOut(total: number, ids: string[]): Record<string, number> {
  const sorted = [...ids].sort();
  const base = Math.floor(total / sorted.length);
  let extra = total - base * sorted.length;
  const out: Record<string, number> = {};
  for (const id of sorted) {
    out[id] = base + (extra > 0 ? 1 : 0);
    if (extra > 0) extra -= 1;
  }
  return out;
}

export function teamPot(teams: PotTeam[], settings: PotSettings): PotResult {
  const fielded = teams.filter((t) => t.playerIds.length > 0);
  const payers = new Set(fielded.flatMap((t) => t.playerIds));
  const empty: PotResult = { potCents: 0, playerCount: payers.size, returned: false, pending: false, teams: [], nets: {} };
  if (payers.size === 0 || settings.entryCents <= 0) return { ...empty, nets: Object.fromEntries([...payers].map((id) => [id, 0])) };
  const potCents = payers.size * settings.entryCents;
  const nets: Record<string, number> = Object.fromEntries([...payers].map((id) => [id, 0]));

  const ranked = [...fielded].sort((a, b) => b.points - a.points || (a.teamId < b.teamId ? -1 : 1));
  if (ranked[0].points <= 0) {
    return { potCents, playerCount: payers.size, returned: true, pending: false, teams: [], nets };
  }

  // The money of each place, in cents. Whatever rounding leaves over goes to first place.
  const money = settings.places.map((pct) => Math.floor((potCents * pct) / 100));
  money[0] += potCents - money.reduce((a, b) => a + b, 0);
  const placeMoney = (index: number) => money[index] ?? 0;

  const results: PotTeamResult[] = [];
  let pending = false;
  let position = 0;
  while (position < ranked.length) {
    let end = position;
    while (end + 1 < ranked.length && ranked[end + 1].points === ranked[position].points) end += 1;
    const group = ranked.slice(position, end + 1);
    const shares = new Map<string, number>();
    if (group.length === 1) {
      shares.set(group[0].teamId, placeMoney(position));
    } else if (position === 0 && settings.tie === 'tiebreak') {
      const winner = group.find((t) => t.teamId === settings.tiebreakTeamId);
      let rest = group;
      let restFrom = position;
      if (winner) {
        shares.set(winner.teamId, placeMoney(0));
        rest = group.filter((t) => t !== winner);
        restFrom = position + 1;
      } else {
        pending = true;
      }
      let sum = 0;
      for (let i = restFrom; i <= end; i++) sum += placeMoney(i);
      const split = shareOut(sum, rest.map((t) => t.teamId));
      for (const [id, cents] of Object.entries(split)) shares.set(id, cents);
    } else {
      let sum = 0;
      for (let i = position; i <= end; i++) sum += placeMoney(i);
      const split = shareOut(sum, group.map((t) => t.teamId));
      for (const [id, cents] of Object.entries(split)) shares.set(id, cents);
    }
    for (const team of group) {
      const shareCents = shares.get(team.teamId) ?? 0;
      const payouts = shareOut(shareCents, team.playerIds);
      for (const [id, cents] of Object.entries(payouts)) nets[id] += cents;
      const rank = group.length > 1 && position === 0 && settings.tie === 'tiebreak' && team.teamId === settings.tiebreakTeamId ? 1 : position + 1;
      results.push({ teamId: team.teamId, rank, tied: group.length > 1, shareCents, playerIds: [...team.playerIds].sort(), payouts });
    }
    position = end + 1;
  }
  for (const id of Object.keys(nets)) nets[id] -= settings.entryCents;
  return { potCents, playerCount: payers.size, returned: false, pending, teams: results, nets };
}
