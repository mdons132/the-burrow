import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  GoogleError,
  READONLY_SCOPE,
  TOKEN_URL,
  WRITE_SCOPES,
  accessToken,
  assertReadOnlyScope,
  listEvents,
  resetCalendarFetch,
  setCalendarFetch,
} from '../server/modules/calendar/google.ts';

const ROOT = join(import.meta.dir, '..');
const MODULE_DIR = join(ROOT, 'server', 'modules', 'calendar');

type Source = { path: string; body: string };

/**
 * The module's own files, read off disk.
 *
 * "Audit the audit" is the standing rule in this repo, and this sweep is the
 * one most worth distrusting: a pattern that matches nothing reads exactly like
 * a codebase that does nothing wrong. Every test below asserts the corpus is
 * non-empty and that the files it expects are actually in it.
 */
function sources(): Source[] {
  const out: Source[] = [];
  for (const rel of new Bun.Glob('**/*.ts').scanSync({ cwd: MODULE_DIR })) {
    out.push({ path: rel, body: readFileSync(join(MODULE_DIR, rel), 'utf8') });
  }
  return out;
}

/**
 * The same files with their COMMENTS removed.
 *
 * `google.ts` documents the write verbs it refuses to contain, by name — so a
 * naive grep for those verbs finds the promise not to use them and reports it
 * as a violation. The ban is about executable code, so the prose comes out
 * first, and `strips its own prose` below proves the stripper actually works
 * rather than quietly returning everything (or nothing).
 */
function stripComments(body: string): string {
  return body
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    // Only a `//` that is not part of a `://` scheme starts a comment.
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n');
}

/** Apple's one talker (`apple/caldav.ts`) is no road to Google; `calendar-apple.test.ts` sweeps it on its own rules. */
const APPLE_TALKER = 'apple/caldav.ts';

function code(): Source[] {
  return sources()
    .filter(({ path }) => path !== APPLE_TALKER)
    .map(({ path, body }) => ({ path, body: stripComments(body) }));
}

afterEach(() => {
  resetCalendarFetch();
});

describe('the read-only sweep is looking at something', () => {
  test('the corpus is the calendar module, and it is not empty', () => {
    const files = sources().map(({ path }) => path).sort();
    expect(files.length).toBeGreaterThanOrEqual(6);
    expect(files).toEqual(
      expect.arrayContaining([
        'feeds.ts',
        'google.ts',
        'index.ts',
        'pill.ts',
        'sync.ts',
        'time.ts',
        'types.ts',
        'view.ts',
      ]),
    );
    // And the file the whole claim rests on genuinely contains Google calls.
    const google = sources().find(({ path }) => path === 'google.ts')!;
    expect(google.body).toContain('googleapis.com');
    expect(google.body).toContain('calendarFetch');
  });

  test('the comment stripper removes prose and keeps code', () => {
    const raw = sources().find(({ path }) => path === 'google.ts')!.body;
    const stripped = stripComments(raw);
    // The doc block names the very verbs the next test bans; it must be gone…
    expect(raw).toContain('events.insert');
    expect(stripped).not.toContain('events.insert');
    // …while every real declaration survives.
    for (const kept of [
      'export const TOKEN_URL',
      'export async function listEvents',
      'assertReadOnlyScope',
      "https://oauth2.googleapis.com/token",
    ]) {
      expect(stripped).toContain(kept);
    }
    // A stripper that returned '' would pass every ban trivially.
    expect(stripped.length).toBeGreaterThan(raw.length / 3);
    expect(stripComments('const a = 1; // note\nconst b = 2;')).toContain('const b = 2;');
    expect(stripComments('const a = 1; // note')).not.toContain('note');
  });
});

