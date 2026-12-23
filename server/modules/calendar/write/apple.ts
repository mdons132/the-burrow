/**
 * THE ONLY FILE THAT WRITES TO APPLE: the wall's add, change and removal.
 *
 * `writer.ts` calls these in place of its Google requests when the family feed
 * is Apple's, and each answers in the shape Google's API would, so the add,
 * change, remove and settle rules above are one set of rules and not two.
 *
 * What keeps a write to the wall's own events:
 *   - the destination is only ever `<the configured calendar>/<id>.ics`, and an
 *     id that is not the wall's shape is refused before any request;
 *   - an add is sent with `If-None-Match: *`, so it can never replace a file;
 *   - a change and a removal are sent with `If-Match` and the version the wall
 *     just read, so an edit made on a phone in between answers 412 and stands.
 */

import type { AppleConfig } from '../apple/config.ts';
import { AppleError, appleCalendar, forgetAppleCalendar, getAppleEvent, readWallFile, sendApple, wallHref } from '../apple/caldav.ts';
import { changedWallIcs, newWallIcs, wallEventFrom, type AppleEvent, type WallFields } from '../apple/ics.ts';
import { isWallId } from './ids.ts';
import type { Reply } from './writer.ts';

const ICS = { 'content-type': 'text/calendar; charset=utf-8' };

function wallOnly(id: unknown): string {
  if (!isWallId(id)) throw new AppleError('other', 'that request is outside what the wall may send');
  return id;
}

const answered = (status: number, event: AppleEvent | null = null): Reply => ({ status, body: event ? { ...event } : {} });
const good = (status: number) => status >= 200 && status < 300;

/** The event as the file just saved holds it. */
function savedReply(ics: string, id: string, etag: string | null): Reply {
  return answered(200, { ...wallEventFrom(ics, id, etag)!, updated: new Date().toISOString() });
}

/** The wall's access proof: the sign-in works, the calendar is there, and it can be written to. */
export async function proveApple(config: AppleConfig, budget: number): Promise<{ writable: boolean }> {
  return appleCalendar(config, { fresh: true, budget });
}

export async function insertApple(config: AppleConfig, body: Record<string, unknown>, budget: number, gate: () => void): Promise<Reply> {
  const id = wallOnly(body.id);
  const ics = newWallIcs(id, body as WallFields);
  const calendar = await appleCalendar(config, { budget });
  const reply = await sendApple(config, 'PUT', wallHref(calendar, id), { headers: { ...ICS, 'if-none-match': '*' }, body: ics, budget, gate });
  if (good(reply.status)) return savedReply(ics, id, reply.etag);
  // `If-None-Match: *` failing is Google's 409: the id is taken, perhaps by this very save.
  return answered(reply.status === 412 ? 409 : reply.status);
}

export async function patchApple(config: AppleConfig, id: string, body: Record<string, unknown>, etag: string, budget: number, gate: () => void): Promise<Reply> {
  wallOnly(id);
  const file = await readWallFile(config, id, budget);
  if (file.status !== 200) return answered(file.status);
  if (file.etag !== etag) return answered(412);
  const ics = changedWallIcs(file.ics, id, body as WallFields);
  if (!ics) return answered(412);
  const calendar = await appleCalendar(config, { budget });
  const reply = await sendApple(config, 'PUT', wallHref(calendar, id), { headers: { ...ICS, 'if-match': etag }, body: ics, budget, gate });
  return good(reply.status) ? savedReply(ics, id, reply.etag) : answered(reply.status);
}

export async function deleteApple(config: AppleConfig, id: string, etag: string, budget: number, gate: () => void): Promise<Reply> {
  wallOnly(id);
  const calendar = await appleCalendar(config, { budget });
  const reply = await sendApple(config, 'DELETE', wallHref(calendar, id), { headers: { 'if-match': etag }, budget, gate });
  // Already gone is what a removal wanted.
  return answered(reply.status === 404 ? 410 : reply.status);
}

export async function getApple(config: AppleConfig, id: string, budget: number): Promise<Reply> {
  const { status, event } = await getAppleEvent(config, wallOnly(id), budget);
  if (status === 401) forgetAppleCalendar(config);
  return answered(status, event);
}
