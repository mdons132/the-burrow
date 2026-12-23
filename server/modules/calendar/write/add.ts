/**
 * ADDING AN EVENT FROM THE WALL (F7,
 * ISC-62, ISC-68, ISC-117, ISC-126, ISC-141, ISC-144).
 *
 * Nothing here is settled by a guess. "Not saved" is said only after a
 * definite no: a refusal before anything was sent, or a 4xx from the insert
 * itself. An answer that never came is "not sure yet" and is settled by asking
 * Google for that id with the wall's key (`settle.ts`). A retry of one Add
 * sheet's key asks for the same id, so it can make one event and never two.
 * Every outcome is audited in the same transaction that records it, with the
 * via and the outcome only: never a title, a day or a time.
 */

import { createHmac, randomBytes } from 'node:crypto';
import type { Actor } from '../../../auth.ts';
import { audit } from '../../../audit.ts';
import type { DB } from '../../../db.ts';
import { badRequest } from '../../../lib/http.ts';
import type { EventRow } from '../sync.ts';
import { clockLabel, dayOf, instantOf, shiftDay, tz } from '../time.ts';
import type { WallMonthEvent } from '../types.ts';
import { toEvent, validDay } from '../view.ts';
import * as wallEvents from '../wall-events.ts';
import { APPLE_ENV, familyService } from '../apple/config.ts';
import { WALL_KEY, WALL_SOURCE_TITLE, wallIdFor, wallSourceUrl } from './ids.ts';
import { ownedRow, scheduleSettle, settleOne } from './settle.ts';
import {
  ADDS_PER_HOUR, addsAllowed, answerAdd, capUse, familyState, newestWrite, pruneWrites,
  setWallState, wallRow, writeMirrorRow, type Via,
} from './store.ts';
import {
  LostAnswer, WallRefusal, dropToken, getWallEvent, insertWallEvent, markRefused, wallToken, writerStatus, type Reply,
} from './writer.ts';

const CALENDAR_ENV = [
  ...APPLE_ENV,
  'BURROW_CAL_CLIENT_ID',
  'BURROW_CAL_CLIENT_SECRET',
  'BURROW_CAL_FAMILY_REFRESH_TOKEN',
  'BURROW_CAL_FAMILY_CALENDAR_ID',
  'BURROW_CAL_WORK_REFRESH_TOKEN',
  'BURROW_CAL_WALL_REFRESH_TOKEN',
] as const;

export function hasCalendarCredentials(db?: DB): boolean {
  if (CALENDAR_ENV.some((name) => Boolean(process.env[name]?.trim()))) return true;
  if (db) {
    try {
      const connected = db
        .query<{ one: number }, []>("SELECT 1 AS one FROM calendar_feeds WHERE state <> 'not_connected' LIMIT 1")
        .get();
      if (connected) return true;
    } catch {
      // table not migrated yet
    }
  }
  return false;
}

/** True when no calendar credentials or connected feeds exist (works in both demo-on and demo-off standalone mode). */
export function isStandaloneCalendar(db?: DB): boolean {
  if (hasCalendarCredentials(db)) return false;
  if (process.env.NODE_ENV === 'test' && process.env.BURROW_DEMO_MODE === undefined) return false;
  return true;
}

/** The forward edge of the mirror (`sync.ts`): a day the wall can add is a day it can show. */
export const ADD_DAYS_AHEAD = 60;
const TITLE_MAX = 120;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

export type AddFields = { key: string; title: string; day: string; allDay: boolean; start: string | null; end: string | null; days: number };
/**
 * `record` writes the add's one audit row, inside the transaction that records
 * its outcome. Left out, it is `calendar.wall.add` by `actor` with the via and
 * the outcome; Pat's voice door hands in its own, which writes that same row
 * from the door's handler (the audit sweep reads each route handler's source).
 */
export type AddRecord = (db: DB, id: string, outcome: string) => void;
export type AddInput = AddFields & { adder: string; via: Via; actor: Actor; record?: AddRecord };

