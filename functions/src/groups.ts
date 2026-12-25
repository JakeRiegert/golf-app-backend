import { DocumentData, DocumentReference, FieldValue, Firestore, Timestamp, Transaction } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';

import { announce, logActivity } from './activity';
import { assertAdmin, requireId, requireTournamentId } from './authz';
import { getDb } from './firestore';
import { MAX_GROUPS_PER_ROUND } from './limits';
import { refreshMatchSafely } from './match';
import { refreshTeamPointsSafely } from './teamPoints';
import { matchSettingsOf } from './matchRules';
import { cleanGroups, GroupInput, MatchSpec, playRange, sameValue, TeamSide } from './roundRules';
import { bestBallConfigOf } from './bestBall';
import { sideFormatOf } from './sideBoard';
import { recomputeStandings } from './standings';
import { ROUND_STATUS } from './rounds';
import { callable, UsageTracker } from './usage';

// Groups: who plays together, and when (docs/rounds-data-model.md, section 2.2).
//   tournaments/{id}/rounds/{roundId}/groups/{groupId}
//     order, playerIds, teeTime (UTC instant or null), teeHole, matches (a list of { id, sides: two { playerIds } objects })
// Written only here (clients read them, security rules). The groups of a round are always replaced as a
// whole, in one transaction, so the list is never half changed.

export interface SetGroupsInput {
  tournamentId?: string;
  roundId?: string;
  groups?: GroupInput[];
}

export interface GroupView {
  id: string;
  order: number;
  playerIds: string[];
  teeTime: string | null;
  teeHole: number;
  matches: MatchSpec[];
  teamSides: TeamSide[];
}

// The same players on a side, in any order.
const samePlayers = (a: string[], b: string[]) => sameValue([...a].sort(), [...b].sort());

// The same pairing: each side holds the same players. Which side is which matters, because a concession names a side.
function samePairing(a: MatchSpec, b: MatchSpec): boolean {
  return a.sides.every((side, i) => sameValue([...side.playerIds].sort(), [...b.sides[i].playerIds].sort()));
}

