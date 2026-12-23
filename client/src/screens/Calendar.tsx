import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type CalendarEvent,
  type CalendarFeed,
  type CalendarFeedId,
  type CalendarRange,
  type Person,
  isRefusal,
} from '../api.ts';
import { kept } from '../kept.ts';
import { LONG_DATE, Masthead, plural, SHORT_DATE } from '../ui.tsx';
import { lockBodyScroll } from '../App.tsx';
import { Icon } from '../icons.tsx';

/**
 * THE CALENDAR — the month.
 *
 * A read-only mirror of two Google feeds. Nothing here writes to Google, and
 * nothing here filters, hides or rewrites a title: a work event's title is
 * printed exactly as it arrived, with its feed's label in front of it. The
 * only thing this screen decides is where a day sits in the grid.
 *
 * Dates are YYYY-MM-DD strings throughout, anchored at UTC noon whenever a
 * Date is needed, so no arithmetic can fall through a DST seam.
 */

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

/** How many chips a cell prints before it says "+N more" instead of growing. */
export const CELL_EVENT_LIMIT = 3;

export type CalendarViewMode = 'month' | 'week';
export type MonthCursor = { year: number; month: number };

export function noonUtc(day: string): Date {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, date ?? 1, 12));
}

export function dayKey(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function addDays(day: string, count: number): string {
  const date = noonUtc(day);
  date.setUTCDate(date.getUTCDate() + count);
  return dayKey(date);
}

export function monthTitle({ year, month }: MonthCursor): string {
  return `${MONTHS[month] ?? ''} ${year}`;
}

export function shiftMonth({ year, month }: MonthCursor, delta: number): MonthCursor {
  const moved = new Date(Date.UTC(year, month + delta, 1, 12));
  return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() };
}

/**
 * Sunday-first, whole weeks, four to six rows — never a fixed six, so a month
 * that fits in five does not print an empty row. `from`/`to` are what the
 * range call asks the server for, so the grid and the fetch can never disagree.
 */
export function monthGrid(cursor: MonthCursor): {
  from: string;
  to: string;
  weeks: string[][];
} {
  const first = new Date(Date.UTC(cursor.year, cursor.month, 1, 12));
  const lead = first.getUTCDay();
  const daysInMonth = new Date(Date.UTC(cursor.year, cursor.month + 1, 0, 12)).getUTCDate();
  const rows = Math.ceil((lead + daysInMonth) / 7);
  const from = addDays(dayKey(first), -lead);
  const weeks: string[][] = [];
  for (let row = 0; row < rows; row += 1) {
    weeks.push(Array.from({ length: 7 }, (_, column) => addDays(from, row * 7 + column)));
  }
  const lastWeek = weeks[weeks.length - 1]!;
  return { from, to: lastWeek[6]!, weeks };
}

export function sundayOf(day: string): string {
  return addDays(day, -noonUtc(day).getUTCDay());
}

export function weekGrid(sunday: string): { from: string; to: string; days: string[] } {
  const days = Array.from({ length: 7 }, (_, index) => addDays(sunday, index));
  return { from: sunday, to: days[6]!, days };
}

export function weekTitle(sunday: string): string {
  const first = noonUtc(sunday);
  const last = noonUtc(addDays(sunday, 6));
  const shortDate = (date: Date) => date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
  const firstYear = first.getUTCFullYear();
  const lastYear = last.getUTCFullYear();

  if (firstYear !== lastYear) {
    return `${shortDate(first)}, ${firstYear} – ${shortDate(last)}, ${lastYear}`;
  }
  if (first.getUTCMonth() !== last.getUTCMonth()) {
    return `${shortDate(first)} – ${shortDate(last)}, ${firstYear}`;
  }
  return `${shortDate(first)} – ${last.getUTCDate()}, ${firstYear}`;
}

export function shiftWeek(sunday: string, delta: number): string {
  return addDays(sunday, 7 * delta);
}

