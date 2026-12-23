/**
 * A fake Google and a house for the wall's calendar writes (run ISA
 * wall-kit F7). Nothing here reaches the network: every
 * request goes through `setCalendarFetch` to a recorder, and `globalThis.fetch`
 * is replaced by a stub that throws, so a transport that bypassed the
 * calendar's one fetch would fail the test that used it. Titles are made up.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../server/app.ts';
import { COOKIE } from '../../server/auth.ts';
import { rid, sha256 } from '../../server/lib/ids.ts';
import { seedFeeds } from '../../server/modules/calendar/feeds.ts';
import { instantOf } from '../../server/modules/calendar/time.ts';
import { resetCalendarFetch, setCalendarFetch, TOKEN_URL } from '../../server/modules/calendar/google.ts';
import { setSettleDelays } from '../../server/modules/calendar/write/settle.ts';
import { resetWallWriter, WALL_SCOPE } from '../../server/modules/calendar/write/writer.ts';
import { seedUsers, userId } from '../../server/seed.ts';

export const FAMILY_ID = 'family-cal@group.calendar.google.com';
export const WALL_ACCOUNT = 'wall@example.test';
export const WORK_ACCOUNT = 'dad-work@example.test';
export const EVENTS = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(FAMILY_ID)}/events`;
export const PROOF = `${EVENTS}?maxResults=1&fields=accessRole`;
export const WALL_IP = '192.0.2.42';
export const STUDIO_IP = '198.51.100.50';

const ENV = [
  'BURROW_CAL_CLIENT_ID', 'BURROW_CAL_CLIENT_SECRET', 'BURROW_CAL_FAMILY_CLIENT_ID', 'BURROW_CAL_FAMILY_CLIENT_SECRET',
  'BURROW_CAL_WORK_CLIENT_ID', 'BURROW_CAL_WORK_CLIENT_SECRET', 'BURROW_CAL_WALL_CLIENT_ID', 'BURROW_CAL_WALL_CLIENT_SECRET',
  'BURROW_CAL_FAMILY_REFRESH_TOKEN', 'BURROW_CAL_FAMILY_CALENDAR_ID', 'BURROW_CAL_WORK_REFRESH_TOKEN', 'BURROW_CAL_WORK_CALENDAR_ID',
  'BURROW_CAL_WORK_PERSON', 'BURROW_CAL_WORK_LABEL', 'BURROW_CAL_WALL_REFRESH_TOKEN', 'BURROW_CAL_WALL_ACCOUNT', 'BURROW_WALL_NETS',
  'BURROW_CAL_APPLE_ID', 'BURROW_CAL_APPLE_PASSWORD', 'BURROW_CAL_APPLE_CALENDAR', 'BURROW_CAL_APPLE_SERVER',
] as const;

export type Call = { method: string; url: string; auth: string | null; bodyKeys: string[] };
export type Stored = Record<string, unknown> & { id: string };

/**
 * The fake Google. `answer` may replace any reply (return undefined to let the
 * default answer); `throws` makes a request look lost.
 */
