/**
 * PAT'S VOICE ADD AND ITS UNDO (F7 ISC-63,
 * F13 ISC-124, ISC-142; calendar write plan v3 section 13, release H3).
 *
 * "Hey Pat, add the dentist on Saturday at nine": Home Assistant calls
 * `POST /api/m/calendar/events/voice` with Pat's own house token. The door is
 * the one gate every voice door shares (`patDoor`, server/lib/pat.ts): her one
 * named token holding exactly PAT_HOUSE_SCOPES, bound to her house account,
 * from the wall's own networks, and never through the public door. The add
 * itself is the wall's add (`add.ts`) with `via = 'voice'` and Pat's account
 * as the adder: the same switch, the same hourly cap, the same proof that the
 * event is the wall's own, the same "not saved" only after a definite no. A
 * voice add needs a key Home Assistant sends once per spoken request, so a
 * retried call makes one event, never two. The words Pat says back (`say`)
 * are never stored.
 *
 * A voice add has no PIN, and Undo is its guard (ISC-63). The wall reads the
 * panel the moment Pat's turn ends (WallPage.tsx), finds `voice_add`, draws the
 * event with Undo and tells the server it is shown (`/shown`). From that first
 * call Undo stands for UNDO_SHOWN_MS, so the wall's own ten seconds are whole
 * however long Pat took to say it back; before the wall shows it, Undo stands
 * for VOICE_FRESH_MS from Google's answer, and only for an add Google answered
 * within UNDO_ANSWERED_WITHIN_MS of its start. Undo is the removal of
 * `remove.ts`, written down as `calendar.wall.undo` by no one (the wall takes
 * no PIN for it). Outside its window it does nothing, writes nothing and asks
 * Google nothing.
 */

import type { Actor } from '../../../auth.ts';
import { familyService } from '../apple/config.ts';
import type { DB } from '../../../db.ts';
import { HttpError, badRequest, forbidden } from '../../../lib/http.ts';
import type { EventRow } from '../sync.ts';
import { dayOf, shiftDay, tz } from '../time.ts';
import type { CalendarVoiceAdd } from '../types.ts';
import { readAddBody, wallEventOf, type AddAnswer, type AddFields } from './add.ts';
import type { EditAnswer } from './change.ts';
import { rawWallId } from './ids.ts';
import { removeEvent } from './remove.ts';
import { wallRow } from './store.ts';

/** Before the wall shows a voice add, its Undo stands this long from Google's answer. */
export const VOICE_FRESH_MS = 60_000;
/**
 * From the wall's first `shown`, Undo stands this long: the wall's own count
 * (UNDO_SECONDS in client/src/wall/views/add-event/flow.ts, ten seconds, which
 * test/calendar-wall-voice.test.ts compares with this), and two for the trip.
 */
export const UNDO_SHOWN_MS = 12_000;
/** A spoken event with a start and no end lasts this long. */
export const VOICE_LENGTH_MINUTES = 60;

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutesOf = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
const clockOf = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/**
 * What Home Assistant sends, read as the wall's add reads its sheet. A spoken
 * request rarely says when it ends, so a start with no end lasts an hour (to
 * 23:59 at the latest), and a request with no time at all is all day. A time
 * sent as null or "" is no time (a template renders a missing slot that way;
 * voice-add review S2), and `all_day` or `days` sent as null is not sent
 * (the reader's second look). The key is required: one per spoken request,
 * sent again with every retry of it (docs/AGENT-API.md).
 */
export function readVoiceBody(raw: unknown, at: number, db?: DB): AddFields {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('a voice add is an object');
  const body = { ...(raw as Record<string, unknown>) };
  for (const slot of ['start', 'end'] as const) if (body[slot] === null || body[slot] === '') delete body[slot];
  for (const slot of ['all_day', 'days'] as const) if (body[slot] === null) delete body[slot];
  if (body.all_day === undefined) body.all_day = body.start === undefined && body.end === undefined;
  let allowCappedEnd = false;
  if (body.all_day === false && typeof body.start === 'string' && CLOCK.test(body.start) && body.end === undefined) {
    if (body.start === '23:59') allowCappedEnd = true;
    body.end = clockOf(Math.min(minutesOf(body.start) + VOICE_LENGTH_MINUTES, 23 * 60 + 59));
  }
  return readAddBody(body, at, { db, allowCappedEnd });
}