// Admin: set the round's groups. The list replaces what is there: a group given with its existing id keeps
// that id (and any history), a group without an id is new, and a group left out is removed. Players must be
// on the roster, not withdrawn, and in at most one group; groups hold up to the round's maxGroupSize, may
// differ in size, and may start on any hole in play (a shotgun start). Tee times are optional exact
// instants. Only real changes leave feed events: groups_changed, and tee_time_changed (shown to everyone)
// when a tee time that was already set moves.
export async function setGroups(
  db: Firestore,
  uid: string,
  input: SetGroupsInput,
  usage: UsageTracker,
): Promise<{ groups: GroupView[] }> {
  const tournamentId = requireTournamentId(input.tournamentId);
  const roundId = requireId('roundId', input.roundId);
  if (!Array.isArray(input.groups)) {
    throw new HttpsError('invalid-argument', 'groups must be a list (an empty list removes every group)');
  }

  usage.forTournament(tournamentId);
  const tournamentRef = db.collection('tournaments').doc(tournamentId);
  const roundRef = tournamentRef.collection('rounds').doc(roundId);
  const groupsRef = roundRef.collection('groups');

  let boardStale = false;
  let sidesStale = false;
  let changedGroups = false;
  const result = await db.runTransaction(async (tx) => {
    boardStale = false;
    sidesStale = false;
    changedGroups = false;
    const tournament = await assertAdmin(tx, tournamentRef, uid, usage);
    const roundSnap = await tx.get(roundRef);
    usage.read();
    const round = roundSnap.data();
    if (!round) throw new HttpsError('not-found', 'Round not found in this tournament');
    if (round.status !== ROUND_STATUS.SCHEDULED && round.status !== ROUND_STATUS.LIVE) {
      throw new HttpsError('failed-precondition', `This round is ${round.status}; its groups can no longer be changed`);
    }

    const wanted = cleanGroups(input.groups, {
      maxGroupSize: round.maxGroupSize,
      firstHole: round.firstHole,
      range: playRange(round.firstHole, round.holesPlanned),
      skippedHoles: round.skippedHoles ?? [],
      maxGroups: MAX_GROUPS_PER_ROUND,
    });

    const existing = await tx.get(groupsRef);
    usage.read(existing.size);
    const existingById = new Map(existing.docs.map((doc) => [doc.id, doc.data()]));
    for (const group of wanted) {
      if (group.id !== null && !existingById.has(group.id)) {
        throw new HttpsError('invalid-argument', 'A group id does not belong to this round (leave id out for a new group)');
      }
    }

    // Every player must be on the roster and still playing. A player withdrawn after being grouped stays in
    // the groups of a round that is under way (it is the record of who played), so a group that already has
    // them can still be saved; they cannot be added to a group.
    const alreadyGrouped = new Set(existing.docs.flatMap((doc) => doc.data().playerIds as string[]));
    const playerIds = wanted.flatMap((group) => group.playerIds);
    if (playerIds.length > 0) {
      const refs = playerIds.map((id) => tournamentRef.collection('players').doc(id));
      const entries = await tx.getAll(...refs);
      usage.read(entries.length);
      for (const entry of entries) {
        if (!entry.exists) {
          throw new HttpsError('failed-precondition', "A player in the groups is not on this tournament's roster");
        }
        if (entry.data()?.withdrawn === true && !alreadyGrouped.has(entry.id)) {
          throw new HttpsError('failed-precondition', 'A player in the groups has been removed from the tournament');
        }
      }
    }

    // Once a round is under way, a player who already has a score in it cannot be taken out of its groups: the
    // score would point at a group they are no longer in, and any entry still on a phone for them would be refused.
    // Moving them to another group is fine. (Only players taken out entirely are looked up, so this costs nothing
    // for an ordinary tee-time edit.)
    if (round.status === ROUND_STATUS.LIVE) {
      const stillGrouped = new Set(playerIds);
      for (const id of alreadyGrouped) {
        if (stillGrouped.has(id)) continue;
        const scored = await tx.get(roundRef.collection('scores').where('playerId', '==', id).limit(1));
        usage.read(scored.size);
        // A side's score is stored under the side, so a one-ball round looks at the player's own card instead.
        const cardScored = sideFormatOf(round) ? Object.keys(((await tx.get(roundRef.collection('cards').doc(id))).data()?.holes ?? {}) as object).length > 0 : false;
        usage.read();
        if (!scored.empty || cardScored) {
          throw new HttpsError(
            'failed-precondition',
            'A player who already has scores in this round cannot be taken out of its groups. Move them to another group instead.',
          );
        }
      }
    }

    // Build the new set, and note what actually changed.
    const kept = new Set<string>();
    const writes: { ref: DocumentReference; data: Record<string, unknown>; isNew: boolean }[] = [];
    const views: GroupView[] = [];
    const movedTimes: { groupId: string; from: string | null; to: string | null; playerIds: string[] }[] = [];
    let added = 0;
    let changedCount = 0;

    wanted.forEach((group, index) => {
      const order = index + 1;
      const ref = group.id ? groupsRef.doc(group.id) : groupsRef.doc();
      const previous = group.id ? existingById.get(group.id) : undefined;
      // A match keeps its id while the same players face each other; any other match gets a new one here. A concession
      // points at the id, so it must never follow different players.
      // Matches left out of the input stay as they are, as long as their players are still in the group.
      const keptMatches = ((previous?.matches ?? []) as MatchSpec[]).filter((m) => m.sides.every((side) => side.playerIds.every((id) => group.playerIds.includes(id))));
      const earlier = (previous?.matches ?? []) as MatchSpec[];
      const matches: MatchSpec[] =
        group.matches === null
          ? keptMatches
          : group.matches.map((m) => {
              const known = earlier.find((e) => e.id === m.id);
              return { id: known && samePairing(known, m) ? known.id : groupsRef.doc().id, sides: m.sides };
            });
      // A side keeps its id while the same players are together; sides left out of the input stay as long as their players are in the group.
      const earlierSides = (previous?.teamSides ?? []) as TeamSide[];
      const teamSides: TeamSide[] =
        group.teamSides === null
          ? earlierSides.filter((s) => s.playerIds.every((id) => group.playerIds.includes(id)))
          : group.teamSides.map((s) => {
              const known = earlierSides.find((e) => e.id === s.id && samePlayers(e.playerIds, s.playerIds)) ?? earlierSides.find((e) => samePlayers(e.playerIds, s.playerIds));
              return { id: known ? known.id : groupsRef.doc().id, playerIds: s.playerIds };
            });
      if (group.id) kept.add(group.id);
      const teeTimeMs = group.teeTime ? group.teeTime.getTime() : null;
      const now = {
        order,
        playerIds: group.playerIds,
        teeTimeMs,
        teeHole: group.teeHole,
        matches,
        teamSides,
      };
      const before = previous
        ? {
            order: previous.order as number,
            playerIds: previous.playerIds as string[],
            teeTimeMs: previous.teeTime ? (previous.teeTime as Timestamp).toMillis() : null,
            teeHole: previous.teeHole as number,
            matches: ((previous.matches ?? []) as MatchSpec[]).map((m) => ({ id: m.id, sides: m.sides })),
            teamSides: (previous.teamSides ?? []) as TeamSide[],
          }
        : null;

      if (!before) added += 1;
      else if (!sameValue(before, now)) changedCount += 1;
      if (before && before.teeTimeMs !== null && before.teeTimeMs !== teeTimeMs) {
        movedTimes.push({
          groupId: ref.id,
          from: new Date(before.teeTimeMs).toISOString(),
          to: teeTimeMs === null ? null : new Date(teeTimeMs).toISOString(),
          playerIds: group.playerIds,
        });
      }
      if (!before || !sameValue(before, now)) {
        writes.push({
          ref,
          isNew: !before,
          data: {
            order,
            playerIds: group.playerIds,
            teeTime: group.teeTime ? Timestamp.fromDate(group.teeTime) : null,
            teeHole: group.teeHole,
            matches,
            teamSides,
            ...(before ? {} : { createdAt: FieldValue.serverTimestamp() }),
            updatedAt: FieldValue.serverTimestamp(),
          },
        });
      }
      views.push({
        id: ref.id,
        order,
        playerIds: group.playerIds,
        teeTime: group.teeTime ? group.teeTime.toISOString() : null,
        teeHole: group.teeHole,
        matches,
        teamSides,
      });
    });
    const removed = existing.docs.filter((doc) => !kept.has(doc.id));

    if (writes.length === 0 && removed.length === 0) return { groups: views };
    changedGroups = true;

    // One-ball rounds: an alternate shot side is two partners, and a side that has a score keeps its players.
    const oneBall = sideFormatOf(round);
    if (oneBall) {
      for (const write of writes) {
        const sides = (write.data.teamSides ?? []) as TeamSide[];
        if (oneBall.formatId === 'alternateShot' && sides.some((side) => side.playerIds.length !== 2)) {
          throw new HttpsError('failed-precondition', 'In alternate shot a side is two partners.');
        }
        if (write.isNew) continue;
        const prior = existing.docs.find((d) => d.id === write.ref.id)?.data();
        if (sameValue((prior?.teamSides ?? []) as TeamSide[], sides)) continue;
        const scored = await tx.get(roundRef.collection('sideCards').where('groupId', '==', write.ref.id).limit(1));
        usage.read(scored.size);
        if (!scored.empty) throw new HttpsError('failed-precondition', 'This group has already scored as sides, so its sides can no longer be changed.');
      }
    }

    for (const write of writes) {
      if (write.isNew) tx.create(write.ref, write.data);
      else tx.update(write.ref, write.data);
    }
    for (const doc of removed) tx.delete(doc.ref);
    usage.wrote(writes.length + removed.length);
    // The match board of a round under way is rebuilt below. Touching the round moves its time forward even when the only
    // change is a removed group, which would otherwise leave nothing newer than the board.
    boardStale = round.status === ROUND_STATUS.LIVE && matchSettingsOf(round).enabled;
    sidesStale = round.status === ROUND_STATUS.LIVE && (bestBallConfigOf(round) !== null || sideFormatOf(round) !== null);
    if (boardStale || sidesStale) {
      tx.update(roundRef, { updatedAt: FieldValue.serverTimestamp() });
      usage.wrote();
    }

    const started = Boolean(tournament.startedAt);
    logActivity(tx, tournamentRef, usage, {
      type: 'groups_changed',
      actorId: uid,
      level: announce(started, 'admins'),
      data: {
        roundId,
        number: round.number,
        groups: wanted.length,
        added,
        changed: changedCount,
        removed: removed.length,
      },
    });
    if (movedTimes.length > 0) {
      logActivity(tx, tournamentRef, usage, {
        type: 'tee_time_changed',
        actorId: uid,
        level: 'all',
        data: { roundId, number: round.number, count: movedTimes.length, groups: movedTimes.slice(0, 20) },
      });
    }
    return { groups: views };
  });
  if (sidesStale) await recomputeStandings(db, tournamentId, roundId, usage);
  else if (boardStale) await refreshMatchSafely(db, tournamentId, roundId, usage);
  // Who plays whom decides which team a match counts for.
  if (changedGroups) await refreshTeamPointsSafely(db, tournamentId, roundId, usage);
  return result;
}

