import { describe, expect, it } from 'vitest';

import { evaluateMatch, MATCH_OFF, MatchInput, MatchPlayer, matchSettingsOf, playOrder, segmentPlan } from '../src/matchRules';

// Worked examples for match play (docs/match-play-design.md).

const holes18 = Array.from({ length: 18 }, (_, i) => i + 1);
const holes9 = holes18.slice(0, 9);
const strokeIndex = new Map(holes18.map((h) => [h, h])); // the hole ranking is the hole number, to keep examples readable

function player(id: string, strokes: (number | null)[], opts: { playing?: number | null; active?: boolean; pickups?: number[]; first?: number } = {}): MatchPlayer {
  const scores = new Map<number, { strokes: number; kind: 'played' | 'pickup' }>();
  strokes.forEach((s, i) => {
    if (s === null) return;
    const hole = (opts.first ?? 1) + i;
    scores.set(hole, { strokes: s, kind: opts.pickups?.includes(hole) ? 'pickup' : 'played' });
  });
  return { id, playing: opts.playing === undefined ? 0 : opts.playing, scores, active: opts.active ?? true };
}

function run(players: MatchPlayer[], sides: [string[], string[]], extra: Partial<MatchInput> = {}) {
  return evaluateMatch({
    sides,
    players: new Map(players.map((p) => [p.id, p])),
    holesInPlay: holes18,
    strokeIndex,
    holesPlanned: 18,
    teeHole: 1,
    settings: { ...MATCH_OFF, enabled: true, scoring: 'gross' },
    concessions: new Map(),
    ended: false,
    decisions: {},
    ...extra,
  });
}

const par = (n: number, value = 4) => Array.from({ length: n }, () => value);

describe('settings', () => {
  it('reads defaults for a round with no match settings', () => {
    expect(matchSettingsOf({}).enabled).toBe(false);
    expect(matchSettingsOf({ match: { enabled: true } })).toEqual({
      enabled: true,
      scoring: 'net',
      pointsMode: 'one',
      values: { front: 1, back: 1, total: 1 },
      allowance: 1,
      stakeCents: 0,
    });
  });

  it('ignores nonsense values', () => {
    const s = matchSettingsOf({ match: { enabled: true, scoring: 'gross', pointsMode: 'three', values: { front: -2, back: 'x', total: 2 }, allowance: 5 } });
    expect(s).toMatchObject({ scoring: 'gross', pointsMode: 'three', values: { front: 1, back: 1, total: 2 }, allowance: 1 });
  });
});

