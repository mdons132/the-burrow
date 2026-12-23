/**
 * THE ONLY FILE THAT WRITES TO GOOGLE (F7,
 * ISC-66, ISC-67, ISC-143).
 *
 * The wall writes through a third key, on a wall-only Google account shared on
 * the family calendar, and through nothing else. The family and work keys stay
 * exactly `calendar.readonly` (`google.ts`, unchanged). Three things are held
 * in code here:
 *
 *   1. one private `send`, the only call to `googleFetch()`, computes the
 *      allowed requests fresh from the configuration before every fetch and
 *      refuses anything else: the token POST, the access proof, an insert into
 *      the family calendar, and a get, a patch or a delete (H2, each patch and
 *      delete with `If-Match`) of one id of the wall's shape there;
 *   2. the family destination is refused before any request when it is unset,
 *      the alias `primary`, the wall account's own calendar, or the work
 *      calendar (compared without case against the id the work sync resolved);
 *   3. the grant is checked on every refresh: exactly `calendar.events`, then
 *      the account's role on the family calendar must be one that can write and
 *      cannot manage sharing (2026-11-22: shared "as a writer").
 *
 * The access token lives in memory only, keyed by the credential, and is never
 * persisted or logged.
 *
 * When the family feed is Apple's (`apple/config.ts`), the same exported calls
 * go to `write/apple.ts` instead and nothing here speaks to Google. The states,
 * refusals and lost answers are the same ones, so no caller knows the difference.
 */

import type { DB } from '../../../db.ts';
import { sha256 } from '../../../lib/ids.ts';
import { resolvedWorkId, wallConfig } from '../feeds.ts';
import { appleChosen, appleConfig, missingAppleSettings, type AppleConfig } from '../apple/config.ts';
import { AppleError } from '../apple/caldav.ts';
import { CALENDAR_API, TOKEN_URL, WRITE_SCOPES, googleFetch } from '../google.ts';
import { deleteApple, getApple, insertApple, patchApple, proveApple } from './apple.ts';
import { isWallId, wallSourceUrl } from './ids.ts';

/** The one permission the wall's key may hold: "View and edit events on all your calendars". */
export const WALL_SCOPE = WRITE_SCOPES[1]!;
/** Roles that can write and cannot manage sharing (Google's ACL page). `owner` is refused. */
export const WALL_ROLES: readonly string[] = ['writerWithoutPrivateAccess', 'writer'];
export const WRITER_TIMEOUT_MS = 6_000;
let timeoutMs = WRITER_TIMEOUT_MS;

export type WriterState = 'not_set_up' | 'unchecked' | 'ready' | 'refused' | 'busy';
export type WriterStatus = { state: WriterState; reason: string | null; role: string | null };

/** A definite no before any events request was sent: nothing can have landed. */
export class WallRefusal extends Error {
  constructor(
    readonly state: 'not_set_up' | 'refused' | 'busy',
    message: string,
    /** A refusal of the destination is worked out afresh each time and never remembered. */
    readonly live = false,
  ) {
    super(message);
    this.name = 'WallRefusal';
  }
}

/** A request whose answer never came back: it may still have landed. */
export class LostAnswer extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LostAnswer';
  }
}

export type Reply = { status: number; body: Record<string, unknown> };

/** Exactly `{calendar.events}`: an allowlist, compared as whole tokens. */
export function assertWallScope(scope: unknown): string {
  if (typeof scope !== 'string' || scope.trim() === '') {
    throw new WallRefusal('refused', "Google did not say what the wall's key may do, so it is not used");
  }
  const granted = [...new Set(scope.split(/\s+/).filter(Boolean))];
  if (granted.length !== 1 || granted[0] !== WALL_SCOPE) {
    throw new WallRefusal('refused', `the wall's key must hold exactly ${WALL_SCOPE}; it holds ${granted.join(' ')}`);
  }
  return scope;
}

