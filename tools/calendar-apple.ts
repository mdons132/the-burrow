/**
 * Connect the family's Apple Calendar, by hand, on the computer that runs The Burrow.
 *
 *   bun run apple-calendar
 *
 * It asks for the Apple Account address and an APP-SPECIFIC PASSWORD (hidden as
 * it is typed), shows the account's calendars, and saves the one chosen to
 * `.env`, which git ignores, readable by this user alone. Nothing is printed
 * that must stay secret, and nothing is saved until Apple has accepted the
 * sign-in. The offered check adds one event and removes it again.
 */

import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { APPLE_ENV, APPLE_SERVER, type AppleConfig } from '../server/modules/calendar/apple/config.ts';
import { appleCalendar, appleCalendars } from '../server/modules/calendar/apple/caldav.ts';
import { dayOf, shiftDay } from '../server/modules/calendar/time.ts';
import { deleteApple, getApple, insertApple } from '../server/modules/calendar/write/apple.ts';
import { wallIdFor } from '../server/modules/calendar/write/ids.ts';

const BUDGET_MS = 20_000;

/**
 * An app-specific password as Apple prints it, or null. Sixteen letters in four
 * groups; anything else is most likely the account's real password, which must
 * never be sent or saved.
 */
export function appPassword(typed: string): string | null {
  const letters = typed.trim().toLowerCase().replace(/[\s-]+/g, '');
  return /^[a-z]{16}$/.test(letters) ? letters.match(/.{4}/g)!.join('-') : null;
}

/** `.env` with these settings put in: an old line is replaced where it stands, and every other line is kept. */
export function mergeEnv(current: string, settings: Record<string, string>): string {
  const left = new Map(Object.entries(settings));
  const lines = current === '' ? [] : current.replace(/\n$/, '').split('\n');
  const out = lines.flatMap((line) => {
    const name = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=/.exec(line)?.[1];
    if (!name || !(name in settings)) return [line];
    const value = left.get(name);
    left.delete(name);
    return value === undefined ? [] : [`${name}=${value}`];
  });
  return `${[...out, ...[...left].map(([name, value]) => `${name}=${value}`)].join('\n')}\n`;
}

/** Replace the file in one step, never readable by anyone else on the way. */
export function saveEnv(path: string, settings: Record<string, string>): void {
  const next = mergeEnv(existsSync(path) ? readFileSync(path, 'utf8') : '', settings);
  const draft = `${path}.new`;
  writeFileSync(draft, next, { mode: 0o600 });
  chmodSync(draft, 0o600);
  renameSync(draft, path);
}

/** Add one event, read it back and remove it: proof that the wall can write. */
export async function tryWriting(config: AppleConfig): Promise<string | null> {
  const id = wallIdFor(`setup-${randomUUID()}`);
  const day = shiftDay(dayOf(Date.now()), 1);
  const add = await insertApple(config, { id, summary: 'Burrow test (safe to delete)', start: { date: day }, end: { date: shiftDay(day, 1) } }, BUDGET_MS, () => {});
  if (add.status !== 200) return `Apple would not add an event (${add.status}).`;
  const seen = await getApple(config, id, BUDGET_MS);
  const etag = seen.body.etag;
  if (seen.status !== 200 || typeof etag !== 'string') return `The test event was added for ${day} but could not be read back (${seen.status}). Please delete "Burrow test" on your phone.`;
  const gone = await deleteApple(config, id, etag, BUDGET_MS, () => {});
  return gone.status < 300 ? null : `The test event was added for ${day} but could not be removed (${gone.status}). Please delete "Burrow test" on your phone.`;
}

function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let answered = false;
    rl.on('close', () => {
      if (!answered) reject(new Error('stopped; nothing was saved'));
    });
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
    // The question is already printed; from here on nothing typed is echoed.
    if (hidden) (rl as unknown as { _writeToOutput: (text: string) => void })._writeToOutput = () => {};
  });
}

async function main(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('run this in a terminal window; it asks for a password');
  const server = process.env.BURROW_CAL_APPLE_SERVER?.trim() || APPLE_SERVER;
  console.log('Connect your Apple Calendar to The Burrow.\n');
  console.log('You need an app-specific password. Make one at https://account.apple.com');
  console.log('under Sign-In and Security, then App-Specific Passwords.\n');

  const appleId = await ask('Apple Account email: ');
  if (!/^[^\s:"'#$]+@[^\s:"'#$]+$/.test(appleId)) throw new Error('that does not look like an email address; nothing was saved');
  const typed = await ask('App-specific password (it will not show as you type): ', true);
  const password = server === APPLE_SERVER ? appPassword(typed) : typed;
  if (!password) {
    throw new Error('that is not an app-specific password, which is four groups of four letters. Do not use your normal Apple password. Nothing was sent or saved');
  }

  const config: AppleConfig = { appleId, password, server, calendar: '' };
  console.log('\nAsking Apple for your calendars...');
  const calendars = await appleCalendars(config, BUDGET_MS);
  if (calendars.length === 0) throw new Error('that account has no calendars; nothing was saved');
  calendars.forEach(({ name, writable }, index) => console.log(`  ${index + 1}. ${name}${writable ? '' : ' (view only)'}`));
  const chosen = calendars[Number(await ask('\nWhich one goes on the wall? Type its number: ')) - 1];
  if (!chosen) throw new Error('there is no calendar with that number; nothing was saved');
  config.calendar = chosen.path;
  await appleCalendar(config, { fresh: true, budget: BUDGET_MS });

  if (!chosen.writable) {
    console.log('\nThat calendar is view only: its events will show, but the wall cannot add to it.');
  } else if (!/^n/i.test(await ask('Add a test event and remove it again, to check both directions? [Y/n] '))) {
    const problem = await tryWriting(config);
    console.log(problem ?? 'Added and removed a test event. Both directions work.');
  }

  const path = join(import.meta.dir, '..', '.env');
  const [idName, passwordName, calendarName] = APPLE_ENV;
  saveEnv(path, { [idName]: appleId, [passwordName]: password, [calendarName]: chosen.path });
  console.log(`\nSaved. "${chosen.name}" will be on the wall once you restart The Burrow.`);
  console.log('To add events from the wall, sign in as a parent, open /wall-settings and choose "Turn it on".');
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`\n${error instanceof Error ? error.message : 'something went wrong'}.`);
    process.exit(1);
  });
}
