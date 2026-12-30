import { DocumentReference, FieldValue, Transaction } from 'firebase-admin/firestore';

import { UsageTracker } from './usage';

// The activity feed: one append-only document per meaningful change, written inside the same
// transaction as the change itself, so a change and its record can never disagree. It is both the
// announcement feed members see and the audit trail admins keep (blueprint requirement 39).
//
//   tournaments/{id}/activity/{eventId}
//     type              what happened (ACTIVITY_TYPES)
//     actorId           uid of whoever did it
//     targetPlayerId    uid the change is about, or null
//     category          the label members filter and colour the feed by, and the unit notification
//                       muting works on: essentials | changes | roster | scoring | moments (set from
//                       the event's type by CATEGORY_OF_TYPE, so no caller has to remember it)
//     level             who may read it: 'all' roster members, 'affected' the target plus admins,
//                       'admins' admins only (admins can always read everything)
//     changes           { field: { from, to } } for edits, else {}
//     data              small extra facts to show without another read (e.g. a team name), else {}
//     at                server timestamp
//
// Clients can only read it (security rules); there is no way to edit or delete an event. Names are
// not stored, only IDs, so a renamed player is never shown under a stale name.
export type ActivityLevel = 'all' | 'affected' | 'admins';

export const ACTIVITY_TYPES = [
  'tournament_started',
  'tournament_reopened',
  'tournament_updated',
  'teams_created',
  'team_updated',
  'team_assigned',
  'handicap_changed',
  'co_admin_changed',
  'player_joined',
  'player_removed',
  'team_deleted',
  'round_created',
  'round_updated',
  'round_deleted',
  'round_started',
  'groups_changed',
  'tee_time_changed',
  'round_players_changed',
  'round_ended',
  'round_cancelled',
  'score_corrected',
  'playing_handicap_changed',
  'card_incomplete',
  'card_marked_incomplete',
  'late_score_added',
  'own_score_corrected',
  'skins_settings_changed',
  'skins_plan_changed',
  'skins_entry_set',
  'skins_answer_voided',
  'skins_payment_received',
  'skins_payment_undone',
  'skins_money_visibility_changed',
  'group_skins_moved',
  'group_skins_lineup_fixed',
  'group_skins_answers_cleared',
  'match_settings_changed',
  'hole_conceded',
  'concession_undone',
  'match_decision_set',
  'team_competition_changed',
  'round_team_points_changed',
  'team_pot_changed',
  'team_pot_tiebreak_set',
  'cup_dormant',
  'cup_decided',
  'side_hole_story',
] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

// The few user-facing groups every event belongs to (not the event types, which are many and
// internal). essentials: round cancelled or shortened, course or tee time changed, tournament
// suspended or cancelled (none of these exist yet); changes: start and reopen, edits to dates and
// rules, team and handicap changes; roster: joins, removals, teams created, renamed or deleted,
// co-admin changes; scoring and moments arrive with Rounds and scores.
export const ACTIVITY_CATEGORIES = ['essentials', 'changes', 'roster', 'scoring', 'moments'] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

export const CATEGORY_OF_TYPE: Record<ActivityType, ActivityCategory> = {
  tournament_started: 'changes',
  tournament_reopened: 'changes',
  tournament_updated: 'changes',
  team_assigned: 'changes',
  handicap_changed: 'changes',
  teams_created: 'roster',
  team_updated: 'roster',
  team_deleted: 'roster',
  co_admin_changed: 'roster',
  player_joined: 'roster',
  player_removed: 'roster',
  round_created: 'changes',
  round_updated: 'changes',
  round_deleted: 'changes',
  round_started: 'changes',
  groups_changed: 'changes',
  // A published tee time moving is something every player needs to see.
  tee_time_changed: 'essentials',
  round_players_changed: 'changes',
  round_ended: 'changes',
  // A rainout is something every player needs to see.
  round_cancelled: 'essentials',
  playing_handicap_changed: 'changes',
  score_corrected: 'scoring',
  card_incomplete: 'scoring',
  card_marked_incomplete: 'scoring',
  late_score_added: 'scoring',
  // An organizer changing their own score is something everyone should notice.
  own_score_corrected: 'essentials',
  skins_settings_changed: 'changes',
  skins_plan_changed: 'changes',
  skins_entry_set: 'changes',
  group_skins_moved: 'scoring',
  group_skins_lineup_fixed: 'changes',
  group_skins_answers_cleared: 'changes',
  match_settings_changed: 'changes',
  // A concession gives a point away, so everyone in the tournament can see who conceded what.
  hole_conceded: 'scoring',
  concession_undone: 'scoring',
  match_decision_set: 'scoring',
  team_competition_changed: 'changes',
  round_team_points_changed: 'changes',
  team_pot_changed: 'changes',
  team_pot_tiebreak_set: 'essentials',
  cup_dormant: 'essentials',
  cup_decided: 'essentials',
  side_hole_story: 'moments',
  skins_answer_voided: 'changes',
  skins_payment_received: 'changes',
  skins_payment_undone: 'changes',
  skins_money_visibility_changed: 'changes',
};