/** The add's one audit row: never a title, a day or a time. */
function recordAdd(db: DB, input: AddInput, id: string, outcome: string): void {
  if (input.record) input.record(db, id, outcome);
  else audit(db, input.actor, 'calendar.wall.add', id, { via: input.via, outcome });
}
export type AddState = 'saved' | 'not_sure' | 'not_saved' | 'removed';
/**
 * Set only on an answer that came from a row this key already had (a retry, or
 * the key used again): `same` when this request asks for what that row holds,
 * `other` when it asks for something else, `unknown` when nothing is left to
 * compare. The wall's sheet ignores it; Pat's door reads it so that she never
 * says "Added" for a request that added nothing (voice-add review M1).
 */
export type ReplayMatch = 'same' | 'other' | 'unknown';
export type AddAnswer = {
  status: number;
  body: { state: AddState; id: string; words: string; event?: WallMonthEvent; reopens_at?: string };
  replay?: ReplayMatch;
};

/** The Add sheet's body, checked whole before anything else happens. These limits are the wall's own. */
export function readAddBody(raw: unknown, at: number, opts?: { db?: DB; allowCappedEnd?: boolean }): AddFields {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('an add is an object');
  const { key, ...rest } = raw as Record<string, unknown>;
  if (typeof key !== 'string' || !WALL_KEY.test(key)) throw badRequest('the Add sheet sends its own key');
  // Look up an existing key before rejecting a past day so a just-before-midnight retry replays cleanly.
  const existing = opts?.db ? wallRow(opts.db, wallIdFor(key)) : null;
  return { key, ...readEventFields(rest, at, { allowPastDay: existing !== null, allowCappedEnd: opts?.allowCappedEnd }) };
}

export type EventFields = Omit<AddFields, 'key'>;

/** The title, the day and the time, as an add or a change sends them, checked whole. */
export function readEventFields(raw: unknown, at: number, opts?: { allowPastDay?: boolean; allowCappedEnd?: boolean }): EventFields {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('an event is an object');
  const body = raw as Record<string, unknown>;
  const extra = Object.keys(body).filter((k) => !['title', 'day', 'all_day', 'start', 'end', 'days'].includes(k));
  if (extra.length) throw badRequest(`an event has no ${extra.join(', ')}`);
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (title === '' || [...title].length > TITLE_MAX || /[\u0000-\u001f\u007f\u2028\u2029]/.test(title)) {
    throw badRequest(`a title is one line of 1 to ${TITLE_MAX} letters`);
  }
  const day = validDay(body.day, 'day');
  const today = dayOf(at, tz());
  if ((!opts?.allowPastDay && day < today) || day > shiftDay(today, ADD_DAYS_AHEAD)) throw badRequest(`the day is today or up to ${ADD_DAYS_AHEAD} days ahead`);
  if (typeof body.all_day !== 'boolean') throw badRequest('all_day is true or false');
  if (body.all_day) {
    if (body.start !== undefined || body.end !== undefined) throw badRequest('an all-day event has no start or end time');
    const days = body.days ?? 1;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 14) throw badRequest('an all-day event lasts 1 to 14 days');
    return { title, day, allDay: true, start: null, end: null, days };
  }
  if (body.days !== undefined) throw badRequest('a timed event has a start and an end, not days');
  if (typeof body.start !== 'string' || typeof body.end !== 'string' || !CLOCK.test(body.start) || !CLOCK.test(body.end)) {
    throw badRequest('start and end look like 09:30');
  }
  const cappedEnd = opts?.allowCappedEnd === true && body.start === '23:59' && body.end === '23:59';
  if (!cappedEnd && body.start >= body.end) throw badRequest('the end comes after the start, on the same day');
  return { title, day, allDay: false, start: body.start, end: body.end, days: 1 };
}