describe('nothing in The Calendar can write to Google', () => {
  test('no write verb appears anywhere in the module', () => {
    const banned: Array<[string, RegExp]> = [
      ['events.insert', /events\s*\.\s*insert|['"`/]events\/insert/],
      ['events.update', /events\s*\.\s*update|['"`/]events\/update/],
      ['events.patch', /events\s*\.\s*patch|['"`/]events\/patch/],
      ['events.delete', /events\s*\.\s*delete|['"`/]events\/delete/],
      ['events.move', /events\s*\.\s*move|\/events\/[^'"`\s]*\/move/],
      ['events.import', /events\s*\.\s*import|\/events\/import/],
      ['quickAdd', /quickAdd/i],
    ];
    const files = code();
    expect(files).not.toHaveLength(0);
    expect(files.some(({ body }) => body.includes('export async function listEvents'))).toBe(true);
    expect(banned).toHaveLength(7);

    const hits = banned.flatMap(([name, pattern]) =>
      files.filter(({ body }) => pattern.test(body)).map(({ path }) => `${path}: ${name}`),
    );
    expect(hits).toEqual([]);

    // The sweep can find a verb when one is there — a pattern set that matches
    // nothing by construction would pass the assertion above forever.
    const decoy = 'await calendar.events.insert({ calendarId, requestBody });';
    expect(banned.some(([, pattern]) => pattern.test(decoy))).toBe(true);
    expect(banned.some(([, pattern]) => pattern.test('client.quickAdd(text)'))).toBe(true);
  });

  // Restated 2026-11-22 (run ISA wall-kit F7, plan v3 section 16): the wall's
  // writer is a second talker, through `googleFetch()` only; the next test pins exactly that.
  test('google.ts is the only file that names Google or calls fetch itself', () => {
    const files = code();
    const talkers = files.filter(({ body }) => /googleapis|calendarFetch\s*\(/.test(body));
    expect(talkers.map(({ path }) => path)).toEqual(['google.ts']);

    // Nothing else calls a bare fetch either.
    const fetchers = files.filter(
      ({ path, body }) => path !== 'google.ts' && /\bfetch\s*\(/.test(body),
    );
    expect(fetchers.map(({ path }) => path)).toEqual([]);
  });

  test('every request in google.ts is a GET, bar the one token POST', () => {
    const google = code().find(({ path }) => path === 'google.ts')!;
    const methods = [...google.body.matchAll(/method:\s*'([A-Z]+)'/g)].map(([, verb]) => verb!);
    expect(methods).not.toHaveLength(0);
    expect(methods.filter((verb) => verb !== 'GET')).toEqual(['POST']);

    // …and that POST is the token exchange, nothing else.
    const posts = [...google.body.matchAll(/request\(([^,]+),\s*\{\s*\n\s*method:\s*'POST'/g)]
      .map(([, target]) => target!.trim());
    expect(posts).toEqual(['TOKEN_URL']);
    expect(TOKEN_URL).toBe('https://oauth2.googleapis.com/token');
  });

  test('every Google URL in the module is one of three read endpoints', () => {
    const files = code();
    const urls = files.flatMap(({ body }) =>
      [...body.matchAll(/https?:\/\/[^'"`\s)]+/g)].map(([url]) => url),
    );
    expect(urls).not.toHaveLength(0);
    const googleUrls = [...new Set(urls.filter((url) => url.includes('googleapis.com')))].sort();
    expect(googleUrls).toEqual([
      'https://oauth2.googleapis.com/token',
      'https://www.googleapis.com/auth/calendar',
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/calendar/v3',
    ]);
    // The two write scopes appear only as things to REFUSE.
    const google = files.find(({ path }) => path === 'google.ts')!;
    expect(google.body).toContain('WRITE_SCOPES');
    expect(WRITE_SCOPES).toEqual([
      'https://www.googleapis.com/auth/calendar',
      'https://www.googleapis.com/auth/calendar.events',
    ]);
  });

  // Restated 2026-11-22 (wall beats F7, plan v3 section 16): the scope is scopeFor(mode), read mode READONLY_SCOPE.
  test('the mint tool asks for the read-only scope and nothing else in read mode', async () => {
    const tool = readFileSync(join(ROOT, 'tools', 'calendar-auth.ts'), 'utf8');
    expect(tool.length).toBeGreaterThan(500);
    expect(tool).toContain("url.searchParams.set('scope', scopeFor(opts.mode ?? 'read'))");
    const { scopeFor } = await import('../tools/calendar-auth.ts');
    expect(scopeFor('read')).toBe(READONLY_SCOPE);
    expect(scopeFor('wall')).toBe(WRITE_SCOPES[1]!);
    expect(() => scopeFor('family-write' as never)).toThrow(/no such mode/);
    expect(tool).toContain('assertReadOnlyScope');
    // It never writes anything down.
    expect(tool).not.toMatch(/writeFileSync|Bun\.write|appendFileSync|security add-generic-password/);
  });
});

describe('the grant itself is checked, on every refresh', () => {
  test('a read-only scope passes; a write-capable one is refused by name', () => {
    expect(assertReadOnlyScope(READONLY_SCOPE)).toBe(READONLY_SCOPE);

    for (const writable of WRITE_SCOPES) {
      const scope = `${READONLY_SCOPE} ${writable}`;
      expect(() => assertReadOnlyScope(scope)).toThrow(/can WRITE to Google Calendar/);
      try {
        assertReadOnlyScope(scope);
      } catch (error) {
        expect((error as GoogleError).kind).toBe('scope');
        expect((error as GoogleError).message).toContain(writable);
      }
    }
  });

  test('`calendar.readonly` is not mistaken for `calendar` by a substring test', () => {
    // The trap: `calendar.readonly` CONTAINS `calendar`. A naive
    // `scope.includes('auth/calendar')` refuses every valid grant.
    expect(READONLY_SCOPE).toContain(WRITE_SCOPES[0]!);
    expect(() => assertReadOnlyScope(READONLY_SCOPE)).not.toThrow();
  });

  /**
   * The guard used to be a two-entry DENYLIST — `calendar` and `calendar.events`
   * — so every other scope Google might hand back rode along unexamined:
   * `calendar.acls`, `calendar.calendarlist`, `calendar.events.owned`, `drive`,
   * `gmail.readonly`. The mint tool asks for exactly one scope
   * (`tools/calendar-auth.ts` sets `scope` to READONLY_SCOPE and nothing else,
   * and its own test pins `split(' ')` to a one-element list), so a grant that
   * comes back holding anything MORE is not a token this module minted, and the
   * safe reading of that is refusal rather than a shrug.
   */
  test('the grant must be exactly calendar.readonly — an allowlist, not a denylist', () => {
    const extras = [
      'https://www.googleapis.com/auth/calendar.acls',
      'https://www.googleapis.com/auth/calendar.events.owned',
      'https://www.googleapis.com/auth/calendar.calendarlist',
      'https://www.googleapis.com/auth/drive',
      'https://www.googleapis.com/auth/gmail.readonly',
      'openid',
      'email',
    ];
    // Audit the audit: none of these is on the old denylist, so a guard that
    // never changed would pass every one of them.
    for (const extra of extras) expect(WRITE_SCOPES).not.toContain(extra);

    for (const extra of extras) {
      const scope = `${READONLY_SCOPE} ${extra}`;
      expect(() => assertReadOnlyScope(scope)).toThrow(/more than/);
      try {
        assertReadOnlyScope(scope);
      } catch (error) {
        expect((error as GoogleError).kind).toBe('scope');
        // The message names what actually came back, so the operator can see it.
        expect((error as GoogleError).message).toContain(extra);
      }
    }

    // The two Google adds to a plain consent are the likeliest to appear, and
    // they are refused for the same reason.
    expect(() => assertReadOnlyScope(`openid email ${READONLY_SCOPE}`)).toThrow(/more than/);

    // …and the one grant this module mints still passes, alone and unchanged.
    expect(assertReadOnlyScope(READONLY_SCOPE)).toBe(READONLY_SCOPE);
    expect(assertReadOnlyScope(`  ${READONLY_SCOPE}  `).trim()).toBe(READONLY_SCOPE);
  });

  test('the mint tool asks for one scope, so nothing legitimate is refused', () => {
    const tool = readFileSync(join(ROOT, 'tools', 'calendar-auth.ts'), 'utf8');
    const line = tool
      .split('\n')
      .find((text) => text.includes("searchParams.set('scope'"));
    expect(line).toBe("  url.searchParams.set('scope', scopeFor(opts.mode ?? 'read'));");
    // One `scope` set, nowhere else, and never appended to.
    expect(tool.match(/searchParams\.(set|append)\('scope'/g)).toEqual([
      "searchParams.set('scope'",
    ]);
  });

  test('a missing or empty scope is refused rather than assumed safe', () => {
    for (const value of [undefined, null, '', '   ', 42]) {
      expect(() => assertReadOnlyScope(value)).toThrow(/cannot be proven read-only/);
    }
    expect(() => assertReadOnlyScope('openid email')).toThrow(/does not hold/);
  });

  test('a write-capable token never gets as far as asking for events', async () => {
    let calls = 0;
    setCalendarFetch(async (input) => {
      calls += 1;
      expect(String(input)).toBe(TOKEN_URL);
      return Response.json({
        access_token: 'at_write_capable',
        scope: `${READONLY_SCOPE} ${WRITE_SCOPES[0]}`,
        expires_in: 3599,
      });
    });

    await expect(
      accessToken({ clientId: 'id', clientSecret: 'secret' }, 'refresh'),
    ).rejects.toThrow(/can WRITE to Google Calendar/);
    expect(calls).toBe(1);
  });

  test('a read-only token lists events with the exact query the mirror needs', async () => {
    const seen: string[] = [];
    setCalendarFetch(async (input, init) => {
      const url = String(input);
      seen.push(url);
      expect(init?.method ?? 'GET').toBe('GET');
      return Response.json({ items: [], nextPageToken: null });
    });

    await listEvents('at_read_only', 'family@group.calendar.google.com', {
      timeMin: '2026-07-30T05:00:00.000Z',
      timeMax: '2026-10-29T05:00:00.000Z',
    });

    expect(seen).toHaveLength(1);
    const url = new URL(seen[0]!);
    expect(url.origin + url.pathname).toBe(
      'https://www.googleapis.com/calendar/v3/calendars/family%40group.calendar.google.com/events',
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      singleEvents: 'true',
      orderBy: 'startTime',
      showDeleted: 'true',
      timeMin: '2026-07-30T05:00:00.000Z',
      timeMax: '2026-10-29T05:00:00.000Z',
      maxResults: '2500',
    });
  });

  test('pagination follows nextPageToken and stops when Google stops', async () => {
    const pages = [
      { items: [{ id: 'a' }], nextPageToken: 'p2' },
      { items: [{ id: 'b' }], nextPageToken: 'p3' },
      { items: [{ id: 'c' }] },
    ];
    let index = 0;
    const tokens: (string | null)[] = [];
    setCalendarFetch(async (input) => {
      tokens.push(new URL(String(input)).searchParams.get('pageToken'));
      return Response.json(pages[index++]!);
    });

    const events = await listEvents('at', 'primary', { timeMin: 'a', timeMax: 'b' });
    expect(events.map(({ id }) => id)).toEqual(['a', 'b', 'c']);
    expect(tokens).toEqual([null, 'p2', 'p3']);
  });
});

/**
 * The wall's writer (run ISA wall-kit F7, plan v3 section
 * 16): two talkers, literal methods, and the read paths recorded as they run.
 * Each rule is checked against the real files and against a fixture that must
 * fail it, so a rule that matches nothing cannot pass by looking at nothing.
 */
describe('two talkers: google.ts reads, write/writer.ts writes, and nothing else reaches Google', () => {
  const TRANSPORT = /\b(calendarFetch|googleFetch|fetch|globalThis\.fetch|Bun\.fetch)\b/;
  const talkersIn = (files: Source[]) =>
    files.filter(({ path, body }) => {
      const lines = body.split('\n').filter((line) => !/^\s*import\b/.test(line) && !/^\s*export function googleFetch\b/.test(line));
      return lines.some((line) => TRANSPORT.test(line.replace(/\bsetCalendarFetch\b|\bresetCalendarFetch\b|\bCalendarFetch\b|defaultCalendarFetch/g, '')));
    }).map(({ path }) => path);
  const importersOfWriter = (files: Source[]) =>
    files.filter(({ body }) => /from '(\.\/|\.\.\/write\/|\.\/write\/)writer\.ts'/.test(body)).map(({ path }) => path);

  /**
   * Review finding 9: the whole of server/, not only this module. A file outside
   * `calendar/write/` that imports the writer, by any spelling of the path, or
   * that names `googleFetch` anywhere but google.ts and the writer, is a second
   * road to Google that the calendar's own sweep would never see.
   */
  const SERVER = join(ROOT, 'server');
  const WRITER = join(MODULE_DIR, 'write', 'writer.ts');
  function serverReach(files: { path: string; body: string }[]): string[] {
    const found: string[] = [];
    for (const { path, body } of files) {
      const text = stripComments(body);
      const inWrite = path.startsWith('modules/calendar/write/');
      for (const [, spec] of text.matchAll(/(?:from|import)\s*\(?\s*['"`]([^'"`]+)['"`]/g)) {
        if (!spec!.startsWith('.')) continue;
        const target = join(SERVER, path, '..', spec!);
        if ((target === WRITER || `${target}.ts` === WRITER) && !inWrite) found.push(`${path}: imports the writer`);
      }
      if (/\bgoogleFetch\b/.test(text) && path !== 'modules/calendar/google.ts' && path !== 'modules/calendar/write/writer.ts') {
        found.push(`${path}: names googleFetch`);
      }
    }
    return found;
  }

  test('across all of server/, only calendar/write/* imports the writer, and only it and google.ts name googleFetch', () => {
    const files = [...new Bun.Glob('**/*.ts').scanSync({ cwd: SERVER })].map((path) => ({ path, body: readFileSync(join(SERVER, path), 'utf8') }));
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter(({ path }) => path.startsWith('modules/calendar/write/')).length).toBeGreaterThan(3);
    expect(serverReach(files)).toEqual([]);
    // The cases that must fail: other spellings of the path, a dynamic import, and the transport named elsewhere.
    expect(serverReach([
      { path: 'modules/tasks/sneak.ts', body: 'import { insertWallEvent } from "../calendar/write/writer";' },
      { path: 'app.ts', body: "const w = await import('./modules/calendar/write/writer.ts');" },
      { path: 'modules/calendar/sync.ts', body: "import { x } from './write/../write/writer.ts';" },
      { path: 'modules/calendar/view.ts', body: "import { googleFetch } from './google.ts';" },
    ])).toEqual([
      'modules/tasks/sneak.ts: imports the writer', 'app.ts: imports the writer',
      'modules/calendar/sync.ts: imports the writer', 'modules/calendar/view.ts: names googleFetch',
    ]);
  });

  test('only google.ts and write/writer.ts touch a transport, and only write/* imports the writer', () => {
    const files = code();
    expect(files.map(({ path }) => path)).toContain('write/writer.ts');
    expect(talkersIn(files).sort()).toEqual(['google.ts', 'write/writer.ts']);
    const importers = importersOfWriter(files);
    expect(importers.length).toBeGreaterThan(0);
    expect(importers.filter((path) => !path.startsWith('write/'))).toEqual([]);
    // The case that must fail: an aliased transport in any other file.
    expect(talkersIn([...files, { path: 'sync.ts', body: 'const f = googleFetch;\nf(u);' }])).toContain('sync.ts');
    expect(importersOfWriter([{ path: 'sync.ts', body: "import { send } from './write/writer.ts';" }])).toEqual(['sync.ts']);
  });

  const methodsOutsideWriter = (files: Source[]) => {
    const found: string[] = [];
    for (const { path, body } of files) {
      if (path === 'write/writer.ts') continue;
      // A route declaration names its method beside its path; a request names it alone.
      const requests = body.split("\n").filter((line) => !/\bpath:/.test(line)).join("\n");
      for (const [, value] of requests.matchAll(/method:\s*([^,}\n]+)/g)) {
        const literal = /^'([A-Z]+)'$/.exec(value!.trim());
        if (!literal) found.push(`${path}: non-literal ${value!.trim()}`);
        else if (literal[1] !== 'GET') found.push(`${path}: ${literal[1]}`);
      }
      // `{ method }` or `{ a, method, b }`: a property named method with no colon after it.
      for (const _ of requests.matchAll(/[{,]\s*method\s*(?=[,}])/g)) found.push(`${path}: shorthand method`);
    }
    return found;
  };

  test('every method in the module is a literal; outside the writer the only non-GET is the token POST', () => {
    expect(methodsOutsideWriter(code())).toEqual(['google.ts: POST']);
    expect(methodsOutsideWriter([{ path: 'sync.ts', body: 'request(u, { method: verb })' }])).toEqual(['sync.ts: non-literal verb']);
    expect(methodsOutsideWriter([{ path: 'sync.ts', body: "request(u, { method: 'PATCH' })" }])).toEqual(['sync.ts: PATCH']);
    // Review finding 9: the `{ method }` shorthand carries a verb from elsewhere and is no literal.
    expect(methodsOutsideWriter([{ path: 'sync.ts', body: 'request(u, { method })' }])).toEqual(['sync.ts: shorthand method']);
    expect(methodsOutsideWriter([{ path: 'sync.ts', body: 'request(u, { headers, method, body })' }])).toEqual(['sync.ts: shorthand method']);
    // In the writer every method is a literal too. Restated for H2 (2026-11-22, plan v3 section 10): its
    // verbs are GET and POST, plus PATCH and DELETE for one event of the wall's own shape; never PUT.
    const writer = code().find(({ path }) => path === 'write/writer.ts')!.body;
    const verbs = new Set([...writer.matchAll(/'(GET|POST|PUT|PATCH|DELETE)'/g)].map(([, verb]) => verb));
    expect([...verbs].sort()).toEqual(['DELETE', 'GET', 'PATCH', 'POST']);
  });

  /** A recording of one tick's requests is only reads: the token POST, the account, the lists, and gets by id. */
  function readsOnly(calls: { method: string; url: string }[]): string[] {
    return calls.filter(({ method, url }) => !(method === 'POST' && url === TOKEN_URL)
      && !(method === 'GET' && url.startsWith('https://www.googleapis.com/calendar/v3/calendars/'))).map(({ method, url }) => `${method} ${url}`);
  }

  test('one full tick of both feeds records only reads, and a recording with one PATCH fails the check', async () => {
    const calls: { method: string; url: string }[] = [];
    const saved = Object.entries(process.env).filter(([k]) => k.startsWith('BURROW_CAL_'));
    for (const [k] of saved) delete process.env[k];
    Object.assign(process.env, { BURROW_CAL_CLIENT_ID: 'c', BURROW_CAL_CLIENT_SECRET: 's', BURROW_CAL_FAMILY_REFRESH_TOKEN: 'f', BURROW_CAL_FAMILY_CALENDAR_ID: 'fam@group.calendar.google.com', BURROW_CAL_WORK_REFRESH_TOKEN: 'w' });
    const { openDb } = await import('../server/db.ts');
    const { allMigrations } = await import('../server/modules/index.ts');
    const { seedUsers } = await import('../server/seed.ts');
    const { tick } = await import('../server/modules/calendar/sync.ts');
    const db = openDb(':memory:', allMigrations());
    seedUsers(db);
    setCalendarFetch(async (input, init) => {
      calls.push({ method: init?.method ?? 'GET', url: String(input) });
      if (String(input) === TOKEN_URL) return Response.json({ access_token: 'at', scope: READONLY_SCOPE });
      return Response.json(String(input).endsWith('/primary') ? { id: 'someone@example.test' } : { items: [] });
    });
    try {
      const outcomes = await tick(db, Date.now());
      expect(outcomes.map(({ result }) => result)).toEqual(['synced', 'synced']);
      expect(calls.filter(({ method }) => method === 'POST').map(({ url }) => url)).toEqual([TOKEN_URL, TOKEN_URL]);
      expect(calls.length).toBe(6);
      expect(readsOnly(calls)).toEqual([]);
      expect(readsOnly([...calls, { method: 'PATCH', url: 'https://www.googleapis.com/calendar/v3/calendars/x/events/y' }])).toHaveLength(1);
    } finally {
      db.close();
      for (const k of Object.keys(process.env)) if (k.startsWith('BURROW_CAL_')) delete process.env[k];
      for (const [k, v] of saved) if (v !== undefined) process.env[k] = v;
    }
  });

  test('a family grant holding calendar.events, through a real tick, asks for nothing but the token and disconnects', async () => {
    const calls: string[] = [];
    const saved = Object.entries(process.env).filter(([k]) => k.startsWith('BURROW_CAL_'));
    for (const [k] of saved) delete process.env[k];
    Object.assign(process.env, { BURROW_CAL_CLIENT_ID: 'c', BURROW_CAL_CLIENT_SECRET: 's', BURROW_CAL_FAMILY_REFRESH_TOKEN: 'f', BURROW_CAL_FAMILY_CALENDAR_ID: 'fam@group.calendar.google.com' });
    const { openDb } = await import('../server/db.ts');
    const { allMigrations } = await import('../server/modules/index.ts');
    const { tick } = await import('../server/modules/calendar/sync.ts');
    const db = openDb(':memory:', allMigrations());
    setCalendarFetch(async (input) => {
      calls.push(String(input));
      return Response.json({ access_token: 'at', scope: WRITE_SCOPES[1] });
    });
    try {
      const outcomes = await tick(db, Date.now());
      expect(outcomes.find(({ feed }) => feed === 'family')?.result).toBe('disconnected');
      expect(calls).toEqual([TOKEN_URL]);
    } finally {
      db.close();
      for (const k of Object.keys(process.env)) if (k.startsWith('BURROW_CAL_')) delete process.env[k];
      for (const [k, v] of saved) if (v !== undefined) process.env[k] = v;
    }
  });
});
