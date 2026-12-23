/**
 * REMOVING AN EVENT THE WALL ADDED (F7,
 * ISC-64, ISC-65, ISC-146; calendar write plan v3 section 10, release H2).
 *
 * The same gates as a change (`openEdit`), then a DELETE with `If-Match`.
 * Gone already (2xx, 410, or a get that finds it gone after a lost answer) is
 * removed: the row becomes a tombstone so a sync in flight cannot bring it
 * back, and the mirror forgets it, in one transaction with the audit. A 412 is
 * "it changed on a phone"; a lost answer with the event still there is "not
 * sure it was removed", and the next sync decides.
 */

import { audit } from '../../../audit.ts';
import { familyService } from '../apple/config.ts';
import type { DB } from '../../../db.ts';
import { isStandaloneCalendar } from './add.ts';
import { answerEdit, editAction, editGate, finishEdit, openEdit, startEdit, type EditAnswer, type Editor } from './change.ts';
import { releaseEdit } from './settle.ts';
import { deleteMirrorRow, setWallState, wallRow } from './store.ts';
import { LostAnswer, WallRefusal, deleteWallEvent, dropToken, getWallEvent, type Reply } from './writer.ts';

export async function removeEvent(db: DB, payloadId: string, editor: Editor): Promise<EditAnswer> {
  const opened = await openEdit(db, payloadId, editor, 'remove');
  if ('status' in opened) return opened;
  const { id, token, etag } = opened;
  // The Undo of Pat's voice add (voice.ts) is this same removal, written down as an Undo.
  const { action, via } = editAction(editor, 'remove');
  const seq = startEdit(db, id, 'remove', via);
  let closed = false;
  const removed = (): EditAnswer => {
    db.transaction(() => {
      setWallState(db, id, 'removed');
      deleteMirrorRow(db, id);
      finishEdit(db, seq, 'done');
      closed = true;
      audit(db, editor.actor, action, id, { via, outcome: 'removed' });
    }).immediate();
    return answerEdit(200, 'removed', id, 'Removed from the family calendar.');
  };
  const notRemoved = (outcome: 'refused' | 'not_sure', auditOutcome: string, status: number, words: string): EditAnswer => {
    const alreadyRemoved = db.transaction(() => {
      if (wallRow(db, id)?.state === 'removed') {
        finishEdit(db, seq, 'refused');
        closed = true;
        audit(db, editor.actor, action, id, { via, outcome: 'removed' });
        return true;
      }
      finishEdit(db, seq, outcome);
      closed = true;
      audit(db, editor.actor, action, id, { via, outcome: auditOutcome });
      return false;
    }).immediate();
    if (alreadyRemoved) return answerEdit(200, 'removed', id, 'Already removed.');
    return answerEdit(status, outcome === 'not_sure' ? 'not_sure' : 'not_removed', id, words);
  };
  try {
    if (token === 'standalone' || isStandaloneCalendar(db)) {
      return removed();
    }
    let reply: Reply | null = null;
    try {
      reply = await deleteWallEvent(db, token, id, etag, editGate(db));
    } catch (error) {
      if (error instanceof WallRefusal) return notRemoved('refused', 'not_removed', 200, `Not removed. ${error.message}`);
      if (!(error instanceof LostAnswer)) throw error;
    }
    if (reply) {
      if ((reply.status >= 200 && reply.status < 300) || reply.status === 410) return removed();
      if (reply.status === 412) return notRemoved('refused', 'changed_on_phone', 200, 'It changed on a phone. Look again.');
      if (reply.status >= 400 && reply.status < 500) {
        if (reply.status === 401) dropToken();
        return notRemoved('refused', 'not_removed', 200, `Not removed. ${familyService()} said no.`);
      }
    }
    // No answer, or a busy one: ask whether it is still there.
    try {
      const check = await getWallEvent(db, token, id);
      if (check.status === 404 || check.status === 410 || (check.status === 200 && check.body.status === 'cancelled')) return removed();
    } catch (error) {
      if (!(error instanceof LostAnswer || error instanceof WallRefusal)) throw error;
    }
    return notRemoved('not_sure', 'not_sure', 202, 'Not sure it was removed. Look again in a minute.');
  } finally {
    if (!closed) {
      try {
        finishEdit(db, seq, 'not_sure');
      } catch {
        releaseEdit(db, seq);
      }
    }
  }
}
