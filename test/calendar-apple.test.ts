/**
 * Apple Calendar as the family feed: reading, repeating events, the wall's
 * writes, and what must never happen. The server is a stand-in
 * (`fixtures/fake-apple.ts`); no test here has spoken to iCloud.
 */

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appleCalendars, listAppleEvents, resetAppleTransport, setAppleTransport, trustedUrl } from '../server/modules/calendar/apple/caldav.ts';
import { appleConfig, type AppleConfig } from '../server/modules/calendar/apple/config.ts';
import { instancesOf, newWallIcs, zoneTable } from '../server/modules/calendar/apple/ics.ts';
import { isCalendarDemo } from '../server/demo/index.ts';
import { seedFeeds, viewFeeds } from '../server/modules/calendar/feeds.ts';
import { dormantReason, syncWindow, tick } from '../server/modules/calendar/sync.ts';
import { shiftDay } from '../server/modules/calendar/time.ts';
import { wallIdFor } from '../server/modules/calendar/write/ids.ts';
import { appPassword, mergeEnv, saveEnv, tryWriting } from '../tools/calendar-apple.ts';
import { cleanupWall, configureWall, dayAhead, keyOf, picnic, removeWallDir, wallHouse } from './fixtures/calendar-wall.ts';
import { APPLE_PASSWORD, FAMILY_PATH, FakeApple, SHARD, configureApple, ics } from './fixtures/fake-apple.ts';

const ROOT = join(import.meta.dir, '..');

function appleHouse(opts: Parameters<typeof wallHouse>[0] = { allow: true }) {
  const h = wallHouse(opts);
  const apple = new FakeApple();
  setAppleTransport(apple.transport);
  configureApple();
  const rows = () => h.app.db.query<{ id: string; title: string; start_at: number | null; start_date: string | null }, []>(
    'SELECT id, title, start_at, start_date FROM calendar_events ORDER BY id').all();
  return { ...h, apple, rows, sync: () => tick(h.app.db, Date.now()) };
}

afterEach(() => {
  resetAppleTransport();
  cleanupWall();
});
afterAll(removeWallDir);

const WINDOW = { fromDay: '2026-10-01', toDay: '2026-12-31', timeMin: '2026-10-01T05:00:00.000Z', timeMax: '2027-01-01T06:00:00.000Z' };
const starts = (text: string) => instancesOf(text, WINDOW).map(({ start }) => start!.date ?? start!.dateTime!).sort();

describe('repeating events', () => {
  test('a weekly event keeps its clock time across the autumn change, on its own zone', () => {
    const text = ics(['UID:s', 'DTSTART;TZID=America/New_York:20251007T180000', 'DTEND;TZID=America/New_York:20251007T190000', 'RRULE:FREQ=WEEKLY;UNTIL=20261111T045959Z', 'SUMMARY:Soccer']);
    expect(starts(text)).toEqual([
      '2026-10-06T22:00:00.000Z', '2026-10-13T22:00:00.000Z', '2026-10-20T22:00:00.000Z', '2026-10-27T22:00:00.000Z',
      '2026-11-03T23:00:00.000Z', '2026-11-10T23:00:00.000Z',
    ]);
  });

  test('a skipped date is gone, a moved one is where it was moved to, a cancelled one is marked', () => {
    const base = ['UID:s', 'DTSTART;TZID=America/Chicago:20261201T090000', 'DURATION:PT1H', 'SUMMARY:Swim'];
    const events = instancesOf(ics(
      [...base, 'RRULE:FREQ=DAILY;COUNT=4', 'EXDATE:20261202T150000Z'],
      ['UID:s', 'RECURRENCE-ID;TZID=America/Chicago:20261203T090000', 'DTSTART;TZID=America/Chicago:20261220T120000', 'DURATION:PT1H', 'SUMMARY:Swim, moved'],
      ['UID:s', 'RECURRENCE-ID;TZID=America/Chicago:20261204T090000', 'DTSTART;TZID=America/Chicago:20261204T090000', 'STATUS:CANCELLED', 'SUMMARY:Swim'],
    ), WINDOW);
    expect(events.map(({ summary, status, start }) => [summary, status, start!.dateTime]).sort()).toEqual([
      ['Swim, moved', 'confirmed', '2026-12-20T18:00:00.000Z'],
      ['Swim', 'cancelled', '2026-12-04T15:00:00.000Z'],
      ['Swim', 'confirmed', '2026-12-01T15:00:00.000Z'],
    ]);
    expect(new Set(events.map(({ id }) => id)).size).toBe(3);
  });

  test('all-day repeats are dates, the end is exclusive, and only days in the window are kept', () => {
    const events = instancesOf(ics(['UID:b', 'DTSTART;VALUE=DATE:20100104', 'RRULE:FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=31', 'SUMMARY:Eve']), WINDOW);
    expect(events.map(({ start, end }) => [start, end])).toEqual([[{ date: '2026-12-31' }, { date: '2027-01-01' }]]);
  });

  test('a rule that says "every 0 days" ends rather than hanging', () => {
    expect(starts(ics(['UID:z', 'DTSTART;VALUE=DATE:20261230', 'RRULE:FREQ=DAILY;INTERVAL=0', 'SUMMARY:z'])).length).toBeLessThan(5);
  });
});