export class FakeGoogle {
  calls: Call[] = [];
  events = new Map<string, Stored>();
  wallScope = WALL_SCOPE;
  role = 'writerWithoutPrivateAccess';
  /** 'lost' throws as a dropped network does; 'hang' never answers; 'stall' sends headers and a body that never ends. */
  answer: (call: Call, body: Record<string, unknown> | null) => Response | 'lost' | 'hang' | 'stall' | undefined = () => undefined;

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const raw = typeof init?.body === 'string' ? init.body : null;
    const body = raw === null ? null : url === TOKEN_URL ? Object.fromEntries(new URLSearchParams(raw)) : (JSON.parse(raw) as Record<string, unknown>);
    const headers = new Headers(init?.headers);
    const call = { method, url, auth: headers.get('authorization'), bodyKeys: body ? Object.keys(body).sort() : [] };
    this.calls.push(call);
    const custom = this.answer(call, body);
    if (custom === 'lost') throw new TypeError('the network went away');
    if (custom === 'hang') return new Promise<Response>(() => {});
    if (custom === 'stall') return new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'application/json' } });
    if (custom) return custom;
    if (url === TOKEN_URL) {
      const refresh = String(body?.refresh_token);
      const scope = refresh.startsWith('wall') ? this.wallScope : 'https://www.googleapis.com/auth/calendar.readonly';
      return Response.json({ access_token: `at:${refresh}`, scope, expires_in: 3599 });
    }
    if (url === PROOF) return Response.json({ accessRole: this.role });
    if (url.endsWith('/calendars/primary')) return Response.json({ id: call.auth?.includes('work') ? WORK_ACCOUNT : 'family@example.test' });
    if (method === 'POST' && url === EVENTS) {
      const stored: Stored = { ...this.zone(body as Stored), status: 'confirmed', etag: '"1"', updated: new Date().toISOString(), creator: { email: WALL_ACCOUNT } };
      this.events.set(stored.id, stored);
      return Response.json(stored);
    }
    if (url.startsWith(`${EVENTS}?`)) {
      return Response.json({ items: [...this.events.values()].map((e) => this.seenBy(e, call.auth)) });
    }
    if (url.includes('/events/') && (method === 'PATCH' || method === 'DELETE')) {
      const id = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
      const event = this.events.get(id);
      if (!event) return Response.json({ error: { code: 404 } }, { status: 404 });
      if (headers.get('if-match') !== event.etag) return Response.json({ error: { code: 412 } }, { status: 412 });
      if (method === 'DELETE') {
        this.events.delete(id);
        return new Response(null, { status: 204 });
      }
      const next: Stored = { ...event, ...(body as Record<string, unknown>), etag: `"${Number(String(event.etag).replaceAll('"', '')) + 1}"`, updated: new Date().toISOString() };
      this.events.set(id, next);
      return Response.json(next);
    }
    if (url.includes('/events/')) {
      const id = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
      const event = this.events.get(id);
      return event ? Response.json(this.seenBy(event, call.auth)) : Response.json({ error: { code: 404 } }, { status: 404 });
    }
    if (url.includes('/events?')) return Response.json({ items: [] });
    return Response.json({ error: 'unexpected' }, { status: 400 });
  };

  /**
   * Real Google answers a timed event's `dateTime` as an instant with its
   * offset; by default this fake echoes the wall's local `dateTime` back, which
   * the test process reads in its own zone (UTC). With `zoned` on, it answers
   * as Google does, so a mirror row can be compared with what was asked.
   */
  zoned = false;
  zone(event: Stored): Stored {
    if (!this.zoned) return event;
    const at = (slot: unknown) => {
      const time = slot as { dateTime?: string; timeZone?: string } | undefined;
      if (!time?.dateTime || !time.timeZone) return slot;
      const [day, clock] = time.dateTime.split('T') as [string, string];
      return { ...time, dateTime: new Date(instantOf(day, clock, time.timeZone)).toISOString() };
    };
    return { ...event, start: at(event.start), end: at(event.end) };
  }

  /** `source` is shown only to the event's creator, the wall's key. */
  seenBy(event: Stored, auth: string | null): Stored {
    if (auth?.includes('at:wall')) return event;
    const { source: _source, ...rest } = event;
    return rest as Stored;
  }

  inserts(): Call[] {
    return this.calls.filter((c) => c.method === 'POST' && c.url === EVENTS);
  }
}

/** Wall key, family feed and fence, all set as on the server after Alex's hand steps. */
export function configureWall(): void {
  process.env.BURROW_CAL_CLIENT_ID = 'client-id';
  process.env.BURROW_CAL_CLIENT_SECRET = 'client-secret';
  process.env.BURROW_CAL_FAMILY_REFRESH_TOKEN = 'family-refresh';
  process.env.BURROW_CAL_FAMILY_CALENDAR_ID = FAMILY_ID;
  process.env.BURROW_CAL_WALL_REFRESH_TOKEN = 'wall-refresh';
  process.env.BURROW_CAL_WALL_ACCOUNT = WALL_ACCOUNT;
  process.env.BURROW_WALL_NETS = '192.0.2.0/24';
}