// When a player is removed from the roster, take them out of the groups of every round that has not started,
// so a ghost never holds a seat and a later edit of that round's groups is not refused over them. A group
// left with nobody is deleted and the rest are renumbered. Rounds that are live or finished are left as they
// are: they are the record of who played. Reads happen here, in the caller's transaction and before any of its
// writes; the returned apply() does the writes and leaves one groups_changed event per round it touched.
export async function planGroupRemoval(
  tx: Transaction,
  tournamentRef: DocumentReference,
  tournament: DocumentData,
  playerId: string,
  usage: UsageTracker,
): Promise<{ apply: (uid: string) => void }> {
  const rounds = await tx.get(tournamentRef.collection('rounds'));
  usage.read(rounds.size);
  const plans: { number: unknown; roundId: string; groups: FirebaseFirestore.QueryDocumentSnapshot[] }[] = [];
  for (const round of rounds.docs) {
    if (round.data().status !== ROUND_STATUS.SCHEDULED) continue;
    const snap = await tx.get(round.ref.collection('groups'));
    usage.read(snap.size);
    if (!snap.docs.some((doc) => (doc.data().playerIds as string[]).includes(playerId))) continue;
    plans.push({
      number: round.data().number,
      roundId: round.id,
      groups: [...snap.docs].sort((a, b) => (a.data().order as number) - (b.data().order as number)),
    });
  }

  return {
    apply(uid: string) {
      for (const plan of plans) {
        let order = 0;
        let changed = 0;
        let deleted = 0;
        for (const doc of plan.groups) {
          const data = doc.data();
          const before = data.playerIds as string[];
          const after = before.filter((id) => id !== playerId);
          if (after.length === 0) {
            tx.delete(doc.ref);
            deleted += 1;
            continue;
          }
          order += 1;
          const update: Record<string, unknown> = {};
          if (after.length !== before.length) {
            update.playerIds = after;
            // A match names players too; one that loses a player is no longer a match, so it is dropped.
            const matches = ((data.matches ?? []) as MatchSpec[]).filter((m) => !m.sides.some((side) => side.playerIds.includes(playerId)));
            if (matches.length !== ((data.matches ?? []) as MatchSpec[]).length) update.matches = matches;
            // The same for a best ball side.
            const sides = ((data.teamSides ?? []) as TeamSide[]).filter((s) => !s.playerIds.includes(playerId));
            if (sides.length !== ((data.teamSides ?? []) as TeamSide[]).length) update.teamSides = sides;
          }
          if (data.order !== order) update.order = order;
          if (Object.keys(update).length > 0) {
            update.updatedAt = FieldValue.serverTimestamp();
            tx.update(doc.ref, update);
            changed += 1;
          }
        }
        usage.wrote(changed + deleted);
        logActivity(tx, tournamentRef, usage, {
          type: 'groups_changed',
          actorId: uid,
          targetPlayerId: playerId,
          level: announce(Boolean(tournament.startedAt), 'admins'),
          data: { roundId: plan.roundId, number: plan.number, groups: order, added: 0, changed, removed: deleted, reason: 'player_removed' },
        });
      }
    },
  };
}

export const setGroupsCallable = callable<SetGroupsInput, { groups: GroupView[] }>(
  'setGroups',
  async (request, usage, uid) => setGroups(getDb(), uid, request.data ?? {}, usage),
);