export function fetchWindow(
  view: CalendarViewMode,
  cursor: MonthCursor,
  week: string,
): { from: string; to: string } {
  const grid = view === 'week' ? weekGrid(week) : monthGrid(cursor);
  return { from: grid.from, to: grid.to };
}

export const CALENDAR_VIEW_KEY = 'burrow.calendar.view';

function calendarViewStorage(): Pick<Storage, 'getItem' | 'setItem'> | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}

export function readCalendarView(
  storage: Pick<Storage, 'getItem'> | undefined = calendarViewStorage(),
): CalendarViewMode {
  try { return storage?.getItem(CALENDAR_VIEW_KEY) === 'week' ? 'week' : 'month'; } catch { return 'month'; }
}

export function writeCalendarView(
  mode: CalendarViewMode,
  storage: Pick<Storage, 'setItem'> | undefined = calendarViewStorage(),
) {
  try { storage?.setItem(CALENDAR_VIEW_KEY, mode); } catch { /* The view still works in memory. */ }
}

/** The kept copy of the one range the wrapper reads for this window, or null (smooth pass CONTRACT.md §7.7). It
 *  sends nothing: `fetchWindow` only computes dates, and kept() runs the thunk in capture mode. */
function keptRange(view: CalendarViewMode, cursor: MonthCursor, week: string): CalendarRange | null {
  const span = fetchWindow(view, cursor, week);
  return kept(() => api.calendarRange(span.from, span.to)) ?? null;
}

export function monthOf(day: string): MonthCursor {
  const date = noonUtc(day);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() };
}

export function isInMonth(day: string, cursor: MonthCursor): boolean {
  const at = monthOf(day);
  return at.year === cursor.year && at.month === cursor.month;
}

/** The family's own today, in the house timezone the server named. */
export function todayIn(tz: string | null, now: Date = new Date()): string {
  try {
    if (tz) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(now);
    }
  } catch {
    // An unknown zone is not worth a blank screen; fall through to local time.
  }
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function sortEvents(events: CalendarEvent[]): CalendarEvent[] {
  return [...events].sort((left, right) => {
    if (left.all_day !== right.all_day) return left.all_day ? -1 : 1;
    const byStart = (left.start ?? '').localeCompare(right.start ?? '');
    if (byStart !== 0) return byStart;
    return left.title.localeCompare(right.title);
  });
}

/** One entry per day the event touches — that is what `days` is for. */
export function eventsByDay(events: CalendarEvent[]): Map<string, CalendarEvent[]> {
  const byDay = new Map<string, CalendarEvent[]>();
  for (const event of events) {
    for (const day of event.days) {
      const bucket = byDay.get(day);
      if (bucket) bucket.push(event);
      else byDay.set(day, [event]);
    }
  }
  for (const [day, bucket] of byDay) byDay.set(day, sortEvents(bucket));
  return byDay;
}

export function feedLabel(feeds: CalendarFeed[], id: CalendarFeedId): string {
  return feeds.find((feed) => feed.id === id)?.label ?? (id === 'family' ? 'Family' : 'Work');
}

/**
 * The house clock, not the device clock. `start_label` already arrives in
 * BURROW_TZ, so a sync time printed in the reader's own zone would be the one
 * time on the page that disagreed with every other one.
 */
export function clockLabel(iso: string, tz?: string | null): string {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return iso;
  try {
    return at.toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      ...(tz ? { timeZone: tz } : {}),
    });
  } catch {
    return at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
}

