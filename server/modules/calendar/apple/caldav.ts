/**
 * THE ONLY FILE IN THIS MODULE THAT TALKS TO APPLE.
 *
 * Reading is here whole: find the account's calendars, list one calendar's
 * window, get one event. Writing is not: `sendApple` can carry a PUT or a
 * DELETE, and `write/apple.ts` is the only file that asks it to
 * (`test/calendar-apple.test.ts` checks both against the real files).
 *
 * The password goes out only over HTTPS, and only to the server the settings
 * name or, for iCloud, to another `*.icloud.com` host: iCloud answers with the
 * numbered host an account really lives on (`p67-caldav.icloud.com`), so each
 * address the server hands back is checked before anything is sent to it.
 */

import { XMLParser } from 'fast-xml-parser';
import { sha256 } from '../../../lib/ids.ts';
import { GoogleError, REQUEST_TIMEOUT_MS, type GoogleFailureKind } from '../google.ts';
import type { AppleConfig } from './config.ts';
import { instancesOf, wallEventFrom, type AppleEvent, type InstantWindow } from './ics.ts';

/** Same three flavours as Google's failures, so the sync loop treats both alike. */
export class AppleError extends GoogleError {
  constructor(kind: GoogleFailureKind, message: string, status?: number) {
    super(kind, message, status);
    this.name = 'AppleError';
  }
}

export type AppleTransport = (url: string, init: RequestInit) => Promise<Response>;
const realTransport: AppleTransport = globalThis.fetch.bind(globalThis);
let transport: AppleTransport = realTransport;

/** Tests hand in a stand-in server here; nothing in the suite reaches the network. */
export function setAppleTransport(next: AppleTransport): void {
  transport = next;
  found.clear();
}

export function resetAppleTransport(): void {
  transport = realTransport;
  found.clear();
}

export type AppleReply = { status: number; url: string; etag: string | null; text: string };
type ReadVerb = 'PROPFIND' | 'REPORT' | 'GET';
type Verb = ReadVerb | 'PUT' | 'DELETE';
const MAX_HOPS = 4;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const ICLOUD = '.icloud.com';

/** Whether the password may be sent to this address. */
export function trustedUrl(config: AppleConfig, url: string): boolean {
  try {
    const to = new URL(url);
    const home = new URL(config.server);
    if (to.username || to.password) return false;
    if (to.protocol !== 'https:' && !(to.protocol === 'http:' && LOOPBACK.has(to.hostname))) return false;
    if (to.host === home.host && to.protocol === home.protocol) return true;
    return to.protocol === 'https:' && to.port === '' && home.hostname.endsWith(ICLOUD) && to.hostname.endsWith(ICLOUD);
  } catch {
    return false;
  }
}

/**
 * One request, headers and body inside one time budget. No answer, or
 * an unfollowable redirect, is an `AppleError`; every HTTP status is an answer.
 * `gate` runs with nothing awaited between it and the request.
 */
export async function sendApple(
  config: AppleConfig,
  verb: Verb,
  target: string,
  init: { headers?: Record<string, string>; body?: string; budget?: number; gate?: () => void } = {},
): Promise<AppleReply> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new AppleError('retry', 'Apple did not answer in time'));
      controller.abort();
    }, init.budget ?? REQUEST_TIMEOUT_MS);
  });
  const headers = {
    // Compression can change an ETag on the way, and the ETag is what guards an edit.
    'accept-encoding': 'identity',
    ...init.headers,
    authorization: `Basic ${Buffer.from(`${config.appleId}:${config.password}`, 'utf8').toString('base64')}`,
  };
  let url = target;
  try {
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      if (!trustedUrl(config, url)) throw new AppleError('other', 'Apple pointed at an address the calendar does not trust');
      init.gate?.();
      const response = await Promise.race([
        transport(url, { method: verb, headers, body: init.body, redirect: 'manual', signal: controller.signal }),
        deadline,
      ]);
      const next = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && next) {
        url = new URL(next, url).href;
        continue;
      }
      const text = await Promise.race([response.text(), deadline]);
      return { status: response.status, url, etag: response.headers.get('etag'), text };
    }
    throw new AppleError('other', 'Apple kept redirecting');
  } catch (error) {
    // The gate's own refusal, and errors named here, pass as they are.
    if (error instanceof Error && !(error instanceof TypeError) && error.name !== 'AbortError' && !('code' in error)) throw error;
    throw new AppleError('retry', 'could not reach Apple');
  } finally {
    clearTimeout(timer);
  }
}

