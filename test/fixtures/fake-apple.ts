/**
 * A stand-in for iCloud's calendar server, shaped the way iCloud answers: a
 * front door that hands out a numbered host, `DAV:` as the default namespace,
 * events inside CDATA, and ETags that must match. Nothing reaches the network.
 */

import type { AppleTransport } from '../../server/modules/calendar/apple/caldav.ts';

export const APPLE_ID = 'house@example.test';
export const APPLE_PASSWORD = 'abcd-efgh-ijkl-mnop';
export const SHARD = 'https://p42-caldav.icloud.com';
export const FAMILY_PATH = '/1234/calendars/family-uuid/';

export type AppleCall = { method: string; url: string; auth: string | null; ifMatch: string | null; ifNoneMatch: string | null; body: string };
type File = { ics: string; etag: string };
type Answer = Response | 'lost' | 'hang' | undefined;

export class FakeApple {
  calls: AppleCall[] = [];
  files = new Map<string, File>();
  password = APPLE_PASSWORD;
  /** What the family calendar lets this account do. */
  privileges = ['read', 'write'];
  /** Answer a calendar query with names alone, so each file must be asked for. */
  namesOnly = false;
  /** Replace any answer; undefined lets the default stand. */
  answer: (call: AppleCall) => Answer = () => undefined;
  private version = 0;

  put(name: string, ics: string): void {
    this.version += 1;
    this.files.set(`${FAMILY_PATH}${name}`, { ics, etag: `"v${this.version}"` });
  }

  file(id: string): File | undefined {
    return this.files.get(`${FAMILY_PATH}${id}.ics`);
  }

  writes(): AppleCall[] {
    return this.calls.filter(({ method }) => method === 'PUT' || method === 'DELETE');
  }

  transport: AppleTransport = async (url, init) => {
    const headers = new Headers(init.headers);
    const call: AppleCall = {
      method: init.method ?? 'GET', url, auth: headers.get('authorization'),
      ifMatch: headers.get('if-match'), ifNoneMatch: headers.get('if-none-match'), body: String(init.body ?? ''),
    };
    this.calls.push(call);
    const custom = this.answer(call);
    if (custom === 'lost') throw new TypeError('the network went away');
    if (custom === 'hang') return new Promise<Response>(() => {});
    if (custom) return custom;
    if (call.auth !== `Basic ${btoa(`${APPLE_ID}:${this.password}`)}`) return new Response('', { status: 401 });

    const { origin, pathname } = new URL(url);
    if (call.method === 'PROPFIND') {
      if (origin === 'https://caldav.icloud.com' && pathname === '/') {
        return many(item('/', '<current-user-principal><href>/1234/principal/</href></current-user-principal>'));
      }
      if (pathname === '/1234/principal/') {
        return many(item(pathname, `<calendar-home-set xmlns="urn:ietf:params:xml:ns:caldav"><href xmlns="DAV:">${SHARD}:443/1234/calendars/</href></calendar-home-set>`));
      }
      if (origin === SHARD && pathname === '/1234/calendars/') {
        const calendar = (path: string, name: string, kind: string, privileges: string[]) => item(path, `
          <displayname>${name}</displayname>
          <resourcetype><collection/><calendar xmlns="urn:ietf:params:xml:ns:caldav"/></resourcetype>
          <supported-calendar-component-set xmlns="urn:ietf:params:xml:ns:caldav"><comp name="${kind}"/></supported-calendar-component-set>
          <current-user-privilege-set>${privileges.map((p) => `<privilege><${p}/></privilege>`).join('')}</current-user-privilege-set>`);
        return many(
          item('/1234/calendars/', '<resourcetype><collection/></resourcetype>'),
          calendar(FAMILY_PATH, 'Family &amp; Friends', 'VEVENT', this.privileges),
          calendar('/1234/calendars/holidays/', 'Holidays', 'VEVENT', ['read']),
          calendar('/1234/calendars/tasks/', 'Reminders', 'VTODO', ['read', 'write']),
        );
      }
    }
    if (origin !== SHARD) return new Response('', { status: 404 });
    if (call.method === 'REPORT' && pathname === FAMILY_PATH) {
      const asked = [...call.body.matchAll(/<d:href>([^<]+)<\/d:href>/g)].map(([, href]) => href!);
      const bare = this.namesOnly && call.body.includes('calendar-query');
      return many(...[...this.files]
        .filter(([href]) => asked.length === 0 || asked.includes(href))
        .map(([href, { ics, etag }]) => item(href, `<getetag>${etag}</getetag>${bare ? '' : `<calendar-data xmlns="urn:ietf:params:xml:ns:caldav"><![CDATA[${ics}]]></calendar-data>`}`)));
    }
    const held = this.files.get(pathname);
    if (call.method === 'GET') return held ? new Response(held.ics, { headers: { etag: held.etag } }) : new Response('', { status: 404 });
    if (call.method === 'PUT') {
      if (call.ifNoneMatch === '*' && held) return new Response('', { status: 412 });
      if (call.ifMatch && call.ifMatch !== held?.etag) return new Response('', { status: 412 });
      this.put(pathname.slice(FAMILY_PATH.length), call.body);
      // iCloud need not name the new version, so this one never does.
      return new Response(null, { status: held ? 204 : 201 });
    }
    if (call.method === 'DELETE') {
      if (!held) return new Response('', { status: 404 });
      if (call.ifMatch !== held.etag) return new Response('', { status: 412 });
      this.files.delete(pathname);
      return new Response(null, { status: 204 });
    }
    return new Response('', { status: 400 });
  };
}

const item = (href: string, props: string) =>
  `<response><href>${href}</href><propstat><prop>${props}</prop><status>HTTP/1.1 200 OK</status></propstat><propstat><prop><nothing/></prop><status>HTTP/1.1 404 Not Found</status></propstat></response>`;
const many = (...items: string[]) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?><multistatus xmlns="DAV:">${items.join('')}</multistatus>`, { status: 207 });

export const ics = (...events: string[][]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Apple Inc.//iPhone OS 26//EN',
    ...events.flatMap((lines) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT']), 'END:VCALENDAR', ''].join('\r\n');


export function configureApple(): void {
  process.env.BURROW_CAL_APPLE_ID = APPLE_ID;
  process.env.BURROW_CAL_APPLE_PASSWORD = APPLE_PASSWORD;
  process.env.BURROW_CAL_APPLE_CALENDAR = 'family & friends';
  process.env.BURROW_WALL_NETS = '192.0.2.0/24';
}