test('the zone table of a new event says what the platform says, on both sides of each change', () => {
  const table = zoneTable('America/New_York', Date.parse('2026-12-25T00:00:00Z')).toString();
  expect(table).toContain('BEGIN:DAYLIGHT\r\nDTSTART:20270314T020000\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0400');
  expect(table).toContain('BEGIN:STANDARD\r\nDTSTART:20261101T020000\r\nTZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500');
});

describe('reading', () => {
  test('a sync finds the calendar by name on its numbered host and mirrors it', async () => {
    const h = appleHouse();
    const day = dayAhead();
    h.apple.put('a.ics', ics(['UID:a', `DTSTART;VALUE=DATE:${day.replaceAll('-', '')}`, 'SUMMARY:Phone & <party>', 'LOCATION:Home\\, garden']));
    h.apple.put('bad.ics', 'this is not a calendar');
    expect((await h.sync())[0]).toEqual({ feed: 'family', result: 'synced', events: 1 });
    expect(h.rows()).toMatchObject([{ id: 'family:a', title: 'Phone & <party>', start_date: day }]);
    expect(viewFeeds(h.app.db, Date.now())[0]).toMatchObject({ state: 'connected', stale: false, last_error: null });
    expect(h.google.calls).toEqual([]);
    expect(h.apple.writes()).toEqual([]);

    // The next sync goes straight to the calendar.
    h.apple.calls.length = 0;
    await h.sync();
    expect(h.apple.calls.map(({ method, url }) => [method, url])).toEqual([['REPORT', `${SHARD}${FAMILY_PATH}`]]);
  });

  test('a server that answers with names alone is asked for the events by name', async () => {
    const h = appleHouse();
    h.apple.namesOnly = true;
    h.apple.put('a&b.ics', ics(['UID:a', `DTSTART;VALUE=DATE:${dayAhead().replaceAll('-', '')}`, 'SUMMARY:A']));
    h.apple.put('c.ics', ics(['UID:c', `DTSTART;VALUE=DATE:${dayAhead().replaceAll('-', '')}`, 'SUMMARY:C']));
    await h.sync();
    expect(h.rows().map(({ title }) => title)).toContain('C');
  });

  test('a refused sign-in stops the feed and says what to do, without the password', async () => {
    const h = appleHouse();
    h.apple.password = 'something-else';
    expect((await h.sync())[0]).toMatchObject({ result: 'disconnected', error: expect.stringContaining('app-specific password') });
    const stored = JSON.stringify(h.app.db.query('SELECT * FROM calendar_feeds').all());
    expect(stored).not.toContain(APPLE_PASSWORD);
  });

  test('a busy or silent server is tried again later and the events stay', async () => {
    const h = appleHouse();
    h.apple.put('a.ics', ics(['UID:a', `DTSTART;VALUE=DATE:${dayAhead().replaceAll('-', '')}`, 'SUMMARY:Stays']));
    await h.sync();
    for (const answer of [() => new Response('', { status: 503 }), () => 'lost' as const]) {
      h.apple.answer = answer;
      h.app.db.query('UPDATE calendar_feeds SET next_attempt_at = NULL').run();
      expect((await h.sync())[0]!.result).toBe('retrying');
      expect(h.rows()).toHaveLength(1);
    }
  });

  test('a calendar name nobody has is a refusal, and half-set settings are dormant in words', async () => {
    const h = appleHouse();
    process.env.BURROW_CAL_APPLE_CALENDAR = 'Nope';
    expect((await h.sync())[0]).toMatchObject({ result: 'disconnected', error: expect.stringContaining('names no calendar') });
    delete process.env.BURROW_CAL_APPLE_PASSWORD;
    expect(dormantReason()).toBe('Apple Calendar still needs BURROW_CAL_APPLE_PASSWORD');
    seedFeeds(h.app.db, Date.now());
    expect(viewFeeds(h.app.db, Date.now())[0]).toMatchObject({ state: 'not_connected', last_error: 'Apple Calendar still needs BURROW_CAL_APPLE_PASSWORD' });
  });

  test('Apple settings end the demo and take the family feed from Google', async () => {
    const h = appleHouse();
    configureWall();
    await h.sync();
    expect(h.google.calls).toEqual([]);
    process.env.BURROW_DEMO_MODE = 'on';
    try {
      expect(isCalendarDemo()).toBe(false);
    } finally {
      delete process.env.BURROW_DEMO_MODE;
    }
  });
});

