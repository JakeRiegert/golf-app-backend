// Match money (docs/match-play-design.md, "Match money"). Pure rules, no Firestore.
//
// An optional stake per player per point, set on the round. Every settled part of every match moves money between the two sides: a side's players
// each win or lose the stake times the difference between the points their side took and the points the other took. So a won one-point match is
// the stake from each loser to each winner, a halved part is nothing, and a part worth two points is worth twice the stake. Sides are the same
// size, so what is won equals what is lost. All in cents.

export interface MoneyPart {
  points: [number, number] | null;
}

export interface MoneyMatch {
  sides: [{ playerIds: string[] }, { playerIds: string[] }];
  segments: MoneyPart[];
}

export interface MatchMoneyResult {
  // Each player in a match: what they have won (positive) or lost (negative) over the parts settled so far.
  nets: Record<string, number>;
  settledParts: number;
}

export function matchMoney(matches: MoneyMatch[], stakeCents: number): MatchMoneyResult {
  const nets: Record<string, number> = {};
  let settledParts = 0;
  for (const m of matches) {
    for (const side of m.sides) for (const id of side.playerIds) nets[id] ??= 0;
    for (const part of m.segments) {
      if (!part.points) continue;
      settledParts += 1;
      const diff = part.points[0] - part.points[1];
      // Rounded on the size of the difference so both sides always see the same amount.
      const cents = Math.round(stakeCents * Math.abs(diff));
      if (cents === 0) continue;
      const winner = diff > 0 ? 0 : 1;
      for (const id of m.sides[winner].playerIds) nets[id] += cents;
      for (const id of m.sides[1 - winner].playerIds) nets[id] -= cents;
    }
  }
  return { nets, settledParts };
}