/** Why an answer that is not a success failed, in the sync loop's flavours. */
export function appleFailure(status: number): AppleError {
  if (status === 401) {
    return new AppleError('auth', 'Apple refused the Apple Account address or the app-specific password; make a new one at account.apple.com and run tools/calendar-apple.ts', 401);
  }
  if (status === 404 || status === 410) return new AppleError('auth', 'that Apple calendar is no longer there; run tools/calendar-apple.ts to choose one', status);
  if (status === 403 || status === 429 || status >= 500) return new AppleError('retry', `Apple is busy (${status})`, status);
  return new AppleError('other', `Apple answered ${status}`, status);
}

// ---------------------------------------------------------------------------
// WebDAV's XML
// ---------------------------------------------------------------------------

type Node = Record<string, unknown>;
const TEXT = '#text';
const CDATA = '#cdata';

/** Entities are decoded by `textOf`, so CDATA (where iCloud puts events) is never decoded twice. */
const xml = new XMLParser({
  removeNSPrefix: true, ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, trimValues: false,
  processEntities: false, textNodeName: TEXT, cdataPropName: CDATA,
});

const list = (value: unknown): unknown[] => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);
const node = (value: unknown): Node => {
  const first = list(value)[0];
  return first && typeof first === 'object' ? (first as Node) : {};
};
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (raw: string) => raw.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (all, hex?: string, dec?: string, name?: string) => {
  if (name) return NAMED[name.toLowerCase()]!;
  const code = hex ? Number.parseInt(hex, 16) : Number(dec);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
});

function textOf(value: unknown): string {
  return list(value).map((item) => {
    if (typeof item === 'string') return decode(item);
    if (!item || typeof item !== 'object') return '';
    const { [TEXT]: plain, [CDATA]: cdata } = item as Node;
    const raw = list(cdata).map(String).join('');
    return raw !== '' ? raw : list(plain).map((part) => decode(String(part))).join('');
  }).join('');
}

type DavItem = { href: string; status: number; props: Node };

const statusIn = (value: unknown) => Number(/\s(\d{3})(\s|$)/.exec(textOf(value))?.[1] ?? 200);

function multistatus(reply: AppleReply): DavItem[] {
  let root: Node;
  try {
    root = node((xml.parse(reply.text) as Node).multistatus);
  } catch {
    throw new AppleError('retry', 'Apple sent an answer that could not be read');
  }
  return list(root.response).map((raw) => {
    const item = node(raw);
    const good = list(item.propstat).map(node).filter((part) => statusIn(part.status) === 200);
    return {
      href: textOf(item.href).trim(),
      status: item.status === undefined ? 200 : statusIn(item.status),
      props: Object.assign({}, ...good.map((part) => node(part.prop))) as Node,
    };
  });
}

const DAV = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"';
const XML_HEADERS = { 'content-type': 'application/xml; charset=utf-8' };

async function dav(config: AppleConfig, verb: 'PROPFIND' | 'REPORT', url: string, depth: '0' | '1', body: string, budget?: number): Promise<{ url: string; items: DavItem[] }> {
  const reply = await sendApple(config, verb, url, { headers: { ...XML_HEADERS, depth }, body: `<?xml version="1.0" encoding="utf-8"?>${body}`, budget });
  if (reply.status !== 207) throw appleFailure(reply.status);
  return { url: reply.url, items: multistatus(reply) };
}

// ---------------------------------------------------------------------------
// Finding the calendar
// ---------------------------------------------------------------------------

export type AppleCalendar = { name: string; url: string; path: string; writable: boolean };

const WRITE_PRIVILEGES = ['all', 'write', 'write-content', 'bind'];

