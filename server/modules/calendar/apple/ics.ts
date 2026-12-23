/**
 * iCalendar in and out, for the Apple feed.
 *
 * Everything here turns an `.ics` resource into the SAME shape `events.list`
 * gives (`GoogleEvent`), so the mirror, the reconcile rule and the wall's
 * writes below it do not know which service they are reading.
 *
 * Three decisions worth knowing:
 *
 *   1. Repeating events are expanded HERE, not by the server. CalDAV has an
 *      `expand` request, but how a server treats time zones, skipped dates and
 *      all-day events under it varies, and this is the family's calendar.
 *   2. A wall-clock time is read in its own IANA zone through `time.ts`, and the
 *      file's embedded zone table is used only for a zone name the platform
 *      does not know. The rule is walked in wall-clock time, so a 9 AM event
 *      stays at 9 AM across a clock change.
 *   3. One unreadable event is skipped, never the whole calendar.
 */

import ICAL from 'ical.js';
import type { GoogleEvent } from '../google.ts';
import { instantOf, offsetAt, shiftDay, tz } from '../time.ts';
import { wallSourceUrl } from '../write/ids.ts';

/** What the mirror and the wall's edit gates read; `GoogleEvent` plus the edit gates' fields. */
export type AppleEvent = GoogleEvent & {
  etag?: string;
  source?: { url: string };
  recurrence?: string[];
  attendees?: unknown[];
};

export type Slot = { date?: string; dateTime?: string; timeZone?: string };
export type InstantWindow = { fromDay: string; toDay: string; timeMin: string; timeMax: string };

/** A rule that walks this many steps without leaving the window is broken, not busy. */
const MAX_STEPS = 50_000;
const DAY_MS = 86_400_000;

const pad = (n: number, width = 2) => String(n).padStart(width, '0');
const dayKey = (t: ICAL.Time) => `${pad(t.year, 4)}-${pad(t.month)}-${pad(t.day)}`;
const clock = (t: ICAL.Time) => `${pad(t.hour)}:${pad(t.minute)}:${pad(t.second)}`;
/** The wall clock as if it were UTC: right for ordering, never an instant. */
const asUtc = (t: ICAL.Time) => Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
const fromUtcFields = (ms: number) => {
  const d = new Date(ms);
  return new ICAL.Time({
    year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
    hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(), isDate: false,
  }, ICAL.Timezone.localTimezone);
};

function knownZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** One property's zone: wall clock to instant, and back. */
type Zone = { instant: (wall: ICAL.Time) => number; wall: (instant: number) => ICAL.Time };

function ianaZone(name: string): Zone {
  return {
    instant: (t) => instantOf(dayKey(t), clock(t), name),
    wall: (ms) => fromUtcFields(ms + offsetAt(ms, name)),
  };
}

const UTC: Zone = { instant: asUtc, wall: fromUtcFields };

function zoneOf(prop: ICAL.Property, calendar: ICAL.Component): Zone {
  const first = prop.getFirstValue();
  if (first instanceof ICAL.Time && first.zone === ICAL.Timezone.utcTimezone) return UTC;
  const id = prop.getParameter('tzid');
  // No zone at all is a "floating" time: whatever the house's clock says.
  if (typeof id !== 'string' || id === '') return ianaZone(tz());
  if (knownZone(id)) return ianaZone(id);
  const table = calendar.getAllSubcomponents('vtimezone').find((c) => c.getFirstPropertyValue('tzid') === id);
  if (!table) return ianaZone(tz());
  const embedded = new ICAL.Timezone(table);
  return {
    instant: (t) => asUtc(t) - embedded.utcOffset(t) * 1000,
    // Read at the UTC clock, so it can be an hour out inside the hours around a clock change; used only for a rule's end.
    wall: (ms) => fromUtcFields(ms + embedded.utcOffset(fromUtcFields(ms)) * 1000),
  };
}

/** A moment of an event: a calendar date, or an instant. */
type Moment = { date: string } | { at: number };
const keyOf = (m: Moment) => ('date' in m ? m.date : String(m.at));

function moment(value: ICAL.Time, zone: Zone): Moment {
  return value.isDate ? { date: dayKey(value) } : { at: zone.instant(value) };
}

