/**
 * CHANGING AN EVENT THE WALL ADDED (F7,
 * ISC-64, ISC-65, ISC-146; calendar write plan v3 section 10, release H2).
 *
 * The gates, each before Google is asked, then a read with the wall's key:
 *   1. the id is `family:` and the wall's own shape (`rawWallId`, else 403);
 *   2. its row is `saved` (else 403; a removed one answers so in words);
 *   3. the PIN is the adder's or a parent's (else 403);
 *   4. the parents' switch, the family feed and the writer (`whyNot`, the cap aside);
 *   5. the wall's key reads it: gone is gone (the row becomes `removed`); not
 *      the wall's own mark is a 403; repeating or with guests is a 409 in words.
 * The PATCH carries `If-Match` with the etag that read saw, so an edit made
 * on a phone in between answers 412, "it changed on a phone". A lost answer is
 * settled by a get compared with what was asked, held in memory only.
 */

import type { Actor } from '../../../auth.ts';
import { audit } from '../../../audit.ts';
import { familyService } from '../apple/config.ts';
import type { DB } from '../../../db.ts';
import { forbidden } from '../../../lib/http.ts';
import type { EventRow } from '../sync.ts';
import type { WallMonthEvent } from '../types.ts';
import { askedRow, eventTimes, isStandaloneCalendar, sameAsAsked, wallEventOf, whyNot, type EventFields } from './add.ts';
import { rawWallId } from './ids.ts';
import { ownedRow, releaseEdit, trackEdit } from './settle.ts';
import { deleteMirrorRow, setWallState, wallRow, writeMirrorRow } from './store.ts';
import {
  LostAnswer, WallRefusal, dropToken, getWallEvent, ownedByWall, patchWallEvent, wallToken, writerStatus, type Reply,
} from './writer.ts';

export type EditState = 'changed' | 'removed' | 'gone' | 'not_changed' | 'not_removed' | 'not_sure';
export type EditAnswer = { status: number; body: { state: EditState; id: string; words: string; event?: WallMonthEvent } };
/**
 * Who is changing it. `via` is `undo` only for the Undo of one of Pat's voice
 * adds (`voice.ts`), which takes no PIN: its own gate has already checked the
 * row and the Undo window, so it stands as the adder here.
 */
export type Editor = { actor: Actor; userId: string; parent: boolean; via?: 'wall' | 'undo' };
export type Opened = { id: string; token: string; etag: string };

/** An edit's audit action and via: an Undo is an action of its own. */
export function editAction(editor: Editor, op: 'change' | 'remove'): { action: string; via: 'wall' | 'undo' } {
  return editor.via === 'undo' ? { action: 'calendar.wall.undo', via: 'undo' } : { action: `calendar.wall.${op}`, via: 'wall' };
}

export const answerEdit = (status: number, state: EditState, id: string, words: string, event?: WallMonthEvent): EditAnswer =>
  ({ status, body: { state, id: `family:${id}`, words, ...(event ? { event } : {}) } });

/** One write row for a change or a removal, in flight until its answer. */
export function startEdit(db: DB, id: string, op: 'change' | 'remove', via: 'wall' | 'undo' = 'wall'): number {
  const seq = Number(db.query("INSERT INTO calendar_wall_writes (google_id, op, via, started_at, outcome) VALUES (?, ?, ?, ?, 'in_flight')")
    .run(id, op, via, Date.now()).lastInsertRowid);
  trackEdit(db, seq);
  return seq;
}

export function finishEdit(db: DB, seq: number, outcome: 'done' | 'refused' | 'not_sure'): void {
  db.query('UPDATE calendar_wall_writes SET outcome = ?, answered_at = ? WHERE seq = ?').run(outcome, Date.now(), seq);
  releaseEdit(db, seq);
}

/** The event is already gone from Google: the row becomes a tombstone, records a completed removal write, and forgets it from the mirror. */
function markGone(db: DB, id: string, editor: Editor, action: string): void {
  const at = Date.now();
  const via = editor.via ?? 'wall';
  db.transaction(() => {
    setWallState(db, id, 'removed');
    deleteMirrorRow(db, id);
    db.query("INSERT INTO calendar_wall_writes (google_id, op, via, started_at, answered_at, outcome) VALUES (?, 'remove', ?, ?, ?, 'done')")
      .run(id, via, at, at);
    audit(db, editor.actor, action, id, { via, outcome: 'gone' });
  }).immediate();
}