/** Every calendar of events on the account: principal, then its home, then what is in it. */
export async function appleCalendars(config: AppleConfig, budget?: number): Promise<AppleCalendar[]> {
  const top = await dav(config, 'PROPFIND', `${config.server.replace(/\/+$/, '')}/`, '0',
    `<d:propfind ${DAV}><d:prop><d:current-user-principal/></d:prop></d:propfind>`, budget);
  const principal = top.items.map(({ props }) => textOf(node(props['current-user-principal']).href).trim()).find(Boolean);
  if (!principal) throw appleFailure(401);

  const who = await dav(config, 'PROPFIND', new URL(principal, top.url).href, '0',
    `<d:propfind ${DAV}><d:prop><c:calendar-home-set/></d:prop></d:propfind>`, budget);
  const home = who.items.map(({ props }) => textOf(node(props['calendar-home-set']).href).trim()).find(Boolean);
  if (!home) throw new AppleError('other', 'this Apple Account has no calendars; turn on Calendar in iCloud settings');

  const all = await dav(config, 'PROPFIND', new URL(home, who.url).href, '1',
    `<d:propfind ${DAV}><d:prop><d:displayname/><d:resourcetype/><c:supported-calendar-component-set/><d:current-user-privilege-set/></d:prop></d:propfind>`, budget);
  return all.items.flatMap(({ href, props }) => {
    if (!('calendar' in node(props.resourcetype))) return [];
    const kinds = supportedKinds(props['supported-calendar-component-set']);
    if (kinds.length > 0 && !kinds.includes('VEVENT')) return [];
    const url = new URL(href, all.url);
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    const held = list(node(props['current-user-privilege-set']).privilege).flatMap((p) => Object.keys(node(p)));
    return [{
      name: textOf(props.displayname).trim() || '(no name)',
      url: url.href,
      path: url.pathname,
      // A server that does not say is given the benefit of the doubt: the first save finds out.
      writable: held.length === 0 || held.some((p) => WRITE_PRIVILEGES.includes(p)),
    }];
  });
}

function supportedKinds(value: unknown): string[] {
  return list(node(value).comp).flatMap((comp) => {
    const name = node(comp)['@_name'];
    return typeof name === 'string' ? [name.toUpperCase()] : [];
  });
}

/** The found calendar, kept for an hour so a sync is one request rather than four. */
const found = new Map<string, { calendar: AppleCalendar; until: number }>();
const FOUND_MS = 60 * 60 * 1000;
const keyFor = (config: AppleConfig) => sha256([config.server, config.appleId, config.password, config.calendar].join('\n'));

export function forgetAppleCalendar(config: AppleConfig): void {
  found.delete(keyFor(config));
}

/** The one calendar the settings name, by its path or by its name. */
export async function appleCalendar(config: AppleConfig, opts: { fresh?: boolean; budget?: number } = {}): Promise<AppleCalendar> {
  const key = keyFor(config);
  const held = found.get(key);
  if (!opts.fresh && held && held.until > Date.now()) return held.calendar;
  const all = await appleCalendars(config, opts.budget);
  const wanted = config.calendar;
  const matches = wanted.startsWith('/')
    ? all.filter(({ path }) => path.replace(/\/+$/, '') === wanted.replace(/\/+$/, ''))
    : all.filter(({ name }) => name.toLowerCase() === wanted.toLowerCase());
  if (matches.length !== 1) {
    throw new AppleError('auth', matches.length === 0
      ? 'BURROW_CAL_APPLE_CALENDAR names no calendar on this Apple Account; run tools/calendar-apple.ts to choose one'
      : 'BURROW_CAL_APPLE_CALENDAR names more than one calendar; run tools/calendar-apple.ts to choose one');
  }
  found.set(key, { calendar: matches[0]!, until: Date.now() + FOUND_MS });
  return matches[0]!;
}

// ---------------------------------------------------------------------------
// Reading events
// ---------------------------------------------------------------------------

const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, '');
const escapeXml = (raw: string) => raw.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const DAY_MS = 86_400_000;
const MULTIGET = 50;