type Destination = { events: string; proof: string };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Where the wall may write, or why it may not; worked out fresh from the configuration. */
export function wallDestination(db: DB): Destination {
  const config = wallConfig();
  if (!config.refreshToken) throw new WallRefusal('not_set_up', "the wall's Google account is not set up", true);
  if (!config.client) {
    throw new WallRefusal('refused', 'the wall has no OAuth client: set BURROW_CAL_WALL_CLIENT_ID and BURROW_CAL_WALL_CLIENT_SECRET, or the family or shared pair', true);
  }
  const family = config.familyCalendarId;
  if (!family) throw new WallRefusal('refused', 'BURROW_CAL_FAMILY_CALENDAR_ID is not set', true);
  if (same(family, 'primary')) throw new WallRefusal('refused', 'the family calendar must be named by its id, never "primary"', true);
  if (config.account && same(family, config.account)) {
    throw new WallRefusal('refused', "the family calendar id names the wall account's own calendar", true);
  }
  const work = resolvedWorkId(db);
  if (work.unresolved) throw new WallRefusal('refused', 'cannot yet tell the work calendar apart; wait for its first sync', true);
  if (work.id && same(family, work.id)) throw new WallRefusal('refused', 'the family calendar id names the work calendar', true);
  const events = `${CALENDAR_API}/calendars/${encodeURIComponent(family)}/events`;
  return { events, proof: `${events}?maxResults=1&fields=accessRole` };
}

/** The Apple settings, whole; null when the family feed is Google's. Half-set settings are a refusal in words. */
function appleOrNull(): AppleConfig | null {
  if (!appleChosen()) return null;
  const apple = appleConfig();
  if (!apple) throw new WallRefusal('not_set_up', `Apple Calendar still needs ${missingAppleSettings().join(' and ')}`, true);
  return apple;
}

/** Refuse unless there is somewhere the wall may write, whichever service holds the family calendar. */
function assertDestination(db: DB): void {
  if (!appleOrNull()) wallDestination(db);
}

/** An Apple call with its failures in the writer's own two kinds: a definite no, or an answer that never came. */
async function viaApple<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof AppleError)) throw error;
    if (error.kind === 'retry') throw new LostAnswer(error.message);
    throw new WallRefusal('refused', error.message);
  }
}

/** Apple's access proof: signed in, the calendar found, and its owner lets this account write to it. */
async function refreshApple(config: AppleConfig, h: Held): Promise<string> {
  h.token = null;
  try {
    const { writable } = await viaApple(proveApple(config, timeoutMs));
    if (!writable) throw new WallRefusal('refused', 'that Apple calendar is view only for this Apple Account; choose another, or ask its owner to allow editing');
    h.token = 'apple';
    h.expiresAt = Date.now() + 60 * 60 * 1000;
    h.status = { state: 'ready', reason: null, role: 'writer' };
    return h.token;
  } catch (error) {
    const refusal = error instanceof LostAnswer ? new WallRefusal('busy', 'Apple did not answer; try again in a minute') : error;
    if (refusal instanceof WallRefusal && held === h) h.status = { state: refusal.state, reason: refusal.message, role: null };
    throw refusal;
  }
}

function allowed(dest: Destination, method: string, url: string): boolean {
  if (method === 'POST') return url === TOKEN_URL || url === dest.events;
  if (method === 'GET' && url === dest.proof) return true;
  // One event of the wall's own shape: read, changed (H2) or removed (H2), and nothing else.
  if (method !== 'GET' && method !== 'PATCH' && method !== 'DELETE') return false;
  return url.startsWith(`${dest.events}/`) && isWallId(url.slice(dest.events.length + 1));
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const body = (await response.json()) as unknown;
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The one place a request leaves for Google. `gate` runs after the allowed
 * list and before the fetch with no `await` between, so a switch turned off a
 * moment ago is seen.
 */
async function send(
  db: DB,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  init: { headers: Record<string, string>; body?: string },
  gate?: () => void,
): Promise<Reply> {
  const dest = wallDestination(db);
  if (!allowed(dest, method, url)) throw new WallRefusal('refused', 'that request is outside what the wall may send', true);
  gate?.();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new LostAnswer('Google did not answer in time'));
    }, timeoutMs);
  });
  try {
    const response = await Promise.race([googleFetch()(url, { method, ...init, signal: controller.signal }), deadline]);
    const body = await Promise.race([readJson(response), deadline]);
    return { status: response.status, body };
  } catch (error) {
    throw error instanceof LostAnswer ? error : new LostAnswer('could not reach Google');
  } finally {
    clearTimeout(timer);
  }
}