/** Every date-time in a possibly repeated, possibly multi-valued property (EXDATE, RDATE). */
function moments(vevent: ICAL.Component, name: string, calendar: ICAL.Component): Moment[] {
  return vevent.getAllProperties(name).flatMap((prop) => {
    const zone = zoneOf(prop, calendar);
    return prop.getValues().flatMap((v) => {
      const start = v instanceof ICAL.Period ? v.start : v;
      return start instanceof ICAL.Time ? [moment(start, zone)] : [];
    });
  });
}

const slot = (m: Moment): Slot => ('date' in m ? { date: m.date } : { dateTime: new Date(m.at).toISOString() });

/** How long the event lasts: whole days for a date, milliseconds for a time. */
function lengthOf(vevent: ICAL.Component, calendar: ICAL.Component, start: Moment): number {
  const end = vevent.getFirstProperty('dtend');
  if (end) {
    const value = end.getFirstValue();
    if (value instanceof ICAL.Time) {
      const m = moment(value, zoneOf(end, calendar));
      if ('date' in m && 'date' in start) return Math.max(1, Math.round((Date.parse(m.date) - Date.parse(start.date)) / DAY_MS));
      if ('at' in m && 'at' in start) return Math.max(0, m.at - start.at);
    }
  }
  const duration = vevent.getFirstPropertyValue('duration');
  if (duration instanceof ICAL.Duration) {
    const ms = Math.max(0, duration.toSeconds() * 1000);
    return 'date' in start ? Math.max(1, Math.round(ms / DAY_MS)) : ms;
  }
  return 'date' in start ? 1 : 0;
}

const endOf = (start: Moment, length: number): Moment =>
  'date' in start ? { date: shiftDay(start.date, length) } : { at: start.at + length };

function touches(start: Moment, length: number, window: InstantWindow): boolean {
  if ('date' in start) return start.date <= window.toDay && shiftDay(start.date, length) > window.fromDay;
  return start.at < Date.parse(window.timeMax) && start.at + length >= Date.parse(window.timeMin);
}

const text = (vevent: ICAL.Component, name: string): string | undefined => {
  const v = vevent.getFirstPropertyValue(name);
  return typeof v === 'string' ? v : undefined;
};

function details(vevent: ICAL.Component, id: string, start: Moment, length: number): AppleEvent {
  return {
    id,
    status: text(vevent, 'status')?.toLowerCase() === 'cancelled' ? 'cancelled' : 'confirmed',
    summary: text(vevent, 'summary'),
    location: text(vevent, 'location'),
    start: slot(start),
    end: slot(endOf(start, length)),
  };
}

function startOf(vevent: ICAL.Component, calendar: ICAL.Component): { value: ICAL.Time; zone: Zone; at: Moment } | null {
  const prop = vevent.getFirstProperty('dtstart');
  const value = prop?.getFirstValue();
  if (!prop || !(value instanceof ICAL.Time)) return null;
  const zone = zoneOf(prop, calendar);
  return { value, zone, at: moment(value, zone) };
}

/** Every start a repeating event has inside the window, skipped dates and moved instances left out. */
function occurrences(master: ICAL.Component, calendar: ICAL.Component, length: number, taken: ReadonlySet<string>, window: InstantWindow): Moment[] {
  const start = startOf(master, calendar);
  if (!start) return [];
  const skip = new Set([...taken, ...moments(master, 'exdate', calendar).map(keyOf)]);
  const out = new Map<string, Moment>();
  const offer = (m: Moment) => {
    if (!skip.has(keyOf(m)) && touches(m, length, window)) out.set(keyOf(m), m);
  };
  offer(start.at);
  for (const m of moments(master, 'rdate', calendar)) offer(m);

  // A wall clock is never more than 14 hours from UTC, so two days is a safe margin on either edge.
  const lengthMs = start.value.isDate ? length * DAY_MS : length;
  const earliest = Date.parse(window.timeMin) - lengthMs - 2 * DAY_MS;
  const latest = Date.parse(window.timeMax) + 2 * DAY_MS;
  for (const prop of master.getAllProperties('rrule')) {
    const rule = prop.getFirstValue();
    if (!(rule instanceof ICAL.Recur)) continue;
    const walked = rule.clone();
    // The rule is walked in wall-clock time, so an UNTIL given in UTC is put on the same clock first.
    if (walked.until && !walked.until.isDate && !start.value.isDate && walked.until.zone === ICAL.Timezone.utcTimezone) {
      walked.until = start.zone.wall(asUtc(walked.until));
    }
    const from = start.value.clone();
    from.zone = ICAL.Timezone.localTimezone;
    const steps = walked.iterator(from);
    for (let i = 0; i < MAX_STEPS; i += 1) {
      const next = steps.next();
      if (!next || asUtc(next) > latest) break;
      if (asUtc(next) >= earliest) offer(moment(next, start.zone));
    }
  }
  return [...out.values()];
}