/** "9 AM", "6:30 PM". */
function spokenClock(clock: string): string {
  const minutes = minutesOf(clock);
  const hour = Math.floor(minutes / 60);
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  const rest = minutes % 60 ? `:${String(minutes % 60).padStart(2, '0')}` : '';
  return `${twelve}${rest} ${hour < 12 ? 'AM' : 'PM'}`;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "today", "tomorrow", "on Saturday" within the week, else "on Saturday 12 December". */
function spokenDay(day: string, today: string): string {
  if (day === today) return 'today';
  if (day === shiftDay(today, 1)) return 'tomorrow';
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]!;
  if (day < today) return day === shiftDay(today, -1) ? 'yesterday' : `on ${weekday} ${d} ${MONTHS[m - 1]}`;
  return day <= shiftDay(today, 6) ? `on ${weekday}` : `on ${weekday} ${d} ${MONTHS[m - 1]}`;
}

/**
 * What Pat says back for an answer. Never stored, never logged. "You can tap
 * Undo there" only when `undo` says the wall offers Undo for this event now
 * (voiceUndoOffered): never on a retry after its window, or on an add that
 * settled too late to have one.
 */
export function voiceSay(state: AddAnswer['body']['state'], fields: AddFields, words: string, at: number, undo: boolean): string {
  const when = `${spokenDay(fields.day, dayOf(at, tz()))}${fields.allDay ? '' : ` at ${spokenClock(fields.start!)}`}`;
  if (state === 'saved') return undo ? `Added ${fields.title} ${when}. It's on the wall, and you can tap Undo there.` : `Added ${fields.title} ${when}. It's on the wall.`;
  if (state === 'not_sure') return `I'm not sure that saved yet. The wall is checking with ${familyService()}.`;
  if (state === 'removed') return 'That one was added and then removed.';
  return `I couldn't add that. ${words.replace(/^Not saved\.\s*/, '')}`.trim();
}

export const KEY_USED_WORDS = 'Not saved. That key was already used for another event.';
/** A saved row whose event cannot be compared with this request: said without this request's title. */
export const ALREADY_ON_WORDS = "That one is already on the calendar.";

/**
 * The door's answer, with what Pat says back. An answer from a row the key
 * already had speaks for this request only when it asked for the same event
 * (voice-add review M1): another event under a used key is a 409 and nothing
 * added, and a saved row with nothing left to compare is never named with
 * this request's title. `undo` is whether the wall offers Undo for the
 * answer's event now (voiceUndoOffered), read after the add.
 */
export function voiceAnswer(answer: AddAnswer, fields: AddFields, at: number, undo: boolean): { status: number; body: AddAnswer['body'] & { say: string } } {
  if (answer.replay === 'other') {
    return { status: 409, body: { state: 'not_saved', id: answer.body.id, words: KEY_USED_WORDS, say: voiceSay('not_saved', fields, KEY_USED_WORDS, at, false) } };
  }
  if (answer.replay === 'unknown' && answer.body.state === 'saved') {
    return { status: answer.status, body: { ...answer.body, say: ALREADY_ON_WORDS } };
  }
  return { status: answer.status, body: { ...answer.body, say: voiceSay(answer.body.state, fields, answer.body.words, at, undo) } };
}

/**
 * Undo is offered only for an add Google answered within this long of its
 * start. One settled later (a lost answer proved minutes or days after) is on
 * the calendar with no Undo: the card says "said to Pat just now", and it was
 * not (voice-add review S4).
 */
export const UNDO_ANSWERED_WITHIN_MS = 120_000;

/** The newest voice add that is saved and was answered in time, and its window. */
type VoiceRow = { google_id: string; answered_at: number; shown_at: number | null };

function voiceAdds(db: DB, id?: string): VoiceRow[] {
  return db
    .query<VoiceRow, (string | number)[]>(
      `SELECT w.google_id, w.answered_at, w.shown_at FROM calendar_wall_writes w
         JOIN calendar_wall_events e ON e.google_id = w.google_id
        WHERE w.op = 'add' AND w.via = 'voice' AND w.outcome = 'done' AND w.answered_at IS NOT NULL
          AND w.answered_at - w.started_at <= ?
          AND e.via = 'voice' AND e.state = 'saved' ${id ? 'AND w.google_id = ?' : ''}
        ORDER BY w.answered_at DESC, w.seq DESC ${id ? 'LIMIT 1' : ''}`,
    )
    .all(UNDO_ANSWERED_WITHIN_MS, ...(id ? [id] : []));
}