/** Why the wall may not add now, in words, or null (ISC-126, ISC-144). */
export function whyNot(db: DB, at: number): { status: 409 | 429; outcome: string; words: string; reopensAt: number | null } | null {
  if (!isStandaloneCalendar(db)) {
    if (!addsAllowed(db)) return { status: 409, outcome: 'switched_off', words: 'A parent has not turned on adding events at the wall.', reopensAt: null };
    if (familyState(db) !== 'connected') return { status: 409, outcome: 'feed_down', words: 'The family calendar is not connected right now.', reopensAt: null };
    const writer = writerStatus(db);
    if (writer.state === 'not_set_up') return { status: 409, outcome: 'not_set_up', words: `The wall's ${familyService()} account is not set up.`, reopensAt: null };
    if (writer.state === 'refused') return { status: 409, outcome: 'refused', words: `${familyService()} will not let the wall's account add events. A parent can check it.`, reopensAt: null };
  }
  const cap = capUse(db, at);
  if (cap.used >= ADDS_PER_HOUR) {
    const when = cap.reopensAt === null ? 'soon' : `at ${clockLabel(cap.reopensAt, tz())}`;
    const added = cap.used - cap.unsure;
    // Said as it is: adds still being checked are not events the wall has added (review finding 3).
    const words = cap.unsure === 0
      ? `The wall has added ${ADDS_PER_HOUR} events this hour. It can add more ${when}.`
      : added === 0
        ? `${cap.unsure} adds are still being checked with ${familyService()}. The wall can add more ${when}.`
        : `The wall has added ${added} events this hour and ${cap.unsure} adds are still being checked. It can add more ${when}.`;
    return { status: 429, outcome: 'cap', words, reopensAt: cap.reopensAt };
  }
  return null;
}

/** Keyed by a random key that is never stored, so a fingerprint cannot be turned back into a title. */
const FINGERPRINT_KEY = randomBytes(32);
/** A write row started before this process began was fingerprinted with a key that is gone (review finding 4). */
const BOOTED_AT = Date.now();
function fingerprint(input: AddInput): string {
  const canonical = JSON.stringify([input.key, input.title, input.day, input.allDay, input.start, input.end, input.days, input.adder, input.via]);
  return createHmac('sha256', FINGERPRINT_KEY).update(canonical).digest('hex');
}

export function eventTimes(input: EventFields): { start: Record<string, string>; end: Record<string, string> } {
  const zone = tz();
  return {
    start: input.allDay ? { date: input.day } : { dateTime: `${input.day}T${input.start}:00`, timeZone: zone },
    end: input.allDay ? { date: shiftDay(input.day, input.days) } : { dateTime: `${input.day}T${input.end}:00`, timeZone: zone },
  };
}

/** What an add or a change asks for, as the mirror would hold it. */
export function askedRow(fields: EventFields): Pick<EventRow, 'title' | 'start_at' | 'end_at' | 'start_date' | 'end_date'> {
  const times = eventTimes(fields);
  if (fields.allDay) return { title: fields.title, start_at: null, end_at: null, start_date: times.start.date!, end_date: times.end.date! };
  return {
    title: fields.title, start_date: null, end_date: null,
    start_at: instantOf(fields.day, `${fields.start}:00`, tz()), end_at: instantOf(fields.day, `${fields.end}:00`, tz()),
  };
}

export const sameAsAsked = (row: EventRow, want: ReturnType<typeof askedRow>): boolean =>
  row.title === want.title && row.start_at === want.start_at && row.end_at === want.end_at
  && row.start_date === want.start_date && row.end_date === want.end_date;

function googleBody(id: string, input: AddFields): Record<string, unknown> {
  return { id, summary: input.title, ...eventTimes(input), source: { title: WALL_SOURCE_TITLE, url: wallSourceUrl(id) } };
}

/** The mirror row as the wall draws it: the month's shape, with who added it. */
export function wallEventOf(db: DB, row: EventRow): WallMonthEvent {
  const { location: _location, ...event } = wallEvents.withAddedBy(db, [toEvent(row)], '')[0]!;
  return event;
}

const answer = (status: number, state: AddState, id: string, words: string, extra: Partial<AddAnswer['body']> = {}): AddAnswer =>
  ({ status, body: { state, id: `family:${id}`, words, ...extra } });

/** The one log line an add prints: its outcome kind, never a title, a day or an id. */
const logOutcome = (outcome: 'saved' | 'not_saved' | 'not_sure') => console.log(`The Calendar · wall add: ${outcome}`);

const SAVED_WORDS = 'Saved on the family calendar.';
const notSureWords = () => `Not sure yet. The wall is checking with ${familyService()}.`;

function saved(db: DB, id: string, row: EventRow, input: AddInput): AddAnswer {
  db.transaction(() => {
    setWallState(db, id, 'saved');
    answerAdd(db, id, 'done', Date.now());
    writeMirrorRow(db, row);
    recordAdd(db, input, id, 'saved');
  }).immediate();
  logOutcome('saved');
  return answer(200, 'saved', id, SAVED_WORDS, { event: wallEventOf(db, row) });
}