function parse(ics: string): ICAL.Component {
  return new ICAL.Component(ICAL.parse(ics));
}

/**
 * One calendar resource as every instance it has in the window. A single event
 * keeps its UID as its id, which is how the wall knows its own events again;
 * an instance of a repeating one is `<uid>_<its original start>`.
 */
export function instancesOf(ics: string, window: InstantWindow): AppleEvent[] {
  const calendar = parse(ics);
  const events = calendar.getAllSubcomponents('vevent');
  const masters = events.filter((e) => !e.hasProperty('recurrence-id'));
  const out: AppleEvent[] = [];
  const taken = new Map<string, Set<string>>();

  // Instances changed on their own (moved, renamed, cancelled) come first: each stands in for its original.
  for (const event of events) {
    const prop = event.getFirstProperty('recurrence-id');
    const value = prop?.getFirstValue();
    const uid = text(event, 'uid');
    if (!prop || !uid || !(value instanceof ICAL.Time)) continue;
    const original = keyOf(moment(value, zoneOf(prop, calendar)));
    if (!taken.has(uid)) taken.set(uid, new Set());
    taken.get(uid)!.add(original);
    const start = startOf(event, calendar);
    if (!start) continue;
    const length = lengthOf(event, calendar, start.at);
    if (touches(start.at, length, window)) out.push(details(event, `${uid}_${original}`, start.at, length));
  }

  for (const master of masters) {
    const uid = text(master, 'uid');
    const start = startOf(master, calendar);
    if (!uid || !start) continue;
    const length = lengthOf(master, calendar, start.at);
    if (!master.hasProperty('rrule') && !master.hasProperty('rdate')) {
      if (touches(start.at, length, window)) out.push(details(master, uid, start.at, length));
      continue;
    }
    for (const at of occurrences(master, calendar, length, taken.get(uid) ?? new Set(), window)) {
      out.push(details(master, `${uid}_${keyOf(at)}`, at, length));
    }
  }
  return out;
}

/** The one event of a wall resource as the edit gates read it; null when the file is not that event. */
export function wallEventFrom(ics: string, id: string, etag: string | null): AppleEvent | null {
  const calendar = parse(ics);
  const events = calendar.getAllSubcomponents('vevent').filter((e) => text(e, 'uid') === id);
  const master = events.find((e) => !e.hasProperty('recurrence-id'));
  const start = master && startOf(master, calendar);
  if (!master || !start) return null;
  const repeats = events.length > 1 || master.hasProperty('rrule') || master.hasProperty('rdate');
  const guests = master.getAllProperties('attendee').map((p) => String(p.getFirstValue()));
  return {
    ...details(master, id, start.at, lengthOf(master, calendar, start.at)),
    // The mark Google shows only to an event's creator. Here the proof is the id itself: a hash only the wall makes.
    source: { url: wallSourceUrl(id) },
    ...(etag ? { etag } : {}),
    ...(repeats ? { recurrence: master.getAllProperties('rrule').map((p) => String(p.getFirstValue())) } : {}),
    ...(guests.length ? { attendees: guests } : {}),
  };
}

const stampNow = () => fromUtcStamp(Date.now());
function fromUtcStamp(ms: number): ICAL.Time {
  const t = fromUtcFields(Math.floor(ms / 1000) * 1000);
  t.zone = ICAL.Timezone.utcTimezone;
  return t;
}

