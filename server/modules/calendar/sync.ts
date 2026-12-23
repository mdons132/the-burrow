/**
 * The mirror, refreshed.
 *
 * One sync = one feed's whole window, replaced inside ONE transaction. Not a
 * diff, not an upsert pass: delete the window's rows, insert what Google just
 * said, commit. A deleted event, a moved event and a retitled event are all the
 * same operation, and there is no state in which the family sees half of an old
 * calendar and half of a new one.
 *
 * The window is fixed — thirty days back, sixty forward — because that is what
 * a wall panel and a day view can possibly show, and a mirror that never
 * forgets is a mirror that grows without limit.
 */

import type { DB } from '../../db.ts';
import {
  anyConfigured,
  feedConfig,
  feedRow,
  liveFeeds,
  missingClientMessage,
  pollMs,
  seedFeeds,
} from './feeds.ts';
import {
  accessToken,
  accountEmail,
  getEvent,
  GoogleError,
  listEvents,
  type GoogleEvent,
  type OAuthClient,
} from './google.ts';
import { getAppleEvent, listAppleEvents } from './apple/caldav.ts';
import { appleChosen, missingAppleSettings, type AppleConfig } from './apple/config.ts';
import { dayOf, shiftDay, startOfDay, tz } from './time.ts';
import { FEED_IDS, type CalendarFeedId } from './types.ts';
import { keepWindow, missingTracked, type Fetched, type KeepInput } from './write/keep.ts';
import { settleDue } from './write/settle.ts';

export const WINDOW_BACK_DAYS = 30;
export const WINDOW_FORWARD_DAYS = 60;

const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;

export type SyncOutcome = {
  feed: CalendarFeedId;
  /** What happened, in one word, for the one log line a tick prints. */
  result: 'synced' | 'dormant' | 'paused' | 'waiting' | 'disconnected' | 'retrying';
  events?: number;
  error?: string;
};

export type SyncWindow = {
  /** BURROW_TZ-local day keys, inclusive. */
  fromDay: string;
  toDay: string;
  timeMin: string;
  timeMax: string;
};

/** The window a sync asks Google for, measured in the family's own days. */
export function syncWindow(at: number, zone = tz()): SyncWindow {
  const today = dayOf(at, zone);
  const fromDay = shiftDay(today, -WINDOW_BACK_DAYS);
  const toDay = shiftDay(today, WINDOW_FORWARD_DAYS);
  return {
    fromDay,
    toDay,
    timeMin: new Date(startOfDay(fromDay, zone)).toISOString(),
    // Exclusive: midnight that ENDS the last day, so the whole of `toDay` is in.
    timeMax: new Date(startOfDay(shiftDay(toDay, 1), zone)).toISOString(),
  };
}

export type EventRow = {
  id: string;
  feed_id: CalendarFeedId;
  title: string;
  location: string | null;
  all_day: 0 | 1;
  start_at: number | null;
  end_at: number | null;
  start_date: string | null;
  end_date: string | null;
  updated_at: string;
};

/** An event with no title is not a mystery; it is Google's own '(No title)'. */
const UNTITLED = '(No title)';

/**
 * One Google instance as a row, or null when there is nothing to mirror.
 *
 * `status: 'cancelled'` is simply not inserted — `showDeleted=true` is asked
 * for precisely so a cancelled instance can be RECOGNISED, and since the window
 * is replaced wholesale, not inserting it is the deletion.
 */
export function toRow(feed: CalendarFeedId, event: GoogleEvent): EventRow | null {
  if (!event.id || event.status === 'cancelled') return null;

  const title = typeof event.summary === 'string' && event.summary.trim() !== ''
    ? event.summary.trim()
    : UNTITLED;
  const location =
    typeof event.location === 'string' && event.location.trim() !== ''
      ? event.location.trim()
      : null;
  const updatedAt =
    typeof event.updated === 'string' && !Number.isNaN(Date.parse(event.updated))
      ? new Date(event.updated).toISOString()
      : new Date(0).toISOString();
  const base = {
    id: `${feed}:${event.id}`,
    feed_id: feed,
    title,
    location,
    updated_at: updatedAt,
  };

  const startDate = event.start?.date;
  const endDate = event.end?.date;
  if (typeof startDate === 'string' && startDate !== '') {
    // Google always sends an exclusive `end.date`; a payload missing it — or
    // one whose end is not actually after its start — is a one-day event
    // rather than a reason to drop the row. Left as-is, `end_date === start_date`
    // would make the range query exclude the event from its OWN day, because
    // the overlap test is `end_date > from`.
    const given = typeof endDate === 'string' && endDate !== '' ? endDate : null;
    const end = given && given > startDate ? given : shiftDay(startDate, 1);
    return {
      ...base,
      all_day: 1,
      start_at: null,
      end_at: null,
      start_date: startDate,
      end_date: end,
    };
  }

  const startTime = event.start?.dateTime;
  if (typeof startTime !== 'string' || startTime === '') return null;
  const startAt = Date.parse(startTime);
  if (Number.isNaN(startAt)) return null;
  const endTime = event.end?.dateTime;
  const parsedEnd = typeof endTime === 'string' ? Date.parse(endTime) : Number.NaN;
  const endAt = Number.isNaN(parsedEnd) ? startAt : Math.max(startAt, parsedEnd);
  return {
    ...base,
    all_day: 0,
    start_at: startAt,
    end_at: endAt,
    start_date: null,
    end_date: null,
  };
}