const DATA = '<d:prop><d:getetag/><c:calendar-data/></d:prop>';

/**
 * Every instance in the window, shaped as Google's list is. The server is asked
 * for a day more on each side, because it judges an all-day event by a clock of
 * its own; `instancesOf` then keeps exactly the family's days.
 *
 * `updated` is the moment of this read, not the file's own LAST-MODIFIED: that
 * stamp comes from whichever phone made the edit, and a phone whose clock runs
 * slow must not lose to the wall's older copy.
 */
export async function listAppleEvents(config: AppleConfig, window: InstantWindow): Promise<AppleEvent[]> {
  const calendar = await appleCalendar(config);
  const readAt = new Date().toISOString();
  const start = stamp(Date.parse(window.timeMin) - DAY_MS);
  const end = stamp(Date.parse(window.timeMax) + DAY_MS);
  let answer: Awaited<ReturnType<typeof dav>>;
  try {
    answer = await dav(config, 'REPORT', calendar.url, '1',
      `<c:calendar-query ${DAV}>${DATA}<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${start}" end="${end}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`);
  } catch (error) {
    if (error instanceof AppleError && error.kind === 'auth') forgetAppleCalendar(config);
    throw error;
  }

  const items = answer.items.filter(({ status }) => status === 200);
  const bodies = items.map(({ props }) => textOf(props['calendar-data'])).filter((ics) => ics.trim() !== '');
  // A server may answer the query with names alone; those are then asked for by name.
  const bare = items.filter(({ href, props }) => href.endsWith('.ics') && textOf(props['calendar-data']).trim() === '').map(({ href }) => href);
  for (let i = 0; i < bare.length; i += MULTIGET) {
    const hrefs = bare.slice(i, i + MULTIGET).map((href) => `<d:href>${escapeXml(href)}</d:href>`).join('');
    const more = await dav(config, 'REPORT', calendar.url, '1', `<c:calendar-multiget ${DAV}>${DATA}${hrefs}</c:calendar-multiget>`);
    bodies.push(...more.items.map(({ props }) => textOf(props['calendar-data'])).filter((ics) => ics.trim() !== ''));
  }

  let unreadable = 0;
  const events = bodies.flatMap((ics) => {
    try {
      return instancesOf(ics, window);
    } catch {
      unreadable += 1;
      return [];
    }
  });
  if (unreadable > 0) console.warn(`The Calendar · apple: ${unreadable} unreadable event${unreadable === 1 ? '' : 's'} skipped`);
  return events.map((event) => ({ ...event, updated: readAt }));
}

/** Where a wall event lives: its own id is its file name. */
export const wallHref = (calendar: AppleCalendar, id: string) => `${calendar.url}${encodeURIComponent(id)}.ics`;

/** One wall event's file and version, as the server holds it. */
export async function readWallFile(config: AppleConfig, id: string, budget?: number): Promise<{ status: number; ics: string; etag: string | null }> {
  const calendar = await appleCalendar(config, { budget });
  const reply = await sendApple(config, 'GET', wallHref(calendar, id), { headers: { accept: 'text/calendar' }, budget });
  let etag = reply.etag;
  if (reply.status === 200 && !etag) {
    const asked = await dav(config, 'PROPFIND', reply.url, '0', `<d:propfind ${DAV}><d:prop><d:getetag/></d:prop></d:propfind>`, budget);
    etag = textOf(asked.items[0]?.props.getetag).trim() || null;
  }
  return { status: reply.status, ics: reply.status === 200 ? reply.text : '', etag };
}

/** One wall event by id, as Google's `events.get` answers. */
export async function getAppleEvent(config: AppleConfig, id: string, budget?: number): Promise<{ status: number; event: AppleEvent | null }> {
  const { status, ics, etag } = await readWallFile(config, id, budget);
  if (status !== 200) return { status, event: null };
  try {
    const event = wallEventFrom(ics, id, etag);
    return event ? { status, event: { ...event, updated: new Date().toISOString() } } : { status: 502, event: null };
  } catch {
    return { status: 502, event: null };
  }
}