describe('the wall, both ways', () => {
  test('an add reaches Apple once, a phone edit comes back, a change keeps what the phone added, a removal removes', async () => {
    const h = appleHouse();
    await h.sync();
    const session = h.pin('Nora');
    const id = wallIdFor(keyOf(1));
    expect(await (await h.add(picnic(), { session })).json()).toMatchObject({ state: 'saved', event: { title: 'Pancake picnic', start_label: '9:00 AM', end_label: '10:30 AM', added_by: { name: 'Nora' } } });
    // The same sheet sent again is the same event.
    expect(await (await h.add(picnic(), { session })).json()).toMatchObject({ state: 'saved' });
    expect(h.apple.writes()).toHaveLength(1);
    expect(h.apple.writes()[0]).toMatchObject({ method: 'PUT', url: `${SHARD}${FAMILY_PATH}${id}.ics`, ifNoneMatch: '*' });
    expect(h.apple.file(id)!.ics).toContain(`DTSTART;TZID=America/Chicago:${dayAhead().replaceAll('-', '')}T090000`);

    // Edited on a phone whose clock is years slow: the phone's words still win.
    h.apple.put(`${id}.ics`, h.apple.file(id)!.ics
      .replace('SUMMARY:Pancake picnic', 'SUMMARY:Waffle picnic\r\nLOCATION:The park')
      .replace(/LAST-MODIFIED:\w+/, 'LAST-MODIFIED:20200101T000000Z'));
    await Bun.sleep(2);
    await h.sync();
    expect(h.rows()).toMatchObject([{ title: 'Waffle picnic' }]);

    const changed = await h.wall('PATCH', `/wall/events/family:${id}`, { session, body: { title: 'Brunch', day: dayAhead(4), all_day: true, days: 2 } });
    expect(await changed.json()).toMatchObject({ state: 'changed', event: { title: 'Brunch', start_date: dayAhead(4), end_date: shiftDay(dayAhead(4), 2) } });
    expect(h.apple.file(id)!.ics).toContain('LOCATION:The park');
    expect(h.apple.writes().at(-1)!.ifMatch).toBe('"v2"');

    expect(await (await h.wall('DELETE', `/wall/events/family:${id}`, { session })).json()).toMatchObject({ state: 'removed' });
    expect(h.apple.file(id)).toBeUndefined();
    expect(h.rows()).toEqual([]);
  });

  test('an event deleted on a phone leaves the wall at the next sync', async () => {
    const h = appleHouse();
    await h.sync();
    await h.add(picnic(), { session: h.pin('Nora') });
    h.apple.files.clear();
    await Bun.sleep(2);
    await h.sync();
    expect(h.rows()).toEqual([]);
  });

  test('a phone edit between the wall\'s read and its save is never written over', async () => {
    const h = appleHouse();
    await h.sync();
    const session = h.pin('Nora');
    const id = wallIdFor(keyOf(1));
    await h.add(picnic(), { session });
    h.apple.answer = (call) => {
      if (call.method === 'PUT') h.apple.put(`${id}.ics`, h.apple.file(id)!.ics.replace('Pancake', 'Phone'));
      return undefined;
    };
    expect(await (await h.wall('PATCH', `/wall/events/family:${id}`, { session, body: { title: 'Wall', day: dayAhead(), all_day: true } })).json())
      .toMatchObject({ state: 'not_changed', words: 'It changed on a phone. Look again.' });
    expect(h.apple.file(id)!.ics).toContain('SUMMARY:Phone picnic');
  });

  test('a save whose answer was lost is found again, not made twice', async () => {
    const h = appleHouse();
    await h.sync();
    let dropped = false;
    h.apple.answer = (call) => {
      if (call.method !== 'PUT' || dropped) return undefined;
      dropped = true;
      h.apple.put(call.url.split('/').at(-1)!, call.body);
      return 'lost';
    };
    expect(await (await h.add(picnic(), { session: h.pin('Nora') })).json()).toMatchObject({ state: 'saved' });
    expect(h.apple.files.size).toBe(1);
  });

  test('a repeating wall event, or one with guests, is left to the phone', async () => {
    for (const line of ['RRULE:FREQ=WEEKLY', 'ATTENDEE:mailto:guest@example.test']) {
      const h = appleHouse();
      await h.sync();
      const session = h.pin('Nora');
      const id = wallIdFor(keyOf(1));
      await h.add(picnic(), { session });
      h.apple.put(`${id}.ics`, h.apple.file(id)!.ics.replace('SEQUENCE:0', `SEQUENCE:1\r\n${line}`));
      const writes = h.apple.writes().length;
      expect(await (await h.wall('DELETE', `/wall/events/family:${id}`, { session })).json()).toMatchObject({ state: 'not_removed' });
      expect(h.apple.writes()).toHaveLength(writes);
    }
  });

  test('a view-only calendar shows but cannot be added to, and says so', async () => {
    const h = appleHouse();
    h.apple.privileges = ['read'];
    await h.sync();
    expect(await (await h.add(picnic(), { session: h.pin('Nora') })).json()).toMatchObject({ state: 'not_saved' });
    expect(h.apple.writes()).toEqual([]);
    const state = await (await h.app.fetch(new Request('http://burrow.local/api/m/calendar/wall', { headers: { cookie: h.cookie('Alex') } }))).json() as { writer: { state: string; reason: string } };
    expect(state.writer).toMatchObject({ state: 'refused', reason: expect.stringContaining('view only') });
  });

  test('the parents\' switch still decides', async () => {
    const h = appleHouse({ allow: false });
    await h.sync();
    expect((await h.add(picnic(), { session: h.pin('Nora') })).status).toBe(409);
    expect(h.apple.writes()).toEqual([]);
  });
});