// What each kind of event means, in plain words for the feed and the help pages. A test fails if a type
// has no description, so a new event can never reach players as a raw type name.
export const ACTIVITY_DESCRIPTIONS: Record<ActivityType, string> = {
  tournament_started: 'The organizer started the tournament. Teams and handicaps are now locked for players.',
  tournament_reopened: 'The organizer reopened the tournament. Players can edit their team and handicap again.',
  tournament_updated: "A tournament detail changed, such as its name, dates, visibility or default round settings.",
  teams_created: 'One or more teams were created.',
  team_updated: 'A team was renamed or its color changed.',
  team_assigned: "A player's team was set or changed.",
  handicap_changed: "A player's handicap was set or changed.",
  co_admin_changed: 'The co-admin was set, changed or removed.',
  player_joined: 'A player joined the tournament.',
  player_removed: 'A player was removed from the tournament.',
  team_deleted: 'A team was deleted.',
  round_created: 'A round was added to the tournament.',
  round_updated: "A round's settings changed, such as its course, holes, group size, scoring or skins.",
  round_deleted: 'A round that had not been played was removed from the tournament.',
  round_started: 'A round started. Scores can now be entered, and the handicaps used for the round are fixed.',
  groups_changed: "A round's groups were set or changed.",
  tee_time_changed: 'A tee time that was already published has moved. Check your group time.',
  round_players_changed: "An organizer set players' tees or check-in for a round. On a live round, check which tee you are playing.",
  round_ended: 'The round ended. Players can no longer change scores; only the organizer can, and every change is posted here.',
  round_cancelled: 'A round was cancelled. Its scores are kept but do not count.',
  score_corrected: 'The organizer corrected a score on a hole. The old and new scores and the reason are shown.',
  playing_handicap_changed: "The organizer changed a player's handicap for this round only. The old and new values are shown.",
  card_incomplete: 'A group finished its card with holes missing. Only organizers see this, so they can fix it.',
  card_marked_incomplete: "The organizer marked a player's card incomplete, or cleared that mark. Incomplete cards have no final position.",
  late_score_added: 'A score typed before the round ended reached the server afterwards and was added. The organizer will check it.',
  own_score_corrected: 'An organizer changed their OWN score. The old and new scores, the reason and any skins or money it moved are shown.',
  skins_settings_changed: "A round's skins were turned on, off or changed. If the terms changed, everyone answers in or out again.",
  skins_plan_changed: 'The organizer set skins for the whole event. Rounds not started take it; answers clear if the terms changed.',
  skins_entry_set: 'The organizer answered in or out of skins for a player.',
  group_skins_answers_cleared: "Someone changed or turned off your group's skins before it started, so your in or out answer was cleared.",
  group_skins_lineup_fixed: "The organizer put a player in or out of a group's skins after it started. Only that game's players and organizers see it.",
  group_skins_moved: 'A correction moved a skin or money inside a playing group. Only the players it moved and the organizers see it.',
  match_settings_changed: "A round's match play was turned on, off or changed (net or gross, the points). The old and new settings are shown.",
  hole_conceded: 'A side conceded a hole in a match. The hole goes to the other side, whatever the scores; the scores themselves stay on the cards.',
  concession_undone: 'A conceded hole was taken back, so the hole is decided by the scores again.',
  match_decision_set: 'The organizer decided how an unfinished part of a match counts: the point to the leader, split, or dropped.',
  team_competition_changed: 'The organizer turned the team competition on or off for the tournament.',
  team_pot_changed: 'The organizer changed how the team pot pays (the split by place, or what a tie for first does).',
  cup_dormant: 'The team in front can no longer lose the cup, though a rival can still tie it.',
  cup_decided: 'The cup was won (or finished level).',
  side_hole_story: 'A side made an eagle or better in a scramble: who hit the drive, the approach and the putt.',
  team_pot_tiebreak_set: 'The organizer named the winner of the tiebreaker for first place in the team pot.',
  round_team_points_changed: "Where a round's team points come from was changed (its matches, or the best scores of each team, or nothing).",
  skins_answer_voided: 'A score typed earlier arrived late, so a skins answer given after it no longer counts.',
  skins_payment_received: 'A skins payment was marked received. Only the payer, the person paid and the organizers see it.',
  skins_payment_undone: 'A skins payment that was marked received was taken back, so it is owed again.',
  skins_money_visibility_changed: 'The organizer turned the skins money board on or off for spectators of a public tournament.',
};

export interface ActivityInput {
  type: ActivityType;
  actorId: string;
  level: ActivityLevel;
  targetPlayerId?: string | null;
  changes?: Record<string, { from: unknown; to: unknown }>;
  data?: Record<string, unknown>;
}

// Firestore rejects undefined, and a missing value reads better as null in the feed.
const nullify = (value: unknown) => (value === undefined ? null : value);

// Must be called after the transaction's reads (Firestore requires reads before writes).
export function logActivity(
  tx: Transaction,
  tournamentRef: DocumentReference,
  usage: UsageTracker,
  event: ActivityInput,
): void {
  const changes = Object.fromEntries(
    Object.entries(event.changes ?? {}).map(([field, { from, to }]) => [field, { from: nullify(from), to: nullify(to) }]),
  );
  tx.create(tournamentRef.collection('activity').doc(), {
    type: event.type,
    category: CATEGORY_OF_TYPE[event.type],
    actorId: event.actorId,
    targetPlayerId: event.targetPlayerId ?? null,
    level: event.level,
    changes,
    data: event.data ?? {},
    at: FieldValue.serverTimestamp(),
  });
  usage.wrote();
}

// Once a tournament has started, every admin change is announced to everyone; before that the
// routine setup edits stay between the admins (and the player they concern, where there is one).
export function announce(started: boolean, beforeStart: ActivityLevel): ActivityLevel {
  return started ? 'all' : beforeStart;
}

// The fields of `after` that differ from `before`, as { field: { from, to } }; empty when nothing
// actually changed (so an edit that changes nothing leaves no event).
export function diff(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, { from: unknown; to: unknown }> {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const field of Object.keys(after)) {
    const from = nullify(before[field]);
    const to = nullify(after[field]);
    if (from !== to) changes[field] = { from, to };
  }
  return changes;
}
