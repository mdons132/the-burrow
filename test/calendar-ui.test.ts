import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MOBILE_PINNED_HREFS } from '../client/src/App.tsx';
import type {
  CalendarEvent,
  CalendarFeed,
  CalendarRange,
  CalendarState,
} from '../client/src/api.ts';
import {
  CalendarView,
  calendarSync,
  eventsByDay,
  eventTimeLabel,
  feedStateNote,
  monthGrid,
  monthTitle,
  sortEvents,
  todayIn,
} from '../client/src/screens/Calendar.tsx';
import {
  CALENDAR_DROP_IN,
  CalendarKeeperView,
  actionsFor,
  applyFeed,
  canOpenCalendarKeeper,
  feedStateWord,
  lastSyncedWord,
  nothingConfigured,
} from '../client/src/screens/CalendarKeeper.tsx';

const ROOT = join(import.meta.dir, '..');
const NOW = new Date('2026-11-05T15:00:00.000Z');
const NOOP = () => undefined;

function source(path: string): string {
  return readFileSync(join(ROOT, path), 'utf8');
}

/** renderToStaticMarkup escapes apostrophes; assert against what it prints. */
function escaped(text: string): string {
  return text.replace(/'/g, '&#x27;').replace(/"/g, '&quot;');
}

const FAMILY: CalendarFeed = {
  id: 'family',
  label: 'Family',
  person: null,
  state: 'connected',
  account_email: 'family@example.com',
  last_synced_at: '2026-11-05T14:56:00.000Z',
  last_error: null,
  stale: false,
};

const WORK: CalendarFeed = {
  id: 'work',
  label: 'Dad · work',
  person: { id: 'usr_alex', name: 'Dad' },
  state: 'connected',
  account_email: 'alex@example.com',
  last_synced_at: '2026-11-05T14:56:00.000Z',
  last_error: null,
  stale: false,
};

/**
 * The 2026-11-01 week is the DST seam in America/Chicago — the clocks go back
 * at 02:00 on the Sunday the grid opens on. Every placement below is by the
 * server's `days`, so the seam can only bite if the grid stops trusting it.
 */
const EVENTS: CalendarEvent[] = [
  {
    id: 'work:dst-sunday',
    feed: 'work',
    title: 'Contract review — Acme (confidential)',
    location: 'Zoom',
    all_day: false,
    start: '2026-11-01T20:00:00.000Z',
    end: '2026-11-01T21:00:00.000Z',
    start_date: null,
    end_date: null,
    days: ['2026-11-01'],
    start_label: '2:00 PM',
    end_label: '3:00 PM',
  },
  {
    id: 'family:fall-break',
    feed: 'family',
    title: 'Fall break',
    location: null,
    all_day: true,
    start: null,
    end: null,
    start_date: '2026-11-02',
    end_date: '2026-11-03',
    days: ['2026-11-02'],
    start_label: null,
    end_label: null,
  },
  {
    id: 'family:grandma',
    feed: 'family',
    title: 'Grandma stays',
    location: 'The Burrow',
    all_day: true,
    start: null,
    end: null,
    start_date: '2026-11-10',
    end_date: '2026-11-13',
    days: ['2026-11-10', '2026-11-11', '2026-11-12'],
    start_label: null,
    end_label: null,
  },
  {
    id: 'family:late-drive',
    feed: 'family',
    title: 'Drive home from Nana’s',
    location: 'I-30',
    all_day: false,
    start: '2026-11-08T04:30:00.000Z',
    end: '2026-11-08T06:30:00.000Z',
    start_date: null,
    end_date: null,
    days: ['2026-11-07', '2026-11-08'],
    start_label: '10:30 PM',
    end_label: '12:30 AM',
  },
  ...Array.from({ length: 4 }, (_, index): CalendarEvent => ({
    id: `work:busy-${index}`,
    feed: 'work',
    title: `Sponsor call ${index + 1}`,
    location: null,
    all_day: false,
    start: `2026-11-05T1${index + 4}:00:00.000Z`,
    end: `2026-11-05T1${index + 4}:30:00.000Z`,
    start_date: null,
    end_date: null,
    days: ['2026-11-05'],
    start_label: `${index + 8}:00 AM`,
    end_label: `${index + 8}:30 AM`,
  })),
];

const RANGE: CalendarRange = {
  from: '2026-11-01',
  to: '2026-12-05',
  tz: 'America/Chicago',
  events: EVENTS,
  synced_at: '2026-11-05T14:56:00.000Z',
  stale: false,
  feeds: [FAMILY, WORK],
};

function monthHtml(range: CalendarRange | null, over: Partial<{
  selected: string | null;
  reachable: boolean;
  keeper: boolean;
}> = {}): string {
  return renderToStaticMarkup(
    createElement(CalendarView, {
      cursor: { year: 2026, month: 10 },
      today: '2026-11-05',
      selected: over.selected ?? null,
      range,
      reachable: over.reachable ?? true,
      now: NOW,
      keeper: over.keeper ?? false,
      onMonth: NOOP,
      onOpenDay: NOOP,
      onCloseDay: NOOP,
      onKeeper: NOOP,
    }),
  );
}

function cellFor(html: string, day: string): string {
  const start = html.indexOf(`data-cal-day="${day}"`);
  expect(start, `the grid prints a cell for ${day}`).toBeGreaterThan(-1);
  const open = html.lastIndexOf('<button', start);
  const close = html.indexOf('</button>', start);
  return html.slice(open, close + '</button>'.length);
}

function keeperHtml(state: CalendarState, notice: string | null = null): string {
  return renderToStaticMarkup(
    createElement(CalendarKeeperView, {
      state,
      now: NOW,
      pending: null,
      notice,
      onAction: NOOP,
    }),
  );
}

function keeperState(feeds: CalendarFeed[]): CalendarState {
  return {
    feeds,
    now: NOW.toISOString(),
    tz: 'America/Chicago',
    synced_at: feeds.find((feed) => feed.last_synced_at)?.last_synced_at ?? null,
    stale: false,
    stale_after_ms: 7_200_000,
  };
}

describe('The Calendar — the month page', () => {
  test('November 2026 opens as a Sunday-first grid of whole weeks, today marked', () => {
    const html = monthHtml(RANGE);
    const grid = monthGrid({ year: 2026, month: 10 });

    expect(html.length).toBeGreaterThan(0);
    expect(grid.from).toBe('2026-11-01');
    expect(grid.to).toBe('2026-12-05');
    expect(grid.weeks).toHaveLength(5);
    expect(grid.weeks.flat()).toHaveLength(35);
    expect(monthTitle({ year: 2026, month: 10 })).toBe('November 2026');
    expect(html).toContain('>The Calendar<');
    expect(html).toContain('>November 2026<');
    expect(html.match(/data-cal-day="/g) ?? []).toHaveLength(35);
    expect(html).toContain('>Sun</span>');
    expect(html).toContain('>Sat</span>');
    expect(cellFor(html, '2026-11-05')).toContain('data-today="true"');
    expect(cellFor(html, '2026-11-04')).toContain('data-today="false"');
    // Leading/trailing days are dimmed, never dropped.
    expect(cellFor(html, '2026-12-01')).toContain('data-outside="true"');
    expect(cellFor(html, '2026-11-30')).toContain('data-outside="false"');
    expect(html.match(/data-outside="true"/g) ?? []).toHaveLength(5);
  });

  test('a six-row month and a four-row month both ask for exactly what they draw', () => {
    const six = monthGrid({ year: 2026, month: 7 });
    const four = monthGrid({ year: 2026, month: 1 });

    expect(six.weeks).toHaveLength(6);
    expect(six.from).toBe('2026-07-26');
    expect(six.to).toBe('2026-09-05');
    expect(six.weeks.flat()).toHaveLength(42);
    expect(four.weeks).toHaveLength(4);
    expect(four.from).toBe('2026-02-01');
    expect(four.to).toBe('2026-02-28');
    // The contract caps a range request at 62 days; the widest grid is 42.
    expect(six.weeks.flat().length).toBeLessThanOrEqual(62);
  });

  test('every event lands on every day it touches, all-day first', () => {
    const byDay = eventsByDay(EVENTS);
    const html = monthHtml(RANGE);

    expect(byDay.size).toBeGreaterThan(0);
    expect(byDay.get('2026-11-10')?.map((event) => event.id)).toEqual(['family:grandma']);
    expect(byDay.get('2026-11-12')?.map((event) => event.id)).toEqual(['family:grandma']);
    expect(byDay.get('2026-11-13')).toBeUndefined();
    // The cross-midnight drive is printed on both of its days.
    expect(byDay.get('2026-11-07')?.map((event) => event.id)).toEqual(['family:late-drive']);
    expect(byDay.get('2026-11-08')?.map((event) => event.id)).toEqual(['family:late-drive']);
    expect(cellFor(html, '2026-11-07')).toContain('Drive home');
    expect(cellFor(html, '2026-11-08')).toContain('Drive home');
    expect(cellFor(html, '2026-11-11')).toContain('Grandma stays');

    const mixed = sortEvents([EVENTS[0]!, EVENTS[1]!]);
    expect(mixed.map((event) => event.id)).toEqual(['family:fall-break', 'work:dst-sunday']);
  });

  test('the two feeds print in their own ink, and work carries its feed label', () => {
    const html = monthHtml(RANGE);
    const dst = cellFor(html, '2026-11-01');

    expect(html).toContain('data-feed="family"');
    expect(html).toContain('data-feed="work"');
    expect(dst).toContain('data-feed="work"');
    expect(dst).toContain('>2:00 PM</span>');
    expect(dst).toContain('>Dad · work · </span>');
    expect(cellFor(html, '2026-11-02')).not.toContain('Dad · work');
    // The legend sits under the masthead, one row per feed, on the ground.
    expect(html).toContain('class="cal-legend"');
    expect(html).toContain('class="cal-legend-row" data-feed="family"');
    expect(html).toContain('class="cal-legend-row" data-feed="work"');
    expect(html).toContain('>Dad · work</span>');
  });

  test('a work title is printed exactly as it arrived — no filter, no redaction', () => {
    const html = monthHtml(RANGE, { selected: '2026-11-01' });
    const files = ['client/src/screens/Calendar.tsx', 'client/src/screens/CalendarKeeper.tsx'];
    const sources = files.map((path) => ({ path, content: source(path) }));

    expect(html).toContain('Contract review — Acme (confidential)');
    expect(sources.length).toBe(files.length);
    for (const { path, content } of sources) {
      expect(content.length, `${path} is a non-empty sweep target`).toBeGreaterThan(0);
      expect(content, `${path} carries no redaction path`).not.toMatch(
        /redact|sanitis|sanitiz|censor|scrub|obfuscat|maskTitle|hideTitle/i,
      );
    }
  });

  test('a cell that overflows says "+N more" instead of growing', () => {
    const busy = cellFor(monthHtml(RANGE), '2026-11-05');

    expect(eventsByDay(EVENTS).get('2026-11-05')).toHaveLength(4);
    expect(busy).toContain('>Sponsor call 1<');
    expect(busy).toContain('>Sponsor call 2<');
    expect(busy).not.toContain('>Sponsor call 3<');
    expect(busy).toContain('+2 more');
    expect(cellFor(monthHtml(RANGE), '2026-11-11')).not.toContain('more<');
  });

  test('opening a day prints its events with times, place and feed label', () => {
    const html = monthHtml(RANGE, { selected: '2026-11-07' });
    const quiet = monthHtml(RANGE, { selected: '2026-11-09' });

    expect(html).toContain('data-cal-detail="2026-11-07"');
    expect(html).toContain('class="cal-detail-time">10:30 PM – 12:30 AM<');
    expect(html).toContain('class="cal-detail-where">I-30<');
    expect(html).toContain('aria-label="Close this day"');
    // A backdrop exists only on glass; the desk shows the same node as a column.
    expect(html).toContain('class="cal-detail-backdrop touch-only"');
    expect(quiet).toContain('Nothing on this day.');

    const work = monthHtml(RANGE, { selected: '2026-11-01' });
    expect(work).toContain('class="cal-detail-time">2:00 PM – 3:00 PM<');
    expect(work).toContain('class="cal-detail-feed">Dad · work · <');
    expect(monthHtml(RANGE, { selected: '2026-11-02' }))
      .toContain('class="cal-detail-time">All day<');
    expect(eventTimeLabel(EVENTS[1]!)).toBe('All day');
    expect(eventTimeLabel(EVENTS[0]!)).toBe('2:00 PM – 3:00 PM');
  });

  test('the day detail only exists when a day is open', () => {
    expect(monthHtml(RANGE)).not.toContain('cal-detail');
    expect(monthHtml(RANGE, { selected: '2026-11-07' })).toContain('cal-detail');
  });

  test('the Keeper door is offered to a Keeper and to nobody else', () => {
    expect(monthHtml(RANGE, { keeper: true })).toContain('class="cal-keeper-link"');
    expect(monthHtml(RANGE, { keeper: false })).not.toContain('cal-keeper-link');
    expect(canOpenCalendarKeeper('admin')).toBe(true);
    expect(canOpenCalendarKeeper('member')).toBe(false);
    expect(canOpenCalendarKeeper('guest')).toBe(false);
  });
});

describe('The Calendar — four honest connection states', () => {
  const cases = [
    {
      name: 'nothing connected',
      kind: 'none',
      text: "The Calendar isn't connected yet",
      input: {
        feeds: [
          { ...FAMILY, state: 'not_connected' as const, last_synced_at: null, stale: true },
          { ...WORK, state: 'not_connected' as const, last_synced_at: null, stale: true },
        ],
        synced_at: null,
        stale: true,
        reachable: true,
      },
    },
    {
      name: 'connected but never synced',
      kind: 'never',
      text: 'never synced yet',
      input: {
        feeds: [{ ...FAMILY, last_synced_at: null, stale: true }],
        synced_at: null,
        stale: true,
        reachable: true,
      },
    },
    {
      name: 'stale',
      kind: 'stale',
      text: 'last checked 8:40 AM — may be out of date',
      input: {
        feeds: [{ ...FAMILY, last_synced_at: '2026-11-05T14:40:00.000Z', stale: true }],
        synced_at: '2026-11-05T14:40:00.000Z',
        stale: true,
        reachable: true,
      },
    },
    {
      name: 'fresh',
      kind: 'fresh',
      text: 'synced 4 min ago',
      input: {
        feeds: [FAMILY],
        synced_at: '2026-11-05T14:56:00.000Z',
        stale: false,
        reachable: true,
      },
    },
  ] as const;

  test('the masthead always says when it last synced, or that it never has', () => {
    expect(cases.length).toBe(4);
    for (const { name, kind, text, input } of cases) {
      const sync = calendarSync({
        feeds: [...input.feeds],
        synced_at: input.synced_at,
        stale: input.stale,
        reachable: input.reachable,
        now: NOW,
        tz: 'America/Chicago',
      });
      expect(sync.kind, name).toBe(kind);
      expect(sync.text, name).toBe(text);

      const html = monthHtml({
        ...RANGE,
        feeds: [...input.feeds],
        synced_at: input.synced_at,
        stale: input.stale,
      });
      expect(html, name).toContain(`class="subline">${escaped(text)}<`);
    }
  });

  test('precedence is fixed: not-connected beats never, never beats stale', () => {
    const sync = calendarSync({
      feeds: [{ ...FAMILY, state: 'not_connected', last_synced_at: null, stale: true }],
      synced_at: '2026-11-05T14:40:00.000Z',
      stale: true,
      reachable: true,
      now: NOW,
    });
    expect(sync.kind).toBe('none');

    const never = calendarSync({
      feeds: [FAMILY],
      synced_at: null,
      stale: true,
      reachable: true,
      now: NOW,
    });
    expect(never.kind).toBe('never');
  });

  test('a server that never answers reads as not connected yet, never as an error', () => {
    const html = monthHtml(null, { reachable: false });

    expect(html).toContain(escaped("The Calendar isn't connected yet"));
    expect(html).toContain('data-cal-state="not-connected"');
    expect(html).not.toMatch(/error|failed|could not/i);
    // The month is still drawn, so the family sees where they are.
    expect(html.match(/data-cal-day="/g) ?? []).toHaveLength(35);
    expect(html).toContain('>November 2026<');
  });

  test('a paused or disconnected feed says so in its own legend row', () => {
    const html = monthHtml({
      ...RANGE,
      feeds: [
        { ...FAMILY, state: 'paused' },
        { ...WORK, state: 'disconnected', last_error: 'invalid_grant' },
      ],
    });

    expect(html).toContain('>paused</span>');
    expect(html).toContain('>disconnected — the Keeper can reconnect it</span>');
    expect(feedStateNote({ ...FAMILY, state: 'paused' })).toBe('paused');
    expect(feedStateNote({ ...FAMILY, state: 'not_connected' })).toBe('not connected yet');
    expect(feedStateNote({ ...FAMILY, stale: true })).toBe('may be out of date');
    expect(feedStateNote(FAMILY)).toBeNull();
    // A feed's error text belongs to the Keeper, not the family's month.
    expect(html).not.toContain('invalid_grant');
  });

  test('today is the family timezone’s today, not the machine’s', () => {
    const justBeforeMidnightChicago = new Date('2026-11-06T05:30:00.000Z');
    expect(todayIn('America/Chicago', justBeforeMidnightChicago)).toBe('2026-11-05');
    expect(todayIn('UTC', justBeforeMidnightChicago)).toBe('2026-11-06');
    expect(todayIn('Not/AZone', justBeforeMidnightChicago)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(todayIn(null, justBeforeMidnightChicago)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("The Calendar — the Keeper's desk", () => {
  test('both feeds show state, person, account, last sync and last error', () => {
    const html = keeperHtml(keeperState([
      FAMILY,
      {
        ...WORK,
        state: 'disconnected',
        last_error: 'invalid_grant — Google refused the refresh token',
      },
    ]));

    expect(html.length).toBeGreaterThan(0);
    expect(html).toContain('>The Calendar<');
    expect(html).toContain('data-feed="family"');
    expect(html).toContain('data-feed="work"');
    expect(html).toContain('>Dad · work</h3>');
    expect(html).toContain('>Dad</dd>');
    expect(html).toContain('>the house</dd>');
    expect(html).toContain('>family@example.com</dd>');
    expect(html).toContain('>alex@example.com</dd>');
    expect(html).toContain('Last error: invalid_grant — Google refused the refresh token');
    expect(html).toContain('data-state="disconnected"');
    expect(html).toContain('>disconnected</span>');
    expect(html).toContain('8:56 AM · 4 min ago');
    expect(lastSyncedWord(FAMILY, NOW, 'America/Chicago')).toBe('8:56 AM · 4 min ago');
    expect(html).toContain('This page never changes these calendars.');
  });

  test('the three actions are offered only where they mean something', () => {
    const html = keeperHtml(keeperState([FAMILY, { ...WORK, state: 'paused' }]));

    expect(actionsFor(FAMILY)).toEqual(['sync', 'pause']);
    expect(actionsFor({ ...FAMILY, state: 'disconnected' })).toEqual(['sync', 'pause']);
    expect(actionsFor({ ...FAMILY, state: 'paused' })).toEqual(['resume']);
    expect(actionsFor({ ...FAMILY, state: 'not_connected' })).toEqual([]);
    expect(html).toContain('data-cal-action="family:sync"');
    expect(html).toContain('data-cal-action="family:pause"');
    expect(html).toContain('data-cal-action="work:resume"');
    expect(html).not.toContain('data-cal-action="work:pause"');
    expect(html).toContain('>Sync now</button>');
  });

  test('a returned feed replaces its own row and nothing else', () => {
    const before = keeperState([FAMILY, WORK]);
    const after = applyFeed(before, { ...WORK, state: 'paused', last_error: null });

    expect(after.feeds).toHaveLength(2);
    expect(after.feeds[0]).toEqual(FAMILY);
    expect(after.feeds[1]!.state).toBe('paused');
    expect(before.feeds[1]!.state).toBe('connected');
    expect(feedStateWord(after.feeds[1]!)).toBe('paused');
    expect(feedStateWord({ ...FAMILY, stale: true })).toBe('connected · may be out of date');
    expect(lastSyncedWord({ ...FAMILY, last_synced_at: null }, NOW)).toBe('never synced');
  });

  test('nothing configured names the env drop-in and no secret at all', () => {
    const empty = keeperState([
      { ...FAMILY, state: 'not_connected', account_email: null, last_synced_at: null, stale: true },
      { ...WORK, state: 'not_connected', account_email: null, person: null, last_synced_at: null, stale: true },
    ]);
    const html = keeperHtml(empty);

    expect(nothingConfigured(empty)).toBe(true);
    expect(nothingConfigured(keeperState([FAMILY, WORK]))).toBe(false);
    expect(CALENDAR_DROP_IN).toBe('burrow.service.d/calendar.conf');
    expect(html).toContain('data-cal-state="unconfigured"');
    expect(html).toContain('burrow.service.d/calendar.conf');
    expect(html).toContain('>none on file</dd>');
    expect(html).toContain('>never synced</dd>');
    expect(html).not.toMatch(/client_secret|refresh_token|access_token|password|Bearer /i);
    expect(html).not.toContain('data-cal-action=');
  });
});

describe('The Calendar leaves the rest of the Burrow alone', () => {
  test('the five phone bar slots are the approved ones, and the Calendar is not among them', () => {
    expect(MOBILE_PINNED_HREFS).toEqual([
      '/',
      '/remembrall',
      '/tasks',
      '/owlery',
    ]);
    expect(MOBILE_PINNED_HREFS).not.toContain('/calendar');
  });

  test('every machine-readable name the client owns is `calendar`', () => {
    const app = source('client/src/App.tsx');
    const screen = source('client/src/screens/Calendar.tsx');
    const keeper = source('client/src/screens/CalendarKeeper.tsx');
    const css = source('client/src/calendar.css');
    const corpus = [app, screen, keeper, css];

    expect(corpus.every((text) => text.length > 0)).toBe(true);
    expect(app).toContain("path === '/calendar'");
    expect(app).toContain("path === '/calendar/keeper'");
    expect(app).toContain("import './calendar.css';");
    expect(screen).toContain("go('/calendar/keeper')");
    // The family name lives in the masthead only.
    expect(screen).toContain('title="The Calendar"');
    expect(keeper).toContain('title="The Calendar"');
    expect(css).toContain('.cal-page');
    for (const text of corpus) {
      expect(text).not.toMatch(/["'`]\/calender/i);
    }
  });
});

describe('month chip — the clock keeps a breath from the title', () => {
  test('.cal-chip-time carries a right margin (caught on real pixels 2026-08-29: "7:44 PMHomeschool")', () => {
    const css = source('client/src/calendar.css');
    expect(css.length).toBeGreaterThan(1000);
    const rule = css.match(/\.cal-chip-time\s*\{[^}]*\}/);
    expect(rule).not.toBeNull();
    expect(rule![0]).toMatch(/margin-right:\s*0?\.[2-9]em|margin-right:\s*[1-9]px/);
  });
});

describe('day sheet on a phone — the page holds still and nothing hides under the bar', () => {
  const screen = source('client/src/screens/Calendar.tsx');
  const css = source('client/src/calendar.css');

  test('DayDetail locks body scroll while open, the way Training and the More sheet do (caught on real glass 2026-08-30: dragging the sheet scrolled the month behind it)', () => {
    expect(screen).toContain("import { lockBodyScroll } from '../App.tsx';");
    expect(screen).toContain('return lockBodyScroll(document.body, scrollY');
    expect(screen).toContain("matchMedia('(max-width: 1099px)')");
    expect(screen).not.toMatch(/function\s+lockBodyScroll/);
  });

  test('the fixed sheet docks ABOVE the tab bar instead of running underneath it', () => {
    const rule = css.match(/\.card\.cal-detail\s*\{[^}]*\}/g)?.find((r) => r.includes('position: fixed'));
    expect(rule).toBeDefined();
    // bottom must reserve the bar (70px = 8+52+10 from family-shell.css) plus the safe area,
    // and the max-height must shrink by the same amount so the sheet never exceeds the visible band.
    expect(rule!).toMatch(/bottom:\s*calc\([^)]*env\(safe-area-inset-bottom\)\)/);
    expect(rule!).not.toMatch(/bottom:\s*0\b/);
    expect(rule!).toMatch(/max-height:\s*calc\(100dvh[^;]*env\(safe-area-inset-bottom\)\)\s*;/);
  });
});