const refusedAudit = (db: DB, editor: Editor, action: string, id: string, outcome: string) =>
  audit(db, editor.actor, action, id, { via: editor.via ?? 'wall', outcome });

/**
 * The gates in the order above. Returns what the edit needs, or the answer
 * that ends it. A gate's refusal sends nothing to Google.
 */
export async function openEdit(db: DB, payloadId: string, editor: Editor, op: 'change' | 'remove'): Promise<Opened | EditAnswer> {
  const { action } = editAction(editor, op);
  const id = rawWallId(payloadId);
  const row = wallRow(db, id);
  if (row?.state === 'removed') {
    return op === 'remove' ? answerEdit(200, 'removed', id, 'Already removed.') : answerEdit(409, 'gone', id, 'This event was removed.');
  }
  if (row?.state !== 'saved') throw forbidden('the wall changes only events it added and saved');
  if (row.added_by !== editor.userId && !editor.parent) {
    throw forbidden('only the person who added it, or a parent, can change or remove it');
  }
  const why = whyNot(db, Date.now());
  if (why && why.outcome !== 'cap') {
    db.transaction(() => refusedAudit(db, editor, action, id, why.outcome)).immediate();
    return answerEdit(409, op === 'change' ? 'not_changed' : 'not_removed', id, why.words);
  }
  if (isStandaloneCalendar(db)) {
    const local = db.query<EventRow, [string]>('SELECT * FROM calendar_events WHERE id = ?').get(`family:${id}`);
    if (!local) {
      markGone(db, id, editor, action);
      return op === 'remove'
        ? answerEdit(200, 'removed', id, 'It was already gone from the calendar.')
        : answerEdit(200, 'gone', id, 'It is already gone from the calendar.');
    }
    return { id, token: 'standalone', etag: 'standalone' };
  }
  let token: string;
  let reply: Reply;
  try {
    token = await wallToken(db);
    reply = await getWallEvent(db, token, id);
  } catch (error) {
    if (!(error instanceof WallRefusal || error instanceof LostAnswer)) throw error;
    return answerEdit(200, op === 'change' ? 'not_changed' : 'not_removed', id, `${familyService()} did not answer, so nothing changed. Try again in a minute.`);
  }
  const body = reply.body;
  if (reply.status === 404 || reply.status === 410 || (reply.status === 200 && body.status === 'cancelled')) {
    markGone(db, id, editor, action);
    return op === 'remove'
      ? answerEdit(200, 'removed', id, 'It was already gone from the calendar.')
      : answerEdit(200, 'gone', id, 'It is already gone from the calendar.');
  }
  if (reply.status !== 200) {
    return answerEdit(200, op === 'change' ? 'not_changed' : 'not_removed', id, `${familyService()} did not answer, so nothing changed. Try again in a minute.`);
  }
  if (!ownedByWall(body, id)) {
    db.transaction(() => refusedAudit(db, editor, action, id, 'not_ours')).immediate();
    return answerEdit(403, op === 'change' ? 'not_changed' : 'not_removed', id, "That event does not carry the wall's mark, so the wall leaves it alone.");
  }
  const attendees = body.attendees;
  if (body.recurrence !== undefined || body.recurringEventId !== undefined || (Array.isArray(attendees) && attendees.length > 0)) {
    db.transaction(() => refusedAudit(db, editor, action, id, 'repeating_or_guests')).immediate();
    return answerEdit(409, op === 'change' ? 'not_changed' : 'not_removed', id, 'It became a repeating event or has guests. Change it on a phone.');
  }
  if (typeof body.etag !== 'string' || body.etag === '') {
    return answerEdit(200, op === 'change' ? 'not_changed' : 'not_removed', id, `${familyService()} did not say which version this is, so nothing changed.`);
  }
  return { id, token, etag: body.etag };
}

/** Checked again with no await before the fetch: the switch, the feed, the writer. */
export function editGate(db: DB): () => void {
  return () => {
    const why = whyNot(db, Date.now());
    if (why && why.outcome !== 'cap') throw new WallRefusal('refused', why.words, true);
    if (writerStatus(db).state !== 'ready') throw new WallRefusal('refused', "the wall's account is not ready", true);
  };
}