/** When the row's Undo closes: from Google's answer before the wall shows it, from the first `shown` after. */
export function undoUntil(row: Pick<VoiceRow, 'answered_at' | 'shown_at'>): number {
  return row.shown_at === null ? row.answered_at + VOICE_FRESH_MS : row.shown_at + UNDO_SHOWN_MS;
}

const mirrorRow = (db: DB, id: string) =>
  db.query<EventRow, [string]>('SELECT * FROM calendar_events WHERE id = ?').get(`family:${id}`) ?? null;

/**
 * The wall panel's `voice_add`: Pat's newest voice add while its Undo stands,
 * with the event as the wall draws it, or null. Only a saved event the mirror
 * holds is offered, so the wall never shows an event that is not on the calendar.
 */
export function voiceAddNow(db: DB, at: number): CalendarVoiceAdd | null {
  const offered = offeredNow(db, at);
  if (!offered) return null;
  const { row, mirror } = offered;
  return { id: `family:${row.google_id}`, until: new Date(undoUntil(row)).toISOString(), event: wallEventOf(db, mirror) };
}

/** The one voice add the panel offers with Undo at `at`, and its mirror row; null when there is none. */
function offeredNow(db: DB, at: number): { row: VoiceRow; mirror: EventRow } | null {
  for (const row of voiceAdds(db)) {
    if (at > undoUntil(row)) continue;
    const mirror = mirrorRow(db, row.google_id);
    if (mirror) return { row, mirror };
  }
  return null;
}

/** Whether the panel offers Undo for this payload id at `at`: the same test as `voiceAddNow`, so Pat never promises an Undo the wall will not draw. */
export function voiceUndoOffered(db: DB, payloadId: string, at: number): boolean {
  const offered = offeredNow(db, at);
  return offered !== null && `family:${offered.row.google_id}` === payloadId;
}

/** The voice add a payload id names, while its Undo stands; else the answer that ends it. */
function openVoiceAdd(db: DB, payloadId: unknown, at: number): VoiceRow {
  const id = rawWallId(payloadId);
  const row = wallRow(db, id);
  if (!row || row.via !== 'voice') throw forbidden("the wall's Undo is only for what Pat just added");
  const add = voiceAdds(db, id)[0] ?? null;
  if (!add || at > undoUntil(add)) throw new HttpError(409, 'Undo has closed. A parent can remove it from Add event.', 'conflict');
  return add;
}

/**
 * The wall drew the Undo bar. The first call starts the shown window and is
 * audited once; a repeat changes nothing. Answers when Undo closes.
 */
export function markShown(db: DB, payloadId: unknown, at: number, record: (id: string) => void): { id: string; until: string } {
  return db.transaction(() => {
    const row = openVoiceAdd(db, payloadId, at);
    if (row.shown_at === null) {
      db.query("UPDATE calendar_wall_writes SET shown_at = ? WHERE google_id = ? AND op = 'add' AND via = 'voice' AND shown_at IS NULL").run(at, row.google_id);
      record(row.google_id);
    }
    const shown = row.shown_at ?? at;
    return { id: `family:${row.google_id}`, until: new Date(undoUntil({ ...row, shown_at: shown })).toISOString() };
  }).immediate();
}

const WALL: Actor = { kind: 'anon', scopes: [] };

/**
 * Undo: inside its window, the wall's removal of exactly that event, by no one
 * (no PIN), written down as `calendar.wall.undo`. Outside it, a 409 in words,
 * no request to Google and nothing written, not even an audit row: it changed
 * nothing, and any machine inside the wall's networks could otherwise write a
 * row per call for good (voice-add review S1).
 */
export async function undoVoiceAdd(db: DB, payloadId: unknown, at: number): Promise<EditAnswer> {
  let add: VoiceRow;
  try {
    add = openVoiceAdd(db, payloadId, at);
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) {
      const id = rawWallId(payloadId);
      if (wallRow(db, id)?.state === 'removed') return { status: 200, body: { state: 'removed', id: `family:${id}`, words: 'Already removed.' } };
      return { status: 409, body: { state: 'not_removed', id: `family:${id}`, words: 'Undo has closed. A parent can remove it from Add event.' } };
    }
    throw error;
  }
  const row = wallRow(db, add.google_id)!;
  return removeEvent(db, `family:${add.google_id}`, { actor: WALL, userId: row.added_by, parent: false, via: 'undo' });
}