describe('play order and parts', () => {
  it('starts at the group starting hole and wraps round', () => {
    expect(playOrder(holes18, 10)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(playOrder([1, 2, 4, 5], 3)).toEqual([4, 5, 1, 2]);
    expect(playOrder(holes18, 1)).toEqual(holes18);
  });

  it('one-point mode and nine-hole rounds have a single whole-round part', () => {
    const settings = { ...MATCH_OFF, enabled: true, pointsMode: 'three' as const, values: { front: 1, back: 1, total: 2 } };
    expect(segmentPlan(holes9, 9, settings).map((s) => [s.key, s.value])).toEqual([['total', 2]]);
    expect(segmentPlan(holes18, 18, { ...settings, pointsMode: 'one' }).map((s) => s.key)).toEqual(['total']);
  });

  it('three-point mode on 18 holes splits by hole number, wherever the group starts', () => {
    const settings = { ...MATCH_OFF, enabled: true, pointsMode: 'three' as const };
    const plan = segmentPlan(playOrder(holes18, 10), 18, settings);
    expect(plan.map((s) => s.key)).toEqual(['front', 'back', 'total']);
    expect(plan[0].holes).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(plan[1].holes[0]).toBe(10);
    expect(plan[2].holes[0]).toBe(10);
  });
});

describe('a hole', () => {
  it('the lower score wins and equal scores halve', () => {
    const r = run([player('a', [4, 5, 4]), player('b', [5, 5, 3])], [['a'], ['b']]);
    expect(r.holes.slice(0, 3).map((h) => h.winner)).toEqual([0, null, 1]);
    expect(r.segments[0]).toMatchObject({ thru: 3, leader: null, lead: 0, state: 'inProgress', text: 'All square thru 3' });
  });

  it('is not decided until both sides have scored it', () => {
    const r = run([player('a', [4, 4]), player('b', [4])], [['a'], ['b']]);
    expect(r.holes[1].complete).toBe(false);
    expect(r.segments[0].thru).toBe(1);
  });

  it('a real score beats a pickup at equal strokes', () => {
    const r = run([player('a', [8], { pickups: [1] }), player('b', [8])], [['a'], ['b']]);
    expect(r.holes[0].winner).toBe(1);
    const both = run([player('a', [8], { pickups: [1] }), player('b', [8], { pickups: [1] })], [['a'], ['b']]);
    expect(both.holes[0].winner).toBeNull();
  });
});

describe('handicap strokes', () => {
  it('everyone plays off the lowest handicap, on the hardest holes', () => {
    const settings = { ...MATCH_OFF, enabled: true, scoring: 'net' as const };
    const r = run([player('a', par(18), { playing: 4 }), player('b', par(18), { playing: 7 })], [['a'], ['b']], { settings });
    expect(r.strokes).toEqual({ a: 0, b: 3 });
    // The same gross score on every hole: b gets a stroke on the three hardest holes and wins them.
    expect(r.holes.slice(0, 5).map((h) => h.winner)).toEqual([1, 1, 1, null, null]);
    expect(r.holes[0].nets).toEqual([4, 3]);
  });

  it('the allowance scales the difference', () => {
    const settings = { ...MATCH_OFF, enabled: true, scoring: 'net' as const, allowance: 0.9 };
    const r = run([player('a', [4], { playing: 0 }), player('b', [4], { playing: 10 })], [['a'], ['b']], { settings });
    expect(r.strokes.b).toBe(9);
  });

  it('a gross match gives no strokes, and a missing handicap in a net match counts as 0 and is reported', () => {
    const gross = run([player('a', [4], { playing: 0 }), player('b', [4], { playing: 9 })], [['a'], ['b']]);
    expect(gross.strokes).toEqual({ a: 0, b: 0 });
    const net = run([player('a', [4], { playing: null }), player('b', [4], { playing: 2 })], [['a'], ['b']], { settings: { ...MATCH_OFF, enabled: true } });
    expect(net.handicapMissing).toEqual(['a']);
    expect(net.strokes).toEqual({ a: 0, b: 2 });
  });
});

describe('best ball', () => {
  it('each side counts its better score and says whose ball it was', () => {
    const r = run(
      [player('a', [5, 4]), player('b', [4, 6]), player('c', [5, 5]), player('d', [6, 4])],
      [['a', 'b'], ['c', 'd']],
    );
    expect(r.holes[0]).toMatchObject({ nets: [4, 5], counted: ['b', 'c'], winner: 0 });
    expect(r.holes[1]).toMatchObject({ nets: [4, 4], counted: ['a', 'd'], winner: null });
  });

  it('waits for both partners, so a hole is never decided on half the information', () => {
    const r = run([player('a', [5]), player('b', []), player('c', [4]), player('d', [4])], [['a', 'b'], ['c', 'd']]);
    expect(r.holes[0].complete).toBe(false);
  });

  it('does not wait for a partner who has left', () => {
    const r = run([player('a', [5]), player('b', [], { active: false }), player('c', [4]), player('d', [4])], [['a', 'b'], ['c', 'd']]);
    expect(r.holes[0]).toMatchObject({ complete: true, winner: 1 });
  });

  it('once the round has ended, each side needs just one score', () => {
    const r = run([player('a', [5]), player('b', []), player('c', [4]), player('d', [4])], [['a', 'b'], ['c', 'd']], { ended: true });
    expect(r.holes[0].complete).toBe(true);
  });
});

describe('a concession', () => {
  it('gives the hole to the other side whatever the scores say', () => {
    // a made a 3 and b a 6, but a conceded: b wins the hole.
    const r = run([player('a', [3]), player('b', [6])], [['a'], ['b']], { concessions: new Map([[1, 0 as const]]) });
    expect(r.holes[0]).toMatchObject({ complete: true, winner: 1, via: 'concession', conceded: 0, nets: [3, 6] });
    expect(r.segments[0]).toMatchObject({ leader: 1, lead: 1, thru: 1 });
  });

  it('works before anybody has scored the hole, and the player may still be given a mulligan score', () => {
    const r = run([player('a', []), player('b', [])], [['a'], ['b']], { concessions: new Map([[1, 1 as const]]) });
    expect(r.holes[0]).toMatchObject({ complete: true, winner: 0, via: 'concession' });
    // A concession beats the best ball too.
    const bb = run(
      [player('a', [3]), player('b', [3]), player('c', [6]), player('d', [7])],
      [['a', 'b'], ['c', 'd']],
      { concessions: new Map([[1, 0 as const]]) },
    );
    expect(bb.holes[0].winner).toBe(1);
  });

  it('does not touch the players own scores', () => {
    const a = player('a', [3]);
    run([a, player('b', [6])], [['a'], ['b']], { concessions: new Map([[1, 0 as const]]) });
    expect(a.scores.get(1)).toEqual({ strokes: 3, kind: 'played' });
  });
});

describe('closing a match out', () => {
  it('ends when a side is ahead by more than the holes left, and later holes no longer count', () => {
    // a wins holes 1 to 3, then every hole is halved.
    const a = [3, 3, 3, ...par(15)];
    const b = [4, 4, 4, ...par(15)];
    const r = run([player('a', a), player('b', b)], [['a'], ['b']]);
    expect(r.segments[0]).toMatchObject({ state: 'won', leader: 0, lead: 3, thru: 16, remaining: 2, margin: '3&2', text: 'Won 3&2' });
    expect(r.points).toEqual([1, 0]);
  });

  it('is dormie when the lead equals the holes left, and not yet won', () => {
    const a = [3, 3, 3, ...par(12)];
    const b = [4, 4, 4, ...par(12)];
    const r = run([player('a', a), player('b', b)], [['a'], ['b']]);
    expect(r.segments[0]).toMatchObject({ state: 'inProgress', dormie: true, thru: 15, remaining: 3, text: '3 UP thru 15 (dormie)' });
    expect(r.points).toEqual([0, 0]);
  });

  it('a match that goes the distance is won by 1 UP, or halved', () => {
    const one = run([player('a', [3, ...par(17)]), player('b', [4, ...par(17)])], [['a'], ['b']]);
    expect(one.segments[0]).toMatchObject({ state: 'won', margin: '1 UP', thru: 18 });
    const halved = run([player('a', par(18)), player('b', par(18))], [['a'], ['b']]);
    expect(halved.segments[0]).toMatchObject({ state: 'halved', text: 'Halved' });
    expect(halved.points).toEqual([0.5, 0.5]);
  });

  it('stops counting at the first hole that is not decided', () => {
    const r = run([player('a', [3, 3, null, 3, 3, 3, 3]), player('b', [4, 4, null, 4, 4, 4, 4])], [['a'], ['b']]);
    expect(r.segments[0]).toMatchObject({ thru: 2, lead: 2, state: 'inProgress' });
  });
});

describe('front, back and total', () => {
  const settings = { ...MATCH_OFF, enabled: true, scoring: 'gross' as const, pointsMode: 'three' as const };

  it('scores the three parts separately from the same holes', () => {
    // a wins every hole on the front, then every back hole is halved.
    const a = [3, 3, 3, 3, 3, 3, 3, 3, 3, ...par(9)];
    const b = [4, 4, 4, 4, 4, 4, 4, 4, 4, ...par(9)];
    const r = run([player('a', a), player('b', b)], [['a'], ['b']], { settings });
    const [front, back, total] = r.segments;
    expect(front).toMatchObject({ key: 'front', state: 'won', margin: '5&4', thru: 5 });
    expect(back).toMatchObject({ key: 'back', state: 'halved', thru: 9 });
    expect(total).toMatchObject({ key: 'total', state: 'won', margin: '9&8', thru: 10 });
    expect(r.points).toEqual([1 + 0.5 + 1, 0 + 0.5 + 0]);
  });

  it('values can differ by part', () => {
    const a = [3, ...par(17)];
    const b = [4, ...par(17)];
    const r = run([player('a', a), player('b', b)], [['a'], ['b']], { settings: { ...settings, values: { front: 1, back: 1, total: 2 } } });
    expect(r.segments.map((s) => [s.key, s.value, s.points])).toEqual([
      ['front', 1, [1, 0]],
      ['back', 1, [0.5, 0.5]],
      ['total', 2, [2, 0]],
    ]);
  });

  it('a nine-hole round has just the one part, worth the total value', () => {
    const r = run([player('a', [3, ...par(8)]), player('b', [4, ...par(8)])], [['a'], ['b']], {
      settings: { ...settings, values: { front: 1, back: 1, total: 3 } },
      holesInPlay: holes9,
      holesPlanned: 9,
    });
    expect(r.segments.map((s) => [s.key, s.points])).toEqual([['total', [3, 0]]]);
  });

  it('a group that starts on the back nine plays its back nine first', () => {
    const r = run([player('a', par(9), { first: 10 }), player('b', [5, ...par(8)], { first: 10 })], [['a'], ['b']], { settings, teeHole: 10 });
    expect(r.segments.find((s) => s.key === 'back')).toMatchObject({ thru: 9, state: 'won', margin: '1 UP' });
    expect(r.segments.find((s) => s.key === 'front')).toMatchObject({ thru: 0, state: 'notStarted' });
  });
});

describe('an unfinished match', () => {
  // Six holes played, a 2 UP, then the round ends.
  const scores = () => [player('a', [3, 3, ...par(4)]), player('b', [4, 4, ...par(4)])];

  it('waits for the organizer, with no points until they decide', () => {
    const r = run(scores(), [['a'], ['b']], { ended: true });
    expect(r.segments[0]).toMatchObject({ state: 'unfinished', needsDecision: true, points: null, thru: 6, leader: 0, lead: 2 });
    expect(r.pending).toEqual(['total']);
    expect(r.points).toEqual([0, 0]);
  });

  it('the organizer can give the point to the leader, halve it, or drop it', () => {
    const leader = run(scores(), [['a'], ['b']], { ended: true, decisions: { total: 'leader' } });
    expect(leader.segments[0].points).toEqual([1, 0]);
    expect(leader.pending).toEqual([]);
    const halve = run(scores(), [['a'], ['b']], { ended: true, decisions: { total: 'halve' } });
    expect(halve.segments[0].points).toEqual([0.5, 0.5]);
    const drop = run(scores(), [['a'], ['b']], { ended: true, decisions: { total: 'drop' } });
    expect(drop.segments[0]).toMatchObject({ points: [0, 0], needsDecision: false });
  });

  it('"leader" on a level match is a halve', () => {
    const r = run([player('a', par(6)), player('b', par(6))], [['a'], ['b']], { ended: true, decisions: { total: 'leader' } });
    expect(r.segments[0].points).toEqual([0.5, 0.5]);
  });

  it('only the parts that did not finish need a decision', () => {
    const settings = { ...MATCH_OFF, enabled: true, scoring: 'gross' as const, pointsMode: 'three' as const };
    // The front nine is played out (a wins it by one); the back nine never starts.
    const r = run([player('a', [3, ...par(8)]), player('b', [4, ...par(8)])], [['a'], ['b']], { settings, ended: true });
    expect(r.segments.map((s) => [s.key, s.state])).toEqual([
      ['front', 'won'],
      ['back', 'unfinished'],
      ['total', 'unfinished'],
    ]);
    expect(r.pending).toEqual(['back', 'total']);
    expect(r.points).toEqual([1, 0]);
  });
});