describe('where the password may go', () => {
  const config: AppleConfig = { appleId: 'a@example.test', password: APPLE_PASSWORD, calendar: 'x', server: 'https://caldav.icloud.com' };
  test('iCloud\'s own hosts over HTTPS, and nowhere else', () => {
    expect(trustedUrl(config, 'https://p42-caldav.icloud.com:443/1/')).toBe(true);
    for (const url of ['http://caldav.icloud.com/', 'https://icloud.com.example.test/', 'https://evilicloud.com/', 'https://p42-caldav.icloud.com:8443/', 'https://u:p@caldav.icloud.com/', 'nonsense']) {
      expect(trustedUrl(config, url)).toBe(false);
    }
    const other = { ...config, server: 'https://dav.example.test' };
    expect(trustedUrl(other, 'https://dav.example.test/x')).toBe(true);
    expect(trustedUrl(other, 'https://p42-caldav.icloud.com/')).toBe(false);
  });

  test('a redirect or a calendar home elsewhere is refused before anything is sent there', async () => {
    const h = appleHouse();
    h.apple.answer = () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.test/' } });
    await expect(appleCalendars(appleConfig()!)).rejects.toThrow(/does not trust/);
    expect(h.apple.calls.map(({ url }) => new URL(url).host)).toEqual(['caldav.icloud.com']);
  });

  test('only caldav.ts holds the transport, only write/apple.ts asks it to write, and only writer.ts and the tool use that', () => {
    const dir = join(ROOT, 'server', 'modules', 'calendar');
    const files = [...new Bun.Glob('**/*.ts').scanSync({ cwd: dir })].map((path) => ({ path, body: readFileSync(join(dir, path), 'utf8') }));
    const naming = (pattern: RegExp) => files.filter(({ body }) => pattern.test(body)).map(({ path }) => path).sort();
    expect(naming(/icloud\.com/)).toEqual(['apple/caldav.ts', 'apple/config.ts']);
    expect(naming(/globalThis\.fetch/)).toEqual(['apple/caldav.ts', 'google.ts']);
    expect(naming(/sendApple\(config, '(PUT|DELETE)'/)).toEqual(['write/apple.ts']);
    expect(naming(/\bsendApple\b/)).toEqual(['apple/caldav.ts', 'write/apple.ts']);
    expect(naming(/from '\.\/apple\.ts'/)).toEqual(['write/writer.ts']);
  });
});

describe('the setup tool', () => {
  test('takes an app-specific password and never a normal one', () => {
    expect(appPassword(' ABCD-efgh ijkl-mnop ')).toBe('abcd-efgh-ijkl-mnop');
    for (const typed of ['', 'Hunter2!', 'abcd-efgh-ijkl', 'abcd-efgh-ijkl-mn0p']) expect(appPassword(typed)).toBeNull();
  });

  test('keeps every other line of .env, replaces its own, and saves for this user alone', () => {
    expect(mergeEnv('# mine\nA=1\nB=2\nB=3\n', { B: '9', C: '4' })).toBe('# mine\nA=1\nB=9\nC=4\n');
    const dir = mkdtempSync(join(tmpdir(), 'burrow-apple-env-'));
    try {
      const path = join(dir, '.env');
      writeFileSync(path, 'A=1\n', { mode: 0o644 });
      saveEnv(path, { B: '2' });
      expect(readFileSync(path, 'utf8')).toBe('A=1\nB=2\n');
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('its check adds one event and takes it away again', async () => {
    const h = appleHouse();
    expect(await tryWriting(appleConfig()!)).toBeNull();
    expect(h.apple.writes().map(({ method }) => method)).toEqual(['PUT', 'DELETE']);
    expect(h.apple.files.size).toBe(0);
  });
});

test('a new event reads back as it was asked, whatever its title holds', async () => {
  const h = appleHouse();
  const title = 'Tea, cake; "more" \\ 🎂 '.repeat(4).trim();
  const day = dayAhead();
  h.apple.put('t.ics', newWallIcs('t', { summary: title, start: { dateTime: `${day}T23:00:00`, timeZone: 'America/Chicago' }, end: { dateTime: `${day}T23:30:00`, timeZone: 'America/Chicago' } }));
  const [event] = await listAppleEvents(appleConfig()!, syncWindow(Date.now()));
  expect(event!.summary).toBe(title);
});