export async function changeEvent(db: DB, payloadId: string, fields: EventFields, editor: Editor): Promise<EditAnswer> {
  const opened = await openEdit(db, payloadId, editor, 'change');
  if ('status' in opened) return opened;
  const { id, token, etag } = opened;
  if (wallRow(db, id)?.state === 'removed') return answerEdit(409, 'gone', id, 'This event was removed.');
  const seq = startEdit(db, id, 'change');
  let closed = false;
  const finish = (outcome: 'done' | 'refused' | 'not_sure', auditOutcome: string, row?: EventRow): EditAnswer | null => db.transaction(() => {
    if (row) {
      const current = wallRow(db, id);
      const newerDone = db.query<{ op: string }, [string, number]>(
        "SELECT op FROM calendar_wall_writes WHERE google_id = ? AND seq > ? AND outcome = 'done' ORDER BY seq DESC LIMIT 1",
      ).get(id, seq);
      if (current?.state !== 'saved' || newerDone?.op === 'remove') {
        finishEdit(db, seq, 'refused');
        closed = true;
        audit(db, editor.actor, 'calendar.wall.change', id, { via: 'wall', outcome: 'gone' });
        return answerEdit(409, 'gone', id, 'This event was removed.');
      }
      if (newerDone?.op === 'change') {
        finishEdit(db, seq, 'refused');
        closed = true;
        audit(db, editor.actor, 'calendar.wall.change', id, { via: 'wall', outcome: 'superseded' });
        return answerEdit(200, 'not_changed', id, 'It changed while saving. Look again.');
      }
      writeMirrorRow(db, row);
    }
    finishEdit(db, seq, outcome);
    closed = true;
    audit(db, editor.actor, 'calendar.wall.change', id, { via: 'wall', outcome: auditOutcome });
    return null;
  }).immediate();
  try {
    if (token === 'standalone' || isStandaloneCalendar(db)) {
      const asked = askedRow(fields);
      const localRow: EventRow = {
        id: `family:${id}`,
        feed_id: 'family',
        title: asked.title,
        location: null,
        all_day: fields.allDay ? 1 : 0,
        start_at: asked.start_at,
        end_at: asked.end_at,
        start_date: asked.start_date,
        end_date: asked.end_date,
        updated_at: new Date().toISOString().replace('Z', '+00:00'),
      };
      const guard = finish('done', 'changed', localRow);
      if (guard) return guard;
      return answerEdit(200, 'changed', id, 'Changed on the family calendar.', wallEventOf(db, localRow));
    }
    let reply: Reply | null = null;
    try {
      reply = await patchWallEvent(db, token, id, { summary: fields.title, ...eventTimes(fields) }, etag, editGate(db));
    } catch (error) {
      if (error instanceof WallRefusal) {
        finish('refused', 'not_changed');
        return answerEdit(200, 'not_changed', id, `Not changed. ${error.message}`);
      }
      if (!(error instanceof LostAnswer)) throw error;
    }
    if (reply) {
      const row = ownedRow(reply, id);
      if (row) {
        const guard = finish('done', 'changed', row);
        if (guard) return guard;
        return answerEdit(200, 'changed', id, 'Changed on the family calendar.', wallEventOf(db, row));
      }
      if (reply.status === 412) {
        finish('refused', 'changed_on_phone');
        return answerEdit(200, 'not_changed', id, 'It changed on a phone. Look again.');
      }
      if (reply.status >= 400 && reply.status < 500) {
        if (reply.status === 401) dropToken();
        finish('refused', 'not_changed');
        return answerEdit(200, 'not_changed', id, `Not changed. ${familyService()} said no.`);
      }
    }
    // No answer, or one that proves nothing: one get, compared with what was asked (askedRow, add.ts).
    try {
      const row = ownedRow(await getWallEvent(db, token, id), id);
      if (row && sameAsAsked(row, askedRow(fields))) {
        const guard = finish('done', 'changed', row);
        if (guard) return guard;
        return answerEdit(200, 'changed', id, 'Changed on the family calendar.', wallEventOf(db, row));
      }
    } catch (error) {
      if (!(error instanceof LostAnswer || error instanceof WallRefusal)) throw error;
    }
    finish('not_sure', 'not_sure');
    return answerEdit(202, 'not_sure', id, 'Not sure it changed. Look again in a minute.');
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