const offsetText = (ms: number) => {
  const minutes = Math.round(Math.abs(ms) / 60_000);
  return `${ms < 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
};

/**
 * The zone table RFC 5545 asks for beside any `TZID`. Apple's apps know the
 * IANA name and use their own rules for it, so the table only has to be right
 * around the event: the offset in force a year before, and each change until
 * two years after.
 */
export function zoneTable(name: string, around: number): ICAL.Component {
  const table = new ICAL.Component('vtimezone');
  table.updatePropertyWithValue('tzid', name);
  const from = around - 366 * DAY_MS;
  const to = around + 2 * 366 * DAY_MS;
  const offsets: { at: number; before: number; after: number }[] = [];
  let last = offsetAt(from, name);
  const initial = last;
  for (let at = from + DAY_MS; at <= to; at += DAY_MS) {
    const now = offsetAt(at, name);
    if (now === last) continue;
    let low = at - DAY_MS;
    let high = at;
    while (high - low > 1000) {
      const mid = Math.floor((low + high) / 2000) * 1000;
      if (mid <= low) break;
      if (offsetAt(mid, name) === last) low = mid;
      else high = mid;
    }
    offsets.push({ at: Math.round(high / 60_000) * 60_000, before: last, after: now });
    last = now;
  }
  const observe = (kind: 'standard' | 'daylight', wall: ICAL.Time, before: number, after: number) => {
    const part = new ICAL.Component(kind);
    part.updatePropertyWithValue('dtstart', wall);
    part.updatePropertyWithValue('tzoffsetfrom', ICAL.UtcOffset.fromString(offsetText(before)));
    part.updatePropertyWithValue('tzoffsetto', ICAL.UtcOffset.fromString(offsetText(after)));
    table.addSubcomponent(part);
  };
  const standard = Math.min(initial, ...offsets.map(({ after }) => after));
  const kindOf = (offset: number) => (offset === standard ? 'standard' : 'daylight');
  observe(kindOf(initial), fromUtcFields(Date.UTC(1970, 0, 1)), initial, initial);
  for (const { at, before, after } of offsets) observe(kindOf(after), fromUtcFields(at + before), before, after);
  return table;
}

function setSlot(event: ICAL.Component, calendar: ICAL.Component, name: 'dtstart' | 'dtend', value: Slot): void {
  event.removeAllProperties(name);
  const prop = new ICAL.Property(name);
  if (value.date) {
    prop.resetType('date');
    prop.setValue(ICAL.Time.fromDateString(value.date));
  } else {
    const [day, time] = value.dateTime!.split('T') as [string, string];
    const zone = value.timeZone!;
    const wall = fromUtcFields(Date.parse(`${day}T${time}Z`));
    prop.setValue(wall);
    prop.setParameter('tzid', zone);
    if (!calendar.getAllSubcomponents('vtimezone').some((c) => c.getFirstPropertyValue('tzid') === zone)) {
      calendar.addSubcomponent(zoneTable(zone, instantOf(day, time, zone)));
    }
  }
  event.addProperty(prop);
}

export type WallFields = { summary: string; start: Slot; end: Slot };

function writeFields(event: ICAL.Component, calendar: ICAL.Component, fields: WallFields): void {
  event.updatePropertyWithValue('summary', fields.summary);
  event.removeAllProperties('duration');
  setSlot(event, calendar, 'dtstart', fields.start);
  setSlot(event, calendar, 'dtend', fields.end);
  event.updatePropertyWithValue('dtstamp', stampNow());
  event.updatePropertyWithValue('last-modified', stampNow());
}

/** A new event, whole. */
export function newWallIcs(id: string, fields: WallFields): string {
  const calendar = new ICAL.Component('vcalendar');
  calendar.updatePropertyWithValue('version', '2.0');
  calendar.updatePropertyWithValue('prodid', '-//The Burrow//Kitchen wall//EN');
  const event = new ICAL.Component('vevent');
  event.updatePropertyWithValue('uid', id);
  event.updatePropertyWithValue('created', stampNow());
  event.updatePropertyWithValue('sequence', 0);
  writeFields(event, calendar, fields);
  calendar.addSubcomponent(event);
  return `${calendar.toString()}\r\n`;
}

/** The same file with its title and times replaced: a place, a note or an alert added on a phone stays. */
export function changedWallIcs(ics: string, id: string, fields: WallFields): string | null {
  const calendar = parse(ics);
  const event = calendar.getAllSubcomponents('vevent').find((e) => text(e, 'uid') === id && !e.hasProperty('recurrence-id'));
  if (!event) return null;
  const sequence = Number(event.getFirstPropertyValue('sequence') ?? 0);
  writeFields(event, calendar, fields);
  event.updatePropertyWithValue('sequence', Number.isFinite(sequence) ? sequence + 1 : 1);
  return `${calendar.toString()}\r\n`;
}