type Held = { key: string; token: string | null; expiresAt: number; status: WriterStatus; refreshing: Promise<string> | null };
let held: Held | null = null;

function credentialKey(): string | null {
  if (appleChosen()) {
    const apple = appleConfig();
    return apple && sha256(['apple', apple.server, apple.appleId, apple.password, apple.calendar].join('\n'));
  }
  const config = wallConfig();
  if (!config.refreshToken || !config.client) return null;
  return sha256([config.refreshToken, config.client.clientId, config.familyCalendarId ?? ''].join('\n'));
}

/** The credential's own slot: a new key, client or family calendar starts unchecked. */
function slot(): Held | null {
  const key = credentialKey();
  if (!key) return null;
  if (held?.key !== key) held = { key, token: null, expiresAt: 0, status: { state: 'unchecked', reason: null, role: null }, refreshing: null };
  return held;
}

/** What the writer can do now, read without any request. */
export function writerStatus(db: DB): WriterStatus {
  try {
    assertDestination(db);
  } catch (error) {
    if (error instanceof WallRefusal) return { state: error.state, reason: error.message, role: null };
    throw error;
  }
  return slot()!.status;
}

/** A refusal Google gave to an events request that says the key no longer reaches the calendar. */
export function markRefused(reason: string): void {
  const h = slot();
  if (!h) return;
  h.token = null;
  h.status = { state: 'refused', reason, role: null };
}

const busy = (status: number, body: Record<string, unknown>) => {
  if (status === 429 || status >= 500) return true;
  const errors = (body.error as { errors?: { reason?: unknown }[] } | undefined)?.errors;
  return status === 403 && Array.isArray(errors) && errors.some((e) => typeof e?.reason === 'string' && /ratelimit/i.test(e.reason));
};

async function proveAccess(db: DB, token: string): Promise<string> {
  const reply = await send(db, 'GET', wallDestination(db).proof, { headers: { authorization: `Bearer ${token}` } });
  if (reply.status === 200) {
    const role = reply.body.accessRole;
    if (typeof role === 'string' && WALL_ROLES.includes(role)) return role;
    throw new WallRefusal('refused', `the wall account's role on the family calendar is ${typeof role === 'string' ? role : 'unknown'}; share it with "Make changes", never "Make changes and manage sharing"`);
  }
  if (busy(reply.status, reply.body)) throw new WallRefusal('busy', 'Google is busy; try again in a minute');
  throw new WallRefusal('refused', `Google refused the wall account on the family calendar (${reply.status}); check the share`);
}

async function refresh(db: DB, h: Held): Promise<string> {
  const config = wallConfig();
  h.token = null;
  try {
    const reply = await send(db, 'POST', TOKEN_URL, {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: config.refreshToken!,
        client_id: config.client!.clientId,
        client_secret: config.client!.clientSecret,
      }).toString(),
    });
    if (reply.status !== 200) {
      if (busy(reply.status, reply.body)) throw new WallRefusal('busy', 'Google is busy; try again in a minute');
      const code = typeof reply.body.error === 'string' ? reply.body.error : `http ${reply.status}`;
      throw new WallRefusal('refused', ['invalid_client', 'unauthorized_client'].includes(code)
        ? "the wall's key was made with a different OAuth client"
        : `Google refused the wall's key (${code}); make a new one with tools/calendar-auth.ts --wall`);
    }
    const token = reply.body.access_token;
    if (typeof token !== 'string' || token === '') throw new WallRefusal('busy', 'Google returned no access token; try again in a minute');
    assertWallScope(reply.body.scope);
    const role = await proveAccess(db, token);
    const seconds = Number(reply.body.expires_in);
    h.token = token;
    h.expiresAt = Date.now() + (Number.isFinite(seconds) && seconds > 120 ? seconds * 1000 - 60_000 : 60_000);
    h.status = { state: 'ready', reason: null, role };
    return token;
  } catch (error) {
    const refusal = error instanceof LostAnswer ? new WallRefusal('busy', 'Google did not answer; try again in a minute') : error;
    if (refusal instanceof WallRefusal && !refusal.live && held === h) h.status = { state: refusal.state, reason: refusal.message, role: null };
    throw refusal;
  }
}