/** A definite no: nothing landed, so the row goes and the sheet may try its key again. */
function notSaved(db: DB, id: string, input: AddInput, words: string): AddAnswer {
  db.transaction(() => {
    db.query("DELETE FROM calendar_wall_events WHERE google_id = ? AND state = 'pending'").run(id);
    answerAdd(db, id, 'refused', Date.now());
    recordAdd(db, input, id, 'not_saved');
  }).immediate();
  logOutcome('not_saved');
  return answer(200, 'not_saved', id, `Not saved. ${words}`);
}

function notSure(db: DB, id: string, input: AddInput): AddAnswer {
  db.transaction(() => {
    answerAdd(db, id, 'not_sure', Date.now());
    recordAdd(db, input, id, 'not_sure');
  }).immediate();
  logOutcome('not_sure');
  scheduleSettle(db, id);
  return answer(202, 'not_sure', id, notSureWords());
}

/** One get with the wall's key after an answer that proves nothing. */
async function check(db: DB, id: string, token: string, input: AddInput): Promise<AddAnswer> {
  try {
    const row = ownedRow(await getWallEvent(db, token, id), id);
    if (row) return saved(db, id, row, input);
  } catch (error) {
    if (!(error instanceof LostAnswer || error instanceof WallRefusal)) throw error;
  }
  return notSure(db, id, input);
}

/** A row already exists for this key: answer what it records, with no write and no switch check. */
async function replay(db: DB, id: string): Promise<AddAnswer> {
  let state = wallRow(db, id)!.state;
  if (state === 'pending') state = await settleOne(db, id);
  if (state === 'saved') {
    const row = db.query<EventRow, [string]>('SELECT * FROM calendar_events WHERE id = ?').get(`family:${id}`);
    return answer(200, 'saved', id, SAVED_WORDS, row ? { event: wallEventOf(db, row) } : {});
  }
  if (state === 'removed') return answer(200, 'removed', id, 'This event was removed.');
  if (state === 'abandoned') return answer(200, 'not_saved', id, 'This did not save.');
  return answer(202, 'not_sure', id, notSureWords());
}

/**
 * Does this request ask for what the key's row holds? The add's own
 * fingerprint answers while this process made it; after a restart (or once the
 * write row is pruned), the mirror row the save left, compared field by field;
 * with neither, nothing can tell.
 */
function replayMatch(db: DB, id: string, fp: string, input: AddInput): ReplayMatch {
  const add = db
    .query<{ fingerprint: string | null; started_at: number }, [string]>(
      "SELECT fingerprint, started_at FROM calendar_wall_writes WHERE google_id = ? AND op = 'add' ORDER BY seq DESC LIMIT 1",
    )
    .get(id);
  if (add?.fingerprint && add.started_at >= BOOTED_AT) return add.fingerprint === fp ? 'same' : 'other';
  const mirror = db.query<EventRow, [string]>('SELECT * FROM calendar_events WHERE id = ?').get(`family:${id}`);
  if (!mirror) return 'unknown';
  return sameAsAsked(mirror, askedRow(input)) ? 'same' : 'other';
}

const STILL_CHECKING = 'This save is still being checked. Open a new Add sheet.';

