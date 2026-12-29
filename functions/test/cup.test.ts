import { describe, expect, it } from 'vitest';

import { aggregateRoundPool, cupAnnouncements, cupState, matchRoundPool, matchTeamLines, MatchIn } from '../src/teamRules';

const t = (teamId: string, points: number, remaining: number) => ({ teamId, points, remaining });

describe('cupState', () => {
  it('is open while a rival can still pass the leader', () => {
    expect(cupState([t('A', 5, 4), t('B', 4, 4)])).toEqual({ state: 'open', leaderTeamId: null });
    expect(cupState([t('A', 0, 8), t('B', 0, 8)]).state).toBe('open');
    expect(cupState([t('A', 5, 4)]).state).toBe('open');
  });

  it('is open when the top teams are level with points to play', () => {
    expect(cupState([t('A', 5, 4), t('B', 5, 4)]).state).toBe('open');
  });

  it('is dormant when the leader cannot lose but a rival can still tie', () => {
    // 14 of 28: the holder keeps the cup at 14 all.
    expect(cupState([t('A', 14, 2), t('B', 12, 2)])).toEqual({ state: 'dormant', leaderTeamId: 'A' });
  });

  it('is won once no rival can reach the leader, with points still to play', () => {
    expect(cupState([t('A', 14.5, 2), t('B', 11, 2)])).toEqual({ state: 'won', leaderTeamId: 'A' });
  });

  it('with three teams, every rival has to be out of reach', () => {
    expect(cupState([t('A', 10, 2), t('B', 7, 2), t('C', 7, 4)]).state).toBe('open');
    expect(cupState([t('A', 11, 2), t('B', 7, 2), t('C', 7, 4)])).toEqual({ state: 'dormant', leaderTeamId: 'A' });
    expect(cupState([t('A', 12, 2), t('B', 7, 2), t('C', 7, 4)])).toEqual({ state: 'won', leaderTeamId: 'A' });
  });

  it('is decided when nothing is left to play, or level', () => {
    expect(cupState([t('A', 9, 0), t('B', 7, 0)])).toEqual({ state: 'won', leaderTeamId: 'A' });
    expect(cupState([t('A', 8, 0), t('B', 8, 0)])).toEqual({ state: 'tied', leaderTeamId: null });
    expect(cupState([t('A', 0, 0), t('B', 0, 0)]).state).toBe('open');
  });
});

describe('cupAnnouncements', () => {
  const none = { dormant: null, decided: null };

  it('announces each state once for the team', () => {
    const dormant = { state: 'dormant' as const, leaderTeamId: 'A' };
    const first = cupAnnouncements(dormant, none);
    expect(first.announce).toEqual([{ kind: 'dormant', leaderTeamId: 'A' }]);
    expect(cupAnnouncements(dormant, first.announced).announce).toEqual([]);
    const won = cupAnnouncements({ state: 'won', leaderTeamId: 'A' }, first.announced);
    expect(won.announce).toEqual([{ kind: 'decided', leaderTeamId: 'A' }]);
    expect(cupAnnouncements({ state: 'won', leaderTeamId: 'A' }, won.announced).announce).toEqual([]);
  });

  it('going straight to won does not also say dormant', () => {
    const r = cupAnnouncements({ state: 'won', leaderTeamId: 'A' }, none);
    expect(r.announce).toEqual([{ kind: 'decided', leaderTeamId: 'A' }]);
    expect(cupAnnouncements({ state: 'dormant', leaderTeamId: 'A' }, r.announced).announce).toEqual([]);
  });

  it('announces again after a correction takes it back', () => {
    const won = cupAnnouncements({ state: 'won', leaderTeamId: 'A' }, none).announced;
    const reopened = cupAnnouncements({ state: 'open', leaderTeamId: null }, won);
    expect(reopened.announced).toEqual(none);
    expect(cupAnnouncements({ state: 'won', leaderTeamId: 'A' }, reopened.announced).announce).toEqual([{ kind: 'decided', leaderTeamId: 'A' }]);
  });

  it('announces a finished tie, once', () => {
    const r = cupAnnouncements({ state: 'tied', leaderTeamId: null }, none);
    expect(r.announce).toEqual([{ kind: 'decided', leaderTeamId: null }]);
    expect(cupAnnouncements({ state: 'tied', leaderTeamId: null }, r.announced).announce).toEqual([]);
  });
});

describe('the part that sealed a match', () => {
  const teamOf = (id: string) => ({ a1: 'A', b1: 'B' }[id as 'a1'] ?? null);
  const match = (over: Partial<MatchIn>): MatchIn => ({
    groupId: 'g',
    matchId: 'm',
    sides: [{ playerIds: ['a1'] }, { playerIds: ['b1'] }],
    segments: null,
    ...over,
  });

  it('credits whose score won the hole that ended it, and says how it ended', () => {
    const holes = Array.from({ length: 18 }, (_, i) => i + 1);
    const [line] = matchTeamLines(
      [
        match({
          segments: [{ key: 'total', value: 1, state: 'won', leader: 0, thru: 16, points: [1, 0], holes, margin: '3&2' }],
          holeResults: [{ hole: 16, winner: 0, counted: ['a1', 'b1'] }],
        }),
      ],
      teamOf,
      [1],
    );
    expect(line.settled).toEqual([{ key: 'total', winnerSide: 0, winnerTeamId: 'A', margin: '3&2', hole: 16, playerId: 'a1', winnerIds: ['a1'], loserIds: ['b1'] }]);
  });

  it('has no hole or player for a part that was halved, decided by the organizer or unfinished', () => {
    const [line] = matchTeamLines([match({ segments: [{ key: 'total', value: 1, state: 'halved', leader: null, thru: 18, points: [0.5, 0.5], holes: [1, 2] }] })], teamOf, [1]);
    expect(line.settled).toEqual([{ key: 'total', winnerSide: null, winnerTeamId: null, margin: null, hole: null, playerId: null, winnerIds: [], loserIds: [] }]);
    const [open] = matchTeamLines([match({ segments: [{ key: 'total', value: 1, state: 'inProgress', leader: 0, thru: 5, points: null }] })], teamOf, [1]);
    expect(open.settled).toEqual([]);
  });
});

describe('the points a round can hand out', () => {
  const line = (points: [number, number], unsettled: number, counts = true) =>
    ({ groupId: 'g', matchId: 'm', teams: counts ? (['a', 'b'] as [string, string]) : null, problem: null, points, projected: points, unsettled, settled: [] }) as const;

  it('adds settled and still-to-play points of the matches that count', () => {
    expect(matchRoundPool([line([1, 0], 0), line([0.5, 0.5], 0), line([0, 0], 1), line([0, 0], 2, false)] as never)).toBe(3);
  });

  it('is what the places pay while a round is on, and what was paid once it has ended', () => {
    expect(aggregateRoundPool([3, 1], 2, false, {})).toBe(4);
    expect(aggregateRoundPool([3, 1, 1], 2, false, {})).toBe(4);
    expect(aggregateRoundPool([3, 1], 2, true, { a: 2, b: 2 })).toBe(4);
    expect(aggregateRoundPool([2], 3, false, {})).toBe(2);
  });
});