export function agoLabel(iso: string, now: Date): string {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return 'a while ago';
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${plural(hours, 'hour')} ago`;
  return `${plural(Math.floor(hours / 24), 'day')} ago`;
}

export type CalendarSync = {
  kind: 'none' | 'never' | 'stale' | 'fresh';
  text: string;
};

/**
 * Every render of this page says when it last synced, or that it never has.
 * Precedence is fixed: nothing connected wins over never-synced, which wins
 * over stale, which wins over fresh. A page that cannot reach the server at
 * all is "not connected yet" — calm, because that is the ordinary state of a
 * feature whose credentials have not been dropped in yet.
 */
export function calendarSync(input: {
  feeds: CalendarFeed[];
  synced_at: string | null;
  stale: boolean;
  reachable: boolean;
  now: Date;
  tz?: string | null;
}): CalendarSync {
  const live = input.feeds.filter((feed) => feed.state !== 'not_connected');
  if (!input.reachable || live.length === 0) {
    return { kind: 'none', text: "The Calendar isn't connected yet" };
  }
  if (!input.synced_at) return { kind: 'never', text: 'never synced yet' };
  if (input.stale) {
    return {
      kind: 'stale',
      text: `last checked ${clockLabel(input.synced_at, input.tz)} — may be out of date`,
    };
  }
  return { kind: 'fresh', text: `synced ${agoLabel(input.synced_at, input.now)}` };
}

export function feedStateNote(feed: CalendarFeed): string | null {
  if (feed.state === 'paused') return 'paused';
  if (feed.state === 'disconnected') return 'disconnected — the Keeper can reconnect it';
  if (feed.state === 'not_connected') return 'not connected yet';
  if (feed.stale) return 'may be out of date';
  return null;
}

/** All-day first, then the clock. Never a rewritten or filtered title. */
export function eventTimeLabel(event: CalendarEvent): string {
  if (event.all_day) return 'All day';
  if (!event.start_label) return 'Sometime today';
  return event.end_label ? `${event.start_label} – ${event.end_label}` : event.start_label;
}

/**
 * A chip lives inside the day-cell BUTTON, so every node here is phrasing
 * content — spans, never a list. On a phone the text collapses to the
 * accessibility tree and only the feed's dot is printed; the cell's own
 * aria-label still says how many events the day holds.
 */
function EventChip({ event, feeds }: { event: CalendarEvent; feeds: CalendarFeed[] }) {
  const label = event.feed === 'work' ? feedLabel(feeds, 'work') : null;
  return (
    <span className="cal-chip" data-feed={event.feed}>
      <span className="cal-chip-dot" aria-hidden="true" />
      <span className="cal-chip-text">
        {event.all_day ? null : (
          <span className="cal-chip-time">{event.start_label ?? ''}</span>
        )}
        {label ? <span className="cal-chip-feed">{label} · </span> : null}
        {event.title}
      </span>
    </span>
  );
}

export function DayCell({
  day,
  cursor,
  today,
  selected,
  events,
  feeds,
  onOpen,
}: {
  day: string;
  cursor: MonthCursor;
  today: string;
  selected: string | null;
  events: CalendarEvent[];
  feeds: CalendarFeed[];
  onOpen: (day: string) => void;
}) {
  const outside = !isInMonth(day, cursor);
  const shown = events.length > CELL_EVENT_LIMIT
    ? events.slice(0, CELL_EVENT_LIMIT - 1)
    : events;
  const overflow = events.length - shown.length;
  const heading = LONG_DATE(noonUtc(day));
  return (
    <button
      className="cal-cell"
      type="button"
      data-cal-day={day}
      data-outside={outside ? 'true' : 'false'}
      data-today={day === today ? 'true' : 'false'}
      aria-pressed={selected === day}
      aria-label={`${heading}${day === today ? ' · today' : ''} — ${events.length === 0 ? 'nothing on' : plural(events.length, 'event')}`}
      onClick={() => onOpen(day)}
    >
      <span className="cal-cell-date" aria-hidden="true">
        {noonUtc(day).getUTCDate()}
      </span>
      <span className="cal-cell-events">
        {shown.map((event) => (
          <EventChip event={event} feeds={feeds} key={`${day}:${event.id}`} />
        ))}
      </span>
      {overflow > 0 ? <span className="cal-cell-more">+{overflow} more</span> : null}
    </button>
  );
}

export function CalendarLegend({ feeds }: { feeds: CalendarFeed[] }) {
  const rows: CalendarFeedId[] = ['family', 'work'];
  return (
    <ul className="cal-legend">
      {rows.map((id) => {
        const feed = feeds.find((row) => row.id === id) ?? null;
        const note = feed ? feedStateNote(feed) : 'not connected yet';
        return (
          <li className="cal-legend-row" data-feed={id} key={id}>
            <span className="cal-legend-swatch" aria-hidden="true" />
            <span className="cal-legend-label">{feed?.label ?? (id === 'family' ? 'Family' : 'Work')}</span>
            {note ? <span className="cal-legend-note">{note}</span> : null}
          </li>
        );
      })}
    </ul>
  );
}

export function DayDetail({
  day,
  events,
  feeds,
  onClose,
}: {
  day: string;
  events: CalendarEvent[];
  feeds: CalendarFeed[];
  onClose: () => void;
}) {
  // On phone widths the detail is a fixed bottom sheet over the month. Without
  // this lock, a finger dragging the sheet scrolls the month BEHIND it (met on
  // real glass 2026-08-30) — the same trap the More sheet and Training already
  // guard with the shared helper. The desk side column scrolls with the page,
  // so the lock applies only where the sheet does.
  useEffect(() => {
    if (!window.matchMedia('(max-width: 1099px)').matches) return;
    const scrollY = window.scrollY;
    return lockBodyScroll(document.body, scrollY, (top) => window.scrollTo(0, top));
  }, []);
  return (
    <section
      className="card cal-detail"
      role="group"
      aria-label={`${LONG_DATE(noonUtc(day))} in The Calendar`}
      data-cal-detail={day}
    >
      <div className="cal-detail-head">
        <h2>{LONG_DATE(noonUtc(day))}</h2>
        <button
          className="cal-detail-close"
          type="button"
          aria-label="Close this day"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      {events.length === 0 ? (
        <p className="cal-detail-empty">Nothing on this day.</p>
      ) : (
        <ul className="cal-detail-list">
          {events.map((event) => (
            <li className="cal-detail-item" data-feed={event.feed} key={event.id}>
              <span className="cal-detail-time">{eventTimeLabel(event)}</span>
              <span className="cal-detail-title">
                {event.feed === 'work' ? (
                  <span className="cal-detail-feed">{feedLabel(feeds, 'work')} · </span>
                ) : null}
                {event.title}
              </span>
              {event.location ? (
                <span className="cal-detail-where">{event.location}</span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export type CalendarViewProps = {
  cursor: MonthCursor;
  today: string;
  selected: string | null;
  range: CalendarRange | null;
  reachable: boolean;
  now: Date;
  keeper: boolean;
  view?: CalendarViewMode;
  week?: string;
  onMonth: (delta: number) => void;
  onView?: (mode: CalendarViewMode) => void;
  onWeek?: (delta: number) => void;
  onToday?: () => void;
  onOpenDay: (day: string) => void;
  onCloseDay: () => void;
  onKeeper: () => void;
};

export function CalendarView({
  cursor,
  today,
  selected,
  range,
  reachable,
  now,
  keeper,
  view = 'month',
  week = sundayOf(today),
  onMonth,
  onView = () => undefined,
  onWeek = () => undefined,
  onToday = () => undefined,
  onOpenDay,
  onCloseDay,
  onKeeper,
}: CalendarViewProps) {
  const feeds = range?.feeds ?? [];
  const grid = monthGrid(cursor);
  const sevenDays = weekGrid(week);
  const byDay = eventsByDay(range?.events ?? []);
  const sync = calendarSync({
    feeds,
    synced_at: range?.synced_at ?? null,
    stale: range?.stale ?? true,
    reachable,
    now,
    tz: range?.tz ?? null,
  });

  return (
    <main className="cal-page">
      <Masthead title="The Calendar" sub={sync.text} />
      <div className="cal-stack">
        <CalendarLegend feeds={feeds} />

        {sync.kind === 'none' ? (
          <p className="cal-quiet" role="status" data-cal-state="not-connected">
            The Calendar isn&apos;t connected yet. Once the Keeper adds the
            calendar sign-in, the family and work months appear here on their own.
          </p>
        ) : null}

        <div className="cal-viewbar">
          <div className="cal-viewtoggle" role="group" aria-label="View">
            <button
              className="cal-view"
              type="button"
              data-view="month"
              aria-pressed={view === 'month'}
              onClick={() => onView('month')}
            >
              Month
            </button>
            <button
              className="cal-view"
              type="button"
              data-view="week"
              aria-pressed={view === 'week'}
              onClick={() => onView('week')}
            >
              Week
            </button>
          </div>
          <button
            className="cal-today-btn"
            type="button"
            aria-label="Go to today"
            onClick={onToday}
          >
            Today
          </button>
        </div>

        {view === 'month' ? (
          <div className="cal-monthbar">
            <button
              className="cal-step"
              type="button"
              data-cal-step="prev"
              aria-label="The month before"
              onClick={() => onMonth(-1)}
            >
              ‹
            </button>
            <h2 className="cal-month-title">{monthTitle(cursor)}</h2>
            <button
              className="cal-step"
              type="button"
              data-cal-step="next"
              aria-label="The month after"
              onClick={() => onMonth(1)}
            >
              ›
            </button>
          </div>
        ) : (
          <div className="cal-monthbar">
            <button
              className="cal-step"
              type="button"
              data-cal-step="prev"
              aria-label="The week before"
              onClick={() => onWeek(-1)}
            >
              ‹
            </button>
            <h2 className="cal-month-title">{weekTitle(week)}</h2>
            <button
              className="cal-step"
              type="button"
              data-cal-step="next"
              aria-label="The week after"
              onClick={() => onWeek(1)}
            >
              ›
            </button>
          </div>
        )}

        <div className="cal-body" data-open={selected ? 'true' : 'false'}>
          {view === 'month' ? (
            <div className="cal-grid-wrap">
              <div className="cal-weekdays" aria-hidden="true">
                {WEEKDAYS.map((name) => (
                  <span className="cal-weekday" key={name}>{name}</span>
                ))}
              </div>
              <div className="cal-grid">
                {grid.weeks.map((monthWeek) => (
                  <div className="cal-week" key={monthWeek[0]}>
                    {monthWeek.map((day) => (
                      <div className="cal-slot" key={day}>
                        <DayCell
                          day={day}
                          cursor={cursor}
                          today={today}
                          selected={selected}
                          events={byDay.get(day) ?? []}
                          feeds={feeds}
                          onOpen={onOpenDay}
                        />
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="cal-wk" data-cal-week={week}>
              {sevenDays.days.map((day) => {
                const events = byDay.get(day) ?? [];
                const allDay = events.filter((event) => event.all_day);
                const timed = events.filter((event) => !event.all_day);
                const heading = LONG_DATE(noonUtc(day));
                return (
                  <button
                    className="cal-wk-day"
                    type="button"
                    data-cal-day={day}
                    data-today={day === today ? 'true' : 'false'}
                    aria-pressed={selected === day}
                    aria-label={`${heading}${day === today ? ' · today' : ''} — ${events.length === 0 ? 'nothing on' : plural(events.length, 'event')}`}
                    onClick={() => onOpenDay(day)}
                    key={day}
                  >
                    <span className="cal-wk-head">{SHORT_DATE(noonUtc(day))}</span>
                    <span className="cal-wk-allday">
                      {allDay.map((event) => (
                        <span className="cal-wk-chip" data-feed={event.feed} key={event.id}>
                          {event.title}
                        </span>
                      ))}
                    </span>
                    <span className="cal-wk-list">
                      {timed.map((event) => (
                        <span className="cal-wk-chip" data-feed={event.feed} key={event.id}>
                          <span className="cal-wk-time">{event.start_label ?? ''}</span>
                          {event.title}
                        </span>
                      ))}
                    </span>
                    {events.length === 0 ? <span className="cal-wk-empty">—</span> : null}
                  </button>
                );
              })}
            </div>
          )}

          {selected ? (
            <>
              <button
                className="cal-detail-backdrop touch-only"
                type="button"
                tabIndex={-1}
                aria-label="Close this day"
                onClick={onCloseDay}
              />
              <DayDetail
                day={selected}
                events={byDay.get(selected) ?? []}
                feeds={feeds}
                onClose={onCloseDay}
              />
            </>
          ) : null}
        </div>

        {keeper ? (
          <button className="cal-keeper-link" type="button" onClick={onKeeper}>
            Open the Keeper&apos;s calendar desk
          </button>
        ) : null}
      </div>
    </main>
  );
}

export function Calendar({ me, go }: { me: Person; go: (href: string) => void }) {
  const [cursor, setCursor] = useState<MonthCursor>(() => monthOf(todayIn(null)));
  const [view, setView] = useState<CalendarViewMode>(() => readCalendarView());
  const [week, setWeek] = useState(() => sundayOf(todayIn(null)));
  const [range, setRange] = useState<CalendarRange | null>(() => keptRange(view, cursor, week));
  const [reachable, setReachable] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const correctedWeekToHouseTime = useRef(false);
  const fetchRange = useMemo(
    () => fetchWindow(view, cursor, week),
    [view, cursor.year, cursor.month, week],
  );
  const today = todayIn(range?.tz ?? null);

  useEffect(() => {
    let live = true;
    api.calendarRange(fetchRange.from, fetchRange.to)
      .then((next) => {
        if (!live) return;
        setRange(next);
        setReachable(true);
        if (!correctedWeekToHouseTime.current) {
          correctedWeekToHouseTime.current = true;
          setWeek(sundayOf(todayIn(next.tz)));
        }
      })
      .catch((error: unknown) => {
        // 404 while the server side is still being wired, a dropped
        // connection, a refused feed — all of them read the same to the
        // family: the Calendar is not connected yet. Never a crash.
        if (!live) return;
        // A copy of this same window stays on screen when the re-read failed; the shell's line says it is an earlier
        // copy (ISC-36). A refused re-read (401/403) takes it down (ruling iv, ISC-94).
        if (!isRefusal(error) && range !== null && range.from === fetchRange.from && range.to === fetchRange.to) return;
        setRange(null);
        setReachable(false);
      });
    return () => { live = false; };
  }, [fetchRange.from, fetchRange.to]);

  useEffect(() => {
    if (!selected) return;
    // Read at event time; the handler closes over nothing mutable.
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setSelected(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected]);

  return (
    <CalendarView
      cursor={cursor}
      today={today}
      selected={selected}
      range={range}
      reachable={reachable}
      now={new Date()}
      keeper={me.role === 'admin'}
      view={view}
      week={week}
      onMonth={(delta) => {
        setSelected(null);
        setCursor((current) => shiftMonth(current, delta));
      }}
      onView={(mode) => {
        writeCalendarView(mode);
        setSelected(null);
        setView(mode);
        if (mode === view) return;
        if (mode === 'week') {
          const firstOfCursor = dayKey(new Date(Date.UTC(cursor.year, cursor.month, 1, 12)));
          setWeek(sundayOf(isInMonth(today, cursor) ? today : firstOfCursor));
        } else {
          setCursor(monthOf(week));
        }
      }}
      onWeek={(delta) => {
        setSelected(null);
        setWeek((current) => shiftWeek(current, delta));
      }}
      onToday={() => {
        const houseToday = todayIn(range?.tz ?? null);
        setSelected(null);
        if (view === 'month') setCursor(monthOf(houseToday));
        else setWeek(sundayOf(houseToday));
      }}
      onOpenDay={(day) => setSelected((current) => (current === day ? null : day))}
      onCloseDay={() => setSelected(null)}
      onKeeper={() => go('/calendar/keeper')}
    />
  );
}