/**
 * The wall's access token: the cached one, or a refresh with its grant check
 * and access proof. One refresh in flight is joined. A refused key stays
 * refused until a parent's check (`force`) or a new key.
 */
export async function wallToken(db: DB, force = false): Promise<string> {
  assertDestination(db);
  const h = slot()!;
  if (!force && !h.refreshing) {
    if (h.status.state === 'refused') throw new WallRefusal('refused', h.status.reason ?? "the wall's key was refused");
    if (h.token && Date.now() < h.expiresAt) return h.token;
  }
  const apple = appleOrNull();
  h.refreshing ??= (apple ? refreshApple(apple, h) : refresh(db, h)).finally(() => {
    h.refreshing = null;
  });
  return h.refreshing;
}

/** events.insert into the family calendar: the body is `{id, summary, start, end, source}` and nothing else. */
export async function insertWallEvent(db: DB, token: string, body: Record<string, unknown>, gate: () => void): Promise<Reply> {
  const apple = appleOrNull();
  if (apple) return viaApple(insertApple(apple, body, timeoutMs, gate));
  return send(db, 'POST', wallDestination(db).events, {
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, gate);
}

/** events.get of one id of the wall's shape, with the wall's key: the only read that can see `source`. */
/**
 * events.patch of one wall event: `summary`, `start` and `end` only, sent with
 * `If-Match` so a change made on a phone since the wall's read answers 412.
 */
export async function patchWallEvent(db: DB, token: string, id: string, body: Record<string, unknown>, etag: string, gate: () => void): Promise<Reply> {
  const apple = appleOrNull();
  if (apple) return viaApple(patchApple(apple, id, body, etag, timeoutMs, gate));
  return send(db, 'PATCH', `${wallDestination(db).events}/${id}`, {
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'if-match': etag },
    body: JSON.stringify(body),
  }, gate);
}

/** events.delete of one wall event, with `If-Match` (Google's versioning guide: 412 when it changed). */
export async function deleteWallEvent(db: DB, token: string, id: string, etag: string, gate: () => void): Promise<Reply> {
  const apple = appleOrNull();
  if (apple) return viaApple(deleteApple(apple, id, etag, timeoutMs, gate));
  return send(db, 'DELETE', `${wallDestination(db).events}/${id}`, {
    headers: { authorization: `Bearer ${token}`, 'if-match': etag },
  }, gate);
}

export async function getWallEvent(db: DB, token: string, id: string): Promise<Reply> {
  const apple = appleOrNull();
  if (apple) return viaApple(getApple(apple, id, timeoutMs));
  return send(db, 'GET', `${wallDestination(db).events}/${id}`, { headers: { authorization: `Bearer ${token}` } });
}

/**
 * True only when an event the WALL'S key read back carries the wall's own
 * mark: the same id and the `source` only its creator can see. That mark
 * proves this key made the event, whoever the account is (review finding 2);
 * `wrongAccount` says when the creator is not `BURROW_CAL_WALL_ACCOUNT`.
 */
export function ownedByWall(body: Record<string, unknown>, id: string): boolean {
  if (body.id !== id) return false;
  const source = body.source as { url?: unknown } | null | undefined;
  return !!source && typeof source === 'object' && source.url === wallSourceUrl(id);
}

/** Google names a creator, the wall account is set, and they differ: the key belongs to another account. */
export function wrongAccount(body: Record<string, unknown>): boolean {
  const account = wallConfig().account;
  const creator = (body.creator as { email?: unknown } | null | undefined)?.email;
  return !!account && typeof creator === 'string' && !same(creator, account);
}

export const WRONG_ACCOUNT_REASON = "the wall's key belongs to a different account than BURROW_CAL_WALL_ACCOUNT; run wall-key.sh again with the right address, or mint the key signed in as the wall account";

/** Forget the cached access token, so the next request runs the grant check and the access proof again. */
export function dropToken(): void {
  const h = slot();
  if (h) h.token = null;
}

/** Tests only: forget the cached key and its state, and set the per-call budget. */
export function resetWallWriter(ms = WRITER_TIMEOUT_MS): void {
  held = null;
  timeoutMs = ms;
}