/**
 * Replace one feed's whole window, atomically — unless the Keeper paused it.
 *
 * `runSync` reads the feed's state before it reaches for the network, and then
 * waits on Google for up to the request timeout. A pause landing inside that
 * window empties the mirror, clears the clock and sets `paused_at`; without the
 * re-read below, the answer arriving a moment later put the events back and set
 * the state to `connected`, silently undoing the Keeper's decision.
 *
 * So the state is read again INSIDE the transaction that would do the writing —
 * the only place where "still not paused" and "write" cannot be separated — and
 * every UPDATE in this file carries `state <> 'paused'` as a second line of
 * defence. Returns whether the window was actually replaced.
 */
export function replaceWindow(
  db: DB,
  feed: CalendarFeedId,
  rows: EventRow[],
  at: number,
  keep?: KeepInput,
): boolean {
  const stamp = new Date(at).toISOString();
  return db.transaction(() => {
    const current = db
      .query<{ state: string }, [string]>('SELECT state FROM calendar_feeds WHERE id = ?')
      .get(feed);
    if (current?.state === 'paused') return false;
    // The wall's own events follow the reconcile rule (`write/keep.ts`), read before the delete.
    if (keep) {
      rows = keepWindow(db, rows, keep);
    } else if (feed === 'family') {
      const localRows = db
        .query<EventRow, []>(
          `SELECT e.* FROM calendar_events e
             JOIN calendar_wall_events w ON e.id = 'family:' || w.google_id
            WHERE e.feed_id = 'family'
              AND e.updated_at LIKE '%+00:00'
              AND w.state IN ('saved', 'pending')`,
        )
        .all();
      if (localRows.length > 0) {
        const seen = new Set(rows.map((r) => r.id));
        rows = [...rows, ...localRows.filter((r) => !seen.has(r.id))];
      }
    }

    db.query('DELETE FROM calendar_events WHERE feed_id = ?').run(feed);
    // OR REPLACE because Google can send the same instance twice: `events.list`
    // pages are each their own snapshot, so an event edited between page 1 and
    // page 2 arrives on both. A plain INSERT made that a primary-key violation
    // that rolled the whole transaction back — one duplicated row cost the
    // family every event on the feed, and the retry met the same duplicate.
    // Ids are `${feed}:${googleId}`, unique per calendar, so a collision can
    // only ever BE the same instance: last one wins is the right answer.
    const insert = db.query(
      `INSERT OR REPLACE INTO calendar_events
         (id, feed_id, title, location, all_day, start_at, end_at,
          start_date, end_date, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of rows) {
      insert.run(
        row.id,
        row.feed_id,
        row.title,
        row.location,
        row.all_day,
        row.start_at,
        row.end_at,
        row.start_date,
        row.end_date,
        row.updated_at,
      );
    }
    db.query(
      `UPDATE calendar_feeds
          SET state = 'connected', last_synced_at = ?, last_error = NULL,
              attempts = 0, next_attempt_at = NULL, updated_at = ?
        WHERE id = ? AND state <> 'paused'`,
    ).run(stamp, stamp, feed);
    return true;
  }).immediate();
}

function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.min(attempts, 20), BACKOFF_MAX_MS);
}

function markRetry(db: DB, feed: CalendarFeedId, message: string, at: number): void {
  const stamp = new Date(at).toISOString();
  const attempts = (feedRow(db, feed)?.attempts ?? 0) + 1;
  db.query(
    `UPDATE calendar_feeds
        SET attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
      WHERE id = ? AND state <> 'paused'`,
  ).run(attempts, at + backoffMs(attempts), message, stamp, feed);
}

/**
 * A grant that is gone, or a grant that could write. Both stop this feed and
 * NEITHER touches the other one: two feeds, two credentials, two fates.
 */
function markDisconnected(db: DB, feed: CalendarFeedId, message: string, at: number): void {
  const stamp = new Date(at).toISOString();
  db.query(
    `UPDATE calendar_feeds
        SET state = 'disconnected', last_error = ?, attempts = 0,
            next_attempt_at = NULL, updated_at = ?
      WHERE id = ? AND state <> 'paused'`,
  ).run(message, stamp, feed);
}

/** One sync per feed at a time. A slow Google must not stack ticks. */
const inFlight = new Map<CalendarFeedId, Promise<SyncOutcome>>();

export function syncFeed(db: DB, feed: CalendarFeedId, at: number): Promise<SyncOutcome> {
  const running = inFlight.get(feed);
  if (running) return running;
  const job = runSync(db, feed, at).finally(() => {
    inFlight.delete(feed);
  });
  inFlight.set(feed, job);
  return job;
}

/** One family or work calendar, open for reading: the same three questions whichever service answers. */
type Source = {
  email: () => Promise<string | null>;
  list: (window: SyncWindow) => Promise<GoogleEvent[]>;
  get: (id: string) => Promise<{ status: number; event: GoogleEvent | null }>;
};

async function openGoogle(client: OAuthClient, refreshToken: string, calendarId: string): Promise<Source> {
  const { token } = await accessToken(client, refreshToken);
  return {
    email: () => accountEmail(token),
    list: (window) => listEvents(token, calendarId, window),
    get: (id) => getEvent(token, calendarId, id),
  };
}

function openApple(config: AppleConfig): Source {
  return {
    email: async () => config.appleId,
    list: (window) => listAppleEvents(config, window),
    get: (id) => getAppleEvent(config, id),
  };
}

async function runSync(db: DB, feed: CalendarFeedId, at: number): Promise<SyncOutcome> {
  const config = feedConfig(feed);
  if (!config.configured) {
    return { feed, result: 'dormant' };
  }

  const row = feedRow(db, feed);
  if (row?.state === 'paused') return { feed, result: 'paused' };

  // Credentials this feed can use, but no client to exchange them at. That is a
  // configuration mistake rather than nothing-configured, so it is named on the
  // Keeper's desk rather than passed off as `dormant` — and Google is never
  // reached for, because there is nothing to reach with.
  if (!config.apple && !config.client) {
    const message = missingClientMessage(feed);
    markDisconnected(db, feed, message, at);
    return { feed, result: 'disconnected', error: message };
  }

  try {
    const source = config.apple
      ? openApple(config.apple)
      : await openGoogle(config.client!, config.refreshToken!, config.calendarId!);
    // The moment the sync begins reading: a wall write answered after it wins (`write/keep.ts`).
    const startedAt = Date.now();
    const email = await source.email();
    const window = syncWindow(at);
    const items = await source.list(window);
    const listed = items.map((event) => ({ event, row: toRow(feed, event) }));
    const rows = listed.map(({ row }) => row).filter((item): item is EventRow => item !== null);
    const keep = feed === 'family'
      ? { listed, startedAt, window, fetched: await fetchMissing(db, source, items, window) }
      : undefined;

    // The Keeper may have paused this feed while the request was in the air, in
    // which case nothing is written and the honest outcome is `paused` — not a
    // `synced` that quietly did nothing.
    if (!replaceWindow(db, feed, rows, at, keep)) return { feed, result: 'paused' };
    if (email) {
      db.query(
        "UPDATE calendar_feeds SET account_email = ? WHERE id = ? AND state <> 'paused'",
      ).run(email, feed);
    }
    return { feed, result: 'synced', events: rows.length };
  } catch (error) {
    const message =
      error instanceof GoogleError ? error.message : 'the sync failed unexpectedly';
    const kind = error instanceof GoogleError ? error.kind : 'other';
    if (kind === 'auth' || kind === 'scope') {
      markDisconnected(db, feed, message, at);
      return { feed, result: 'disconnected', error: message };
    }
    markRetry(db, feed, message, at);
    return { feed, result: 'retrying', error: message };
  }
}

/**
 * The wall's own events the list left out, each asked for by id with the
 * family READ key (at most ten a tick). What a get says is read by the
 * reconcile rule; a failed get keeps the row there is.
 */
async function fetchMissing(db: DB, source: Source, items: GoogleEvent[], window: SyncWindow): Promise<Map<string, Fetched>> {
  const fetched = new Map<string, Fetched>();
  for (const id of missingTracked(db, items, window)) {
    try {
      const { status, event } = await source.get(id);
      // A wall event made repeating on a phone is listed as its instances; the master by id is no row (review finding 5).
      if (event && Array.isArray((event as { recurrence?: unknown }).recurrence)) {
        fetched.set(id, { kind: 'missing' });
        continue;
      }
      const row = event && event.status !== 'cancelled' ? toRow('family', event) : null;
      fetched.set(id, row ? { kind: 'live', row }
        : (status === 200 && event?.status === 'cancelled') || status === 410 ? { kind: 'gone' }
          : status === 404 ? { kind: 'missing' } : { kind: 'failed' });
    } catch (error) {
      if (!(error instanceof GoogleError)) throw error;
      fetched.set(id, { kind: 'failed' });
    }
  }
  return fetched;
}

/** Which feeds this tick should actually reach for. */
export function dueFeeds(db: DB, at: number): CalendarFeedId[] {
  return FEED_IDS.filter((id) => {
    if (!feedConfig(id).configured) return false;
    const row = feedRow(db, id);
    if (!row) return true;
    if (row.state === 'paused' || row.state === 'disconnected') return false;
    return row.next_attempt_at === null || row.next_attempt_at <= at;
  });
}

/** One pass over both feeds. Exported so a test can drive it with a fake clock. */
export async function tick(db: DB, at: number): Promise<SyncOutcome[]> {
  const outcomes: SyncOutcome[] = [];
  const due = new Set(dueFeeds(db, at));
  for (const id of FEED_IDS) {
    if (!due.has(id)) {
      const row = feedRow(db, id);
      const result: SyncOutcome['result'] = !feedConfig(id).configured
        ? 'dormant'
        : row?.state === 'paused'
          ? 'paused'
          : row?.state === 'disconnected'
            ? 'disconnected'
            : 'waiting';
      outcomes.push({ feed: id, result });
      continue;
    }
    outcomes.push(await syncFeed(db, id, at));
  }
  // Then the wall's saves still not sure are asked about (`write/settle.ts`); nothing without the wall's key.
  // A failure here must not cost the tick its sync outcomes; it is logged by kind only.
  try {
    await settleDue(db, at);
  } catch {
    console.error('The Calendar · wall settle: failed');
  }
  return outcomes;
}

function logOutcome(outcome: SyncOutcome): void {
  const detail =
    outcome.result === 'synced'
      ? `${outcome.events} events`
      : outcome.error ?? 'nothing to do';
  console.log(`The Calendar · ${outcome.feed}: ${outcome.result} — ${detail}`);
}

/**
 * The background lane, started by the SERVER ENTRY POINT alone.
 *
 * Nothing configured is a normal, supported state: one line, no timer, no
 * retries, and every surface goes on answering `not_connected` forever.
 */
/**
 * Why The Calendar would not run at all, or null when at least one feed can.
 *
 * Dormant means NO feed can sync — not "the shared client is missing", which
 * stopped being the same thing once each feed could carry its own client pair.
 * Separated from `startCalendar` so the decision can be probed without starting
 * a timer.
 */
export function dormantReason(): string | null {
  if (liveFeeds().length > 0) return null;
  if (appleChosen()) return `Apple Calendar still needs ${missingAppleSettings().join(' and ')}`;
  return anyConfigured()
    ? 'no configured feed has an OAuth client — set BURROW_CAL_CLIENT_ID and ' +
      'BURROW_CAL_CLIENT_SECRET, or a per-feed pair like BURROW_CAL_WORK_CLIENT_ID ' +
      'and BURROW_CAL_WORK_CLIENT_SECRET'
    : 'neither feed has both a refresh token and a calendar id';
}

export function startCalendar(db: DB): void {
  seedFeeds(db, Date.now());

  const dormant = dormantReason();
  if (dormant) {
    console.log(`The Calendar is dormant: ${dormant}`);
    return;
  }

  const run = () => {
    void tick(db, Date.now())
      .then((outcomes) => outcomes.forEach(logOutcome))
      .catch(() => console.error('The Calendar tick failed'));
  };

  run();
  const handle = setInterval(run, pollMs());
  (handle as unknown as { unref?: () => void }).unref?.();
  // The feeds that can actually sync, not merely the ones with credentials.
  const feeds = liveFeeds()
    .map(({ id }) => id)
    .join(', ');
  console.log(`The Calendar is mirroring ${feeds} every ${Math.round(pollMs() / 1000)}s`);
}
