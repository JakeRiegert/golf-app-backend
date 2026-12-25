import { DocumentReference, FieldValue, Transaction } from 'firebase-admin/firestore';

import { CATEGORY_OF_TYPE } from './activity';
import { UsageTracker } from './usage';


// A score typed before the round ended but delivered after it is kept and flagged. The group is told, but one phone
// that was offline for a whole round must not bury the feed under eighteen items, so the notices from one person
// for one round share one event whose count and hole list grow.
export async function planLateScoreNotice(
  tx: Transaction,
  tournamentRef: DocumentReference,
  roundId: string,
  enteredBy: string,
  usage: UsageTracker,
): Promise<{ apply: (playerId: string, hole: number) => void }> {
  const ref = tournamentRef.collection('activity').doc(`late_${roundId}_${enteredBy}`);
  const snap = await tx.get(ref);
  usage.read();
  return {
    apply(playerId: string, hole: number) {
      const entry = `${playerId}:${hole}`;
      if (snap.exists) {
        tx.update(ref, { 'data.count': FieldValue.increment(1), 'data.entries': FieldValue.arrayUnion(entry), at: FieldValue.serverTimestamp() });
      } else {
        tx.create(ref, {
          type: 'late_score_added',
          category: CATEGORY_OF_TYPE.late_score_added,
          actorId: enteredBy,
          targetPlayerId: null,
          level: 'all',
          changes: {},
          data: { roundId, count: 1, entries: [entry] },
          at: FieldValue.serverTimestamp(),
        });
      }
      usage.wrote();
    },
  };
}