let realFetch: typeof fetch | null = null;
let dir: string | null = null;

export function wallHouse(opts: { connected?: boolean; allow?: boolean } = {}) {
  for (const name of ENV) delete process.env[name];
  process.env.BURROW_TZ = 'America/Chicago';
  resetWallWriter(200);
  setSettleDelays([]);
  realFetch ??= globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error('network reached outside the calendar\'s fetch');
  }) as unknown as typeof fetch;
  const google = new FakeGoogle();
  setCalendarFetch(google.fetch);
  dir ??= mkdtempSync(join(tmpdir(), 'burrow-wall-write-'));
  const app = createApp(join(dir, `${rid('wall')}.sqlite`));
  seedUsers(app.db);
  seedFeeds(app.db, Date.now());
  if (opts.connected !== false) {
    app.db.query("UPDATE calendar_feeds SET state = 'connected', last_synced_at = ? WHERE id = 'family'").run(new Date().toISOString());
  }
  if (opts.allow) app.db.query('UPDATE calendar_wall_setting SET allow_adds = 1').run();

  const pin = (name: string, parent = false) => {
    const token = crypto.randomUUID() + crypto.randomUUID();
    app.db.query('INSERT INTO tasks_wall_sessions (token_hash, user_id, by_person, parent, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(sha256(token), userId(name), userId(name), parent ? 1 : 0, Date.now() + 60_000);
    return token;
  };
  const cookie = (name: string) => {
    const raw = `${rid('wallsid')}${crypto.randomUUID().replaceAll('-', '')}`;
    app.db.query('INSERT INTO sessions (id, user_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)')
      .run(sha256(raw), userId(name), new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString(), 'wall-write-test');
    return `${COOKIE}=${raw}`;
  };
  const add = (body: Record<string, unknown>, opts2: { session?: string; ip?: string; headers?: Record<string, string> } = {}) =>
    app.fetch(new Request('http://burrow.local/api/panel/m/calendar/wall/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(opts2.session ? { 'x-burrow-wall-session': opts2.session } : {}), ...opts2.headers },
      body: JSON.stringify(body),
    }), opts2.ip ?? WALL_IP);
  /** Any calendar wall route: `/wall/events/<id>` for a change or a removal, `/wall/people` and `/wall/events` to read. */
  const wall = (method: string, path: string, opts2: { session?: string; ip?: string; body?: unknown } = {}) =>
    app.fetch(new Request(`http://burrow.local/api/panel/m/calendar${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(opts2.session ? { 'x-burrow-wall-session': opts2.session } : {}) },
      ...(opts2.body === undefined ? {} : { body: JSON.stringify(opts2.body) }),
    }), opts2.ip ?? WALL_IP);
  const audits = () => app.db.query<{ action: string; target: string | null; meta: string | null }, []>(
    "SELECT action, target, meta FROM audit_log WHERE action LIKE 'calendar.wall.%' ORDER BY id").all();
  return { app, google, pin, cookie, add, wall, audits };
}

export function cleanupWall(): void {
  resetCalendarFetch();
  resetWallWriter();
  setSettleDelays([15_000, 60_000]);
  if (realFetch) globalThis.fetch = realFetch;
  for (const name of ENV) delete process.env[name];
}

export function removeWallDir(): void {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
}

/** A day ahead in the family's own days, so a test never adds to a day gone by. */
export function dayAhead(days = 3): string {
  const d = new Date(Date.now() + days * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d);
}

export const keyOf = (n: number) => `sheet-key-${String(n).padStart(8, '0')}`;
export const picnic = (n = 1, extra: Record<string, unknown> = {}) =>
  ({ key: keyOf(n), title: 'Pancake picnic', day: dayAhead(), all_day: false, start: '09:00', end: '10:30', ...extra });