async function runAdd(db: DB, id: string, fp: string, input: AddInput): Promise<AddAnswer> {
  const at = Date.now();
  const existing = wallRow(db, id);
  if (existing && (existing.added_by !== input.adder || existing.via !== input.via)) {
    return answer(409, 'not_saved', id, 'This save belongs to someone else.');
  }
  if (existing?.state === 'pending') {
    const last = newestWrite(db, id);
    if (last?.fingerprint && last.started_at >= BOOTED_AT && last.fingerprint !== fp) return { ...answer(409, 'not_sure', id, STILL_CHECKING), replay: 'other' };
  }
  // Compared after the replay, which may settle a pending row and leave the mirror row to compare with.
  if (existing) {
    const stored = await replay(db, id);
    return { ...stored, replay: replayMatch(db, id, fp, input) };
  }

  let refused: ReturnType<typeof whyNot> = null;
  db.transaction(() => {
    pruneWrites(db, at);
    refused = whyNot(db, at);
    if (refused) {
      recordAdd(db, input, id, refused.outcome);
      return;
    }
    db.query("INSERT INTO calendar_wall_events (google_id, added_by, via, state) VALUES (?, ?, ?, 'pending')").run(id, input.adder, input.via);
    db.query("INSERT INTO calendar_wall_writes (google_id, op, via, fingerprint, started_at, outcome) VALUES (?, 'add', ?, ?, ?, 'in_flight')")
      .run(id, input.via, fp, at);
  }).immediate();
  const no = refused as ReturnType<typeof whyNot>;
  if (no) {
    const reopens = no.reopensAt === null ? {} : { reopens_at: new Date(no.reopensAt).toISOString() };
    return answer(no.status, 'not_saved', id, `Not saved. ${no.words}`, reopens);
  }

  if (isStandaloneCalendar(db)) {
    const asked = askedRow(input);
    const stamp = new Date(at).toISOString().replace('Z', '+00:00');
    db.query(
      `INSERT OR IGNORE INTO calendar_feeds
         (id, person_id, label, account_email, state, last_synced_at, last_error, paused_at, attempts, next_attempt_at, updated_at)
       VALUES ('family', NULL, 'Family', NULL, 'not_connected', NULL, NULL, NULL, 0, NULL, ?),
              ('work', NULL, 'Work', NULL, 'not_connected', NULL, NULL, NULL, 0, NULL, ?)`,
    ).run(stamp, stamp);
    const localRow: EventRow = {
      id: `family:${id}`,
      feed_id: 'family',
      title: asked.title,
      location: null,
      all_day: input.allDay ? 1 : 0,
      start_at: asked.start_at,
      end_at: asked.end_at,
      start_date: asked.start_date,
      end_date: asked.end_date,
      updated_at: stamp,
    };
    return saved(db, id, localRow, input);
  }

  let token: string;
  try {
    token = await wallToken(db);
  } catch (error) {
    if (error instanceof WallRefusal) return notSaved(db, id, input, error.state === 'busy' ? `${familyService()} is busy; try again in a minute.` : `${familyService()} will not let the wall's account add events.`);
    throw error;
  }
  // Checked again with no await before the fetch: the switch, the feed, the writer.
  const gate = () => {
    const why = whyNot(db, Date.now());
    if (why && why.outcome !== 'cap') throw new WallRefusal('refused', why.words, true);
    if (writerStatus(db).state !== 'ready') throw new WallRefusal('refused', "the wall's account is not ready", true);
  };
  let reply: Reply;
  try {
    reply = await insertWallEvent(db, token, googleBody(id, input), gate);
  } catch (error) {
    if (error instanceof WallRefusal) return notSaved(db, id, input, error.message);
    if (error instanceof LostAnswer) return check(db, id, token, input);
    throw error;
  }
  const row = ownedRow(reply, id);
  if (row) return saved(db, id, row, input);
  if (reply.status === 409) {
    try {
      const mine = ownedRow(await getWallEvent(db, token, id), id);
      if (mine) return saved(db, id, mine, input);
    } catch (error) {
      if (error instanceof LostAnswer || error instanceof WallRefusal) return notSure(db, id, input);
      throw error;
    }
    return notSaved(db, id, input, 'Another event already has this id; try again.');
  }
  // A 429 or a rate-limit 403 from the insert itself is a definite no too (the lead's call on review finding 3).
  if (reply.status === 429) return notSaved(db, id, input, `${familyService()} is busy; try again in a minute.`);
  if ([400, 401, 403, 404].includes(reply.status)) {
    if (reply.status === 404) markRefused(`${familyService()} could not find the family calendar for the wall account`);
    // The grant may be gone at Google: the next add runs the grant check again (review finding 6).
    if (reply.status === 401) dropToken();
    return notSaved(db, id, input, `${familyService()} said no.`);
  }
  return check(db, id, token, input);
}

const flights = new Map<string, { fp: string; promise: Promise<AddAnswer> }>();

/** Add one event. Concurrent tries of one key share one flight; a different body or adder is refused. */
export function addEvent(db: DB, input: AddInput): Promise<AddAnswer> {
  const id = wallIdFor(input.key);
  const fp = fingerprint(input);
  const flight = flights.get(id);
  if (flight) {
    return flight.fp === fp ? flight.promise : Promise.resolve({ ...answer(409, 'not_sure', id, STILL_CHECKING), replay: 'other' as const });
  }
  const promise = runAdd(db, id, fp, input).finally(() => flights.delete(id));
  flights.set(id, { fp, promise });
  return promise;
}
