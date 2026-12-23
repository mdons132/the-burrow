/**
 * Adding an event at the wall, release H2: the Add page and the parents'
 * section (run ISA wall-kit F7: ISC-61, ISC-62, ISC-64,
 * ISC-68, ISC-117, ISC-119, ISC-141, ISC-144, ISC-146; approved mockup
 * beats-5-add-event). The rules are pure (flow.ts) and driven here; the
 * screens are rendered as markup. Real-browser measures are the lead's.
 */

import { describe, expect, setSystemTime, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WallPanel } from '../client/src/wall/contract.ts';
import { DEFAULT_TIME } from '../client/src/wall/kit/pickers.ts';
import {
  blocked, draftOf, eventBody, eventWhen, failureOf, newSheetKey, outcomeOf, readAnswer, stepState, timeFits, whenWords,
  type WallEvent,
} from '../client/src/wall/views/add-event/flow.ts';
import { WallFacesProvider } from '../client/src/wall/people/faces.tsx';
import { AddEventButton, READY, WallAddEvent, WallAddResult, WhoMark } from '../client/src/wall/views/add-event/WallAddEvent.tsx';
import { wallCalls } from '../client/src/wall/views/add-event/calls.ts';
import { WallDayDoor } from '../client/src/wall/views/WallDayDoor.tsx';
import { CalendarSection, READY as SECTION_READY, WRITER_WORDS } from '../client/src/screens/wall-settings/CalendarSection.tsx';
import { WALL_KEY, wallIdFor } from '../server/modules/calendar/write/ids.ts';
import { userId } from '../server/seed.ts';
import { WALL_IP, cleanupWall, dayAhead, keyOf, picnic, removeWallDir, wallHouse } from './fixtures/calendar-wall.ts';

const ROOT = join(import.meta.dir, '..');
const TODAY = '2026-11-22';
const draft = (over: Partial<Parameters<typeof eventBody>[0]> = {}) => ({ title: 'Pancake picnic', day: '2026-11-28', time: DEFAULT_TIME, ...over });
const event: WallEvent = {
  id: 'family:b0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', title: 'Pancake picnic', all_day: false,
  start: '2026-11-29T00:30:00.000Z', end: '2026-11-29T01:30:00.000Z', start_date: null, end_date: null,
  days: ['2026-11-28'], start_label: '6:30 PM', end_label: '7:30 PM', added_by: { name: 'Nora' },
};

describe('the four steps, told in words (ISC-61, ISC-119)', () => {
  test('each tab says done, now or next', () => {
    expect(['who', 'what', 'day', 'time'].map((step) => stepState(step as never, 'day'))).toEqual(['done', 'done', 'now', 'next']);
  });

  test('a step is left only with what it asks for, said in words', () => {
    expect(blocked('what', draft({ title: '   ' }), TODAY)).toBe('Type what it is first.');
    expect(blocked('what', draft({ title: 'x'.repeat(121) }), TODAY)).toContain('at most 120');
    expect(blocked('day', draft({ day: null }), TODAY)).toBe('Pick a day first.');
    expect(blocked('day', draft({ day: '2026-11-21' }), TODAY)).toContain('up to 60 days');
    expect(blocked('day', draft({ day: '2027-01-22' }), TODAY)).toContain('up to 60 days');
    expect(blocked('day', draft({ day: '2027-01-21' }), TODAY)).toBeNull();
    expect(blocked('time', draft({ time: { allDay: false, start: 23 * 60 + 30, length: 60 } }), TODAY)).toContain('after midnight');
    expect(timeFits({ allDay: true, start: 23 * 60 + 30, length: 60 })).toBe(true);
    expect(blocked('time', draft(), TODAY)).toBeNull();
  });

  test('the body sent is the server\'s fields: a timed event\'s start and end, an all-day one\'s none', () => {
    expect(eventBody(draft())).toEqual({ title: 'Pancake picnic', day: '2026-11-28', all_day: false, start: '18:30', end: '19:30' });
    expect(eventBody(draft({ title: '  Camp  ', time: { ...DEFAULT_TIME, allDay: true } }))).toEqual({ title: 'Camp', day: '2026-11-28', all_day: true });
    expect(whenWords(draft(), 'time')).toBe('Saturday 28 November · 6:30 – 7:30 PM');
    expect(whenWords(draft(), 'day')).toBe('Saturday 28 November · time not yet');
    expect(whenWords(draft({ day: null }), 'what')).toBe('Which day and what time? · not yet');
  });

  test('a sheet\'s key is the shape the server takes, and new for each sheet (ISC-117)', () => {
    const one = newSheetKey();
    expect(one).toMatch(WALL_KEY);
    expect(newSheetKey()).not.toBe(one);
    expect(newSheetKey(() => new Uint8Array(18).fill(1))).toBe('B'.repeat(18));
  });
});

describe('the page reads a save\'s state, never its status (ISC-62, ISC-68, ISC-141)', () => {
  test('a refusal carrying an answer is that answer; a 403 is the PIN; anything else is words', () => {
    const refused = { status: 409, message: 'x', body: { state: 'not_saved', id: 'family:b0', words: 'Not saved. A parent has not turned on adding events at the wall.' } };
    expect(failureOf(refused)).toEqual(refused.body);
    expect(failureOf({ status: 403, message: 'open your list with your PIN' })).toEqual({ pin: 'Your PIN timed out. Enter it again.' });
    expect(failureOf({ status: 403, message: 'only the person who added it, or a parent, can change or remove it' }))
      .toEqual({ pin: 'Only the person who added it, or a parent, can change or remove it.' });
    // A lost answer (no answer at all) is not a no: digest #22, ISA line 3931.
    expect(failureOf(new TypeError('offline'))).toEqual({ lost: true });
    expect(readAnswer({ state: 'maybe', id: 'x', words: 'y' })).toBeNull();
  });

  test('saved, changed, removed and gone end well; not sure is unsure; every other state is refused', () => {
    expect(['saved', 'changed', 'removed', 'gone', 'not_sure', 'not_saved', 'not_changed', 'not_removed'].map((s) => outcomeOf(s as never)))
      .toEqual(['good', 'good', 'good', 'good', 'unsure', 'refused', 'refused', 'refused']);
  });

  const result = (state: string, extra: Record<string, unknown> = {}, did = 'add', undoLeft = 0) => renderToStaticMarkup(createElement(WallAddResult, {
    phase: { kind: 'result', did, answer: { state, id: event.id, words: `${state} words`, ...extra } } as never,
    draft: draft(), undoLeft, onDone: () => {}, onAgain: () => {}, onUndo: () => {}, onAnother: () => {}, onList: () => {},
  }));

  test('saved draws the event with who added it, and Undo while its seconds last', () => {
    const html = result('saved', { event }, 'add', 6);
    expect(html).toContain('Added');
    expect(html).toContain('Added by Nora');
    expect(html).toContain('Undo · 6 more seconds');
    expect(html).toContain('Add another');
    expect(result('saved', { event }, 'add', 0)).not.toContain('Undo');
  });

  test('not sure says so in words, draws no event (no "added by"), and offers to check again', () => {
    const html = result('not_sure');
    expect(html).toContain('Not sure yet');
    expect(html).toContain('What you wrote · kept here');
    expect(html).toContain('Check again');
    expect(html).not.toContain('Added by');
    expect(html).toContain('data-outcome="unsure"');
  });

  test('not saved says why, keeps what was written, and Try again sends the same sheet', () => {
    const html = result('not_saved');
    expect(html).toContain('Not saved');
    expect(html).toContain('not_saved words');
    expect(html).toContain('Pancake picnic');
    expect(html).toContain('Try again');
    expect(html).toContain('Nothing changed on the calendar');
  });

  test('a removal reads removed, and one already gone reads already gone (ISC-146)', () => {
    expect(result('removed', {}, 'remove')).toContain('Removed');
    expect(result('gone', {}, 'change')).toContain('Already gone');
    expect(result('not_changed', {}, 'change')).toContain('Not changed');
  });
});

describe('a change starts from the event as it is (ISC-64)', () => {
  test('its title, its first day and its time, from the labels the wall already has', () => {
    expect(draftOf(event)).toEqual({ title: 'Pancake picnic', day: '2026-11-28', time: { allDay: false, start: 18 * 60 + 30, length: 60 } });
    expect(draftOf({ ...event, all_day: true, start_date: '2026-11-28', end_date: '2026-11-29', start_label: null, end_label: null }).time.allDay).toBe(true);
    expect(eventWhen(event)).toBe('Saturday 28 November · 6:30 PM – 7:30 PM');
  });
});

describe('the screens', () => {
  const panel = (adds: boolean) => ({
    today: `${TODAY}T18:00:00Z`,
    blocks: { calendar: { date: TODAY, events: [], feeds: [], stale: false, synced_at: null, pill: null, ...(adds ? { adds: { allowed: true, left_this_hour: 10, not_sure: 0, why_not: null } } : {}) } },
  }) as unknown as WallPanel;

  test('the Add page opens on Who: a PIN first, the four steps in words, and no picture but the kit\'s family mark', () => {
    expect(READY).toBe(true);
    const html = renderToStaticMarkup(createElement(WallAddEvent, { panel: panel(true), onDone: () => {} }));
    expect(html).toContain('Who is adding it?');
    expect(html).toContain('PIN first');
    expect(html).toContain('<b>Who</b> now');
    expect(html).toContain('<b>Time</b> next');
    expect(html).toContain('Change or remove one added here');
    // Restated for H3 (2026-11-22): the new event's card wears the faces its title names, and an empty title
    // the whole family's mark, as the approved mockup's event card does (`evFaces`). That mark is the kit's own
    // file, served by the Burrow; with no face chosen there is still no photo, and nothing from anywhere else.
    expect([...html.matchAll(/<img\b[^>]*\bsrc="([^"]*)"/g)].map((m) => m[1])).toEqual(['/wall/kit/family.svg']);
  });

  test('each person on Who wears the face a parent chose, through the person mark, and her letter when none is chosen', () => {
    const face = '/api/panel/m/pensieve/face/u-cora';
    const people = [
      { id: 'u-cora', name: 'Cora', names: ['Cora'], face },
      { id: 'u-dot', name: 'Dot', names: ['Dot'], face: null },
    ];
    const who = (id: string, initial: string, list: typeof people | undefined) =>
      renderToStaticMarkup(createElement(WallFacesProvider, { people: list, children: createElement(WhoMark, { person: { id, initial } }) }));
    // A chosen face: one picture from the faces read, in the gold ring, and no letter.
    const chosen = who('u-cora', 'C', people);
    expect(chosen.match(/<img\b/g)).toHaveLength(1);
    expect(chosen).toContain(`src="${face}"`);
    expect(chosen).toContain('data-person-face=""');
    // (React's server render adds a preload link for any image; the ring itself draws the one <img>.)
    expect(chosen).toMatch(/<b class="wall-add-mark" aria-hidden="true"><span class="wall-ring-pic"[^>]*><img\b[^>]*><\/span><\/b>$/);
    expect(chosen).not.toContain('<i>');
    // No face chosen, or a panel that names no one (an older server): the letter, exactly as the ring drew it.
    expect(who('u-dot', 'D', people)).toBe('<b class="wall-add-mark" aria-hidden="true"><i>D</i></b>');
    expect(who('u-cora', 'C', undefined)).toBe('<b class="wall-add-mark" aria-hidden="true"><i>C</i></b>');
    // The Who button draws its person through WhoMark, never a ring letter of its own.
    const page = readFileSync(join(ROOT, 'client/src/wall/views/add-event/WallAddEvent.tsx'), 'utf8');
    expect(page).toContain('<WhoMark person={one} />');
    expect(page).not.toContain('<i aria-hidden="true">{one.initial}</i>');
  });

  test('THE DAY shows Add event only once the server says the wall can add: dormant with no wall key', () => {
    const without = renderToStaticMarkup(createElement(WallDayDoor, { panel: panel(false), onHome: () => {} }));
    const withAdds = renderToStaticMarkup(createElement(WallDayDoor, { panel: panel(true), onHome: () => {} }));
    expect(without).not.toContain('Add event');
    expect(withAdds).toContain('Add event');
    expect(renderToStaticMarkup(createElement(AddEventButton, { onOpen: () => {} }))).toContain('<span>Add event</span>');
  });

  test('dormant on the joined wall: a house with no wall key draws no Add event from its real panel, and an add, a change and a removal ask Google nothing', async () => {
    // A parent's switch on, the family feed connected and the fence set, but no wall key: still dormant.
    const h = wallHouse({ allow: true });
    try {
      process.env.BURROW_WALL_NETS = '192.0.2.0/24';
      const real = (await (await h.app.fetch(new Request('http://burrow.local/api/panel'), WALL_IP)).json()) as WallPanel;
      expect(Object.keys(real.blocks.calendar ?? {})).not.toContain('adds');
      expect(renderToStaticMarkup(createElement(WallDayDoor, { panel: real, onHome: () => {} }))).not.toContain('Add event');
      // One event the wall added earlier (from another sheet), for the change and the removal to aim at.
      const id = wallIdFor(keyOf(2));
      h.app.db.query("INSERT INTO calendar_wall_events (google_id, added_by, via, state) VALUES (?, ?, 'wall', 'saved')").run(id, userId('Nora'));
      const session = h.pin('Nora');
      const answers = [
        await h.add(picnic(1), { session }),
        await h.wall('PATCH', `/wall/events/family:${id}`, { session, body: { title: 'Pancake picnic', day: dayAhead(), all_day: true } }),
        await h.wall('DELETE', `/wall/events/family:${id}`, { session }),
      ];
      const bodies = await Promise.all(answers.map(async (res) => [res.status, ((await res.json()) as { state: string }).state]));
      expect(bodies).toEqual([[409, 'not_saved'], [409, 'not_changed'], [409, 'not_removed']]);
      expect(h.google.calls).toEqual([]);
    } finally {
      cleanupWall();
      removeWallDir();
    }
  });

  test('the parents\' section is on, reads its state in words, and has the switch and Check now once read', () => {
    expect(SECTION_READY).toBe(true);
    expect(renderToStaticMarkup(createElement(CalendarSection, { me: { id: 'u', role: 'admin' } as never, go: () => {} }))).toContain('Adding events at the wall');
    expect(Object.values(WRITER_WORDS).every((words) => words.endsWith('.'))).toBe(true);
    const source = readFileSync(join(ROOT, 'client/src/screens/wall-settings/CalendarSection.tsx'), 'utf8');
    for (const words of ['Check now', 'Turn it on', 'Turn it off', "The wall's calendar account", 'The wall may add events']) expect(source).toContain(words);
  });

  test('the client sends through the app\'s one call, never a bare fetch, and holds the wall while open', () => {
    const page = readFileSync(join(ROOT, 'client/src/wall/views/add-event/WallAddEvent.tsx'), 'utf8');
    const calls = readFileSync(join(ROOT, 'client/src/wall/views/add-event/calls.ts'), 'utf8');
    expect(calls).toContain("import { call } from '../../../api.ts';");
    expect(`${page}\n${calls}`).not.toMatch(/\bfetch\(/);
    expect(page).toContain("useWallHold(true, 'adding an event');");
    expect(page).not.toMatch(/\.style\.visibility\s*=/);
  });

  test('the Add page\'s CSS: no text under 20 px, no control under 64 px, tokens only, no hover, no transition', () => {
    const css = readFileSync(join(ROOT, 'client/src/wall/views/add-event/wall-add-event.css'), 'utf8');
    const sizes = [...css.matchAll(/font-size:\s*(\d+)px/g)].map(([, px]) => Number(px));
    expect(sizes.length).toBeGreaterThan(10);
    expect(sizes.filter((px) => px < 20)).toEqual([]);
    const heights = [...css.matchAll(/min-height:\s*(\d+)px/g)].map(([, px]) => Number(px));
    expect(heights.length).toBeGreaterThan(2);
    expect(heights.filter((px) => px < 64)).toEqual([]);
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i);
    expect(css).not.toMatch(/:hover|transition/);
  });
});

describe('the Add page, driven (fix round of 2026-11-23)', () => {
  /** The page mounted in a tiny DOM with the wall's requests in the test's hands; every name and title is made up. */
  async function mountAdd(stubs: Partial<typeof wallCalls>) {
    setSystemTime(new Date('2026-11-22T18:00:00Z'));
    const { installTinyDom } = await import('./fixtures/tiny-dom.ts');
    const dom = installTinyDom();
    const { createRoot } = await import('react-dom/client');
    const { act } = await import('react');
    const before = { ...wallCalls };
    Object.assign(wallCalls, {
      people: async () => ({ people: [{ id: 'u-alma', name: 'Alma', initial: 'A', parent: true }] }),
      openPin: async () => ({ state: 'open', wall_session: 'wall-session-for-the-test', parent: true, user_id: 'u-alma' }),
      touch: async () => ({ expires_in: 60 }),
      close: async () => ({ ok: true }),
      ...stubs,
    });
    const root = createRoot(dom.container as unknown as HTMLElement);
    const settle = () => new Promise((r) => setTimeout(r, 0));
    await act(async () => { root.render(createElement(WallAddEvent, { panel: { today: TODAY } as WallPanel, onDone: () => {} })); await settle(); });
    type Node = ReturnType<typeof dom.container.querySelector> & object;
    const tapNode = async (node: Node) => {
      const props = Object.entries(node).find(([name]) => name.startsWith('__reactProps$'))![1] as { onClick: () => void };
      await act(async () => { props.onClick(); await settle(); });
    };
    const buttons = () => dom.container.querySelectorAll('button');
    const tap = async (words: string) => {
      const found = buttons().find((b) => b.textContent.trim().startsWith(words));
      if (!found) throw new Error(`no button "${words}" in: ${buttons().map((b) => b.textContent.trim()).join(' | ')}`);
      await tapNode(found);
    };
    const key = async (mark: string) => tapNode(dom.container.querySelector(`button[data-key="${mark}"]`)!);
    const text = () => dom.container.textContent;
    /** Who (a PIN), What ("Pie"), Day (Tomorrow), Time (as it comes), then Save. */
    const addPie = async () => {
      await tapNode(dom.container.querySelector('button.wall-add-face')!);
      for (const digit of ['1', '2', '3', '4']) await key(digit);
      for (const mark of ['p', 'i', 'e']) await key(mark);
      await tap('Next');
      await tap('Tomorrow');
      await tap('Next');
      await tap('Save');
    };
    const done = async () => { await act(() => { root.unmount(); }); dom.restore(); Object.assign(wallCalls, before); setSystemTime(); };
    const faces = () => dom.container.querySelectorAll('button.wall-add-face');
    return { tap, tapNode, key, text, addPie, done, buttons, faces };
  }
  const saved = { state: 'saved', id: 'family:b0cccccccccccccccccccccccccccccccc', words: 'Added to the family calendar.', event: { ...event, id: 'family:b0cccccccccccccccccccccccccccccccc', title: 'Pie', added_by: { name: 'Alma' } } } as const;

  test('a lost answer to an add says "not sure yet", never "nothing changed", and Check again sends the same sheet\'s key', async () => {
    for (const lost of [new TypeError('Load failed'), { status: 502, message: 'bad gateway' }, new SyntaxError('Unexpected end of JSON input')]) {
      const keys: string[] = [];
      let tries = 0;
      const page = await mountAdd({ add: async (_session, body) => { keys.push(String(body.key)); tries += 1; if (tries === 1) throw lost; return saved as never; } });
      try {
        await page.addPie();
        expect(page.text()).toContain('Not sure yet');
        expect(page.text()).toContain('may be on the calendar');
        expect(page.text()).not.toContain('Nothing changed');
        expect(page.text()).not.toContain('Try again');
        expect(page.text()).not.toContain('Add another');
        await page.tap('Check again');
        expect(keys).toHaveLength(2);
        expect(keys[1]).toBe(keys[0]!);
        expect(page.text()).toContain('Added');
      } finally {
        await page.done();
      }
    }
  });

  test('a refusal with no answer (a 4xx) still says nothing changed: the Burrow said no before writing', () => {
    expect(failureOf({ status: 404, message: 'no such panel route' })).toEqual({ words: 'The wall could not reach the Burrow. Nothing changed.' });
    expect(failureOf({ status: 400, message: 'pick a day' })).toEqual({ words: 'The wall could not reach the Burrow. Nothing changed.' });
    expect(failureOf(new TypeError('offline'))).toEqual({ lost: true });
    expect(failureOf({ status: 500, message: 'x' })).toEqual({ lost: true });
  });

  test('Undo that failed: Try again, or Check again after a lost answer, removes the event that was added (#23)', async () => {
    for (const first of [{ status: 409, message: 'x', body: { state: 'not_removed', id: saved.id, words: 'It changed on a phone. Look again.' } }, new TypeError('Load failed')]) {
      const removed: string[] = [];
      const page = await mountAdd({
        add: async () => saved as never,
        remove: async (_session, id) => { removed.push(id); if (removed.length === 1) throw first; return { state: 'removed', id, words: 'Removed.' }; },
      });
      try {
        await page.addPie();
        expect(page.text()).toContain('Added');
        await page.tap('Undo');
        expect(removed).toEqual([saved.id]);
        expect(page.text()).toContain(first instanceof TypeError ? 'Not sure yet' : 'Not removed');
        expect(page.text()).not.toContain(first instanceof TypeError ? 'Nothing changed' : 'Not sure yet');
        await page.tap(first instanceof TypeError ? 'Check again' : 'Try again');
        expect(removed).toEqual([saved.id, saved.id]);
        expect(page.text()).toContain('Removed');
      } finally {
        await page.done();
      }
    }
  });

  test('"Change or remove one added here" reaches every event: four to a page (with its foot, all the body holds), then Later ones and Earlier ones (#25)', async () => {
    const nine = Array.from({ length: 9 }, (_, n) => ({ ...event, id: `family:b0${String(n).repeat(32)}`, title: `Picnic number ${n + 1}`, added_by: { name: 'Beatrix' } }));
    const page = await mountAdd({ added: async () => ({ events: nine }) });
    const rows = () => page.buttons().filter((b) => b.className === 'wall-add-row').map((b) => b.querySelector('strong')!.textContent);
    try {
      await page.tap('Change or remove one added here');
      expect(rows()).toEqual(['Picnic number 1', 'Picnic number 2', 'Picnic number 3', 'Picnic number 4']);
      expect(page.text()).toContain('1 to 4 of 9');
      expect(page.text()).not.toContain('Earlier ones');
      await page.tap('Later ones');
      expect(rows()).toEqual(['Picnic number 5', 'Picnic number 6', 'Picnic number 7', 'Picnic number 8']);
      expect(page.text()).toContain('5 to 8 of 9');
      await page.tap('Later ones');
      expect(rows()).toEqual(['Picnic number 9']);
      expect(page.text()).toContain('9 to 9 of 9');
      expect(page.text()).not.toContain('Later ones');
      await page.tap('Earlier ones');
      expect(rows()[0]).toBe('Picnic number 5');
      await page.tap('Later ones');
      // The ninth can be picked: it opens Who for its adder's PIN.
      await page.tap('Picnic number 9');
      expect(page.text()).toContain('Who added it, or a parent?');
      expect(page.text()).toContain('Picnic number 9');
    } finally {
      await page.done();
    }
    // Four or fewer: one page, no pager and no count.
    const four = await mountAdd({ added: async () => ({ events: nine.slice(0, 4) }) });
    try {
      await four.tap('Change or remove one added here');
      expect(four.text()).not.toMatch(/Later ones|Earlier ones| of 4/);
      expect(four.text()).toContain('Back to adding');
    } finally {
      await four.done();
    }
  });

  test('switching person or starting a newer PIN request ignores the stale openPin response', async () => {
    let resolveFirst!: (val: { state: 'open'; wall_session: string; parent: boolean; user_id: string }) => void;
    let calls = 0;
    const addedWith: string[] = [];
    const page = await mountAdd({
      people: async () => ({
        people: [
          { id: 'u-alma', name: 'Alma', initial: 'A', parent: true },
          { id: 'u-beatrix', name: 'Beatrix', initial: 'B', parent: false },
        ],
      }),
      openPin: async (userId) => {
        calls += 1;
        if (calls === 1) {
          return new Promise((r) => { resolveFirst = r; });
        }
        return { state: 'open', wall_session: `session-${userId}`, parent: false, user_id: userId };
      },
      add: async (session) => { addedWith.push(session); return saved as never; },
    });
    try {
      // Tap Alma and enter PIN (in flight), then switch to Beatrix before Alma's PIN resolves.
      await page.tapNode(page.faces()[0]!);
      for (const d of ['1', '2', '3', '4']) await page.key(d);
      await page.tapNode(page.faces()[1]!);
      // Resolve stale Alma PIN now -> must be ignored (stay on Who for Beatrix).
      const { act } = await import('react');
      await act(async () => {
        resolveFirst({ state: 'open', wall_session: 'stale-alma', parent: true, user_id: 'u-alma' });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(page.text()).toContain('Beatrix, your PIN');
      expect(page.text()).not.toContain('Keyboard for');
      // Enter Beatrix PIN -> uses Beatrix session.
      for (const d of ['5', '6', '7', '8']) await page.key(d);
      for (const m of ['p', 'i', 'e']) await page.key(m);
      await page.tap('Next');
      await page.tap('Tomorrow');
      await page.tap('Next');
      await page.tap('Save');
      expect(addedWith).toEqual(['session-u-beatrix']);
    } finally {
      await page.done();
    }
  });

  test('when Undo, remove, or change asks for a fresh PIN on expired session, entering the PIN resumes the pending operation', async () => {
    // 1. Undo asks for a fresh PIN -> entering PIN resumes removing the just-created event.
    let undoTries = 0;
    const removed: [string, string][] = [];
    let pinSeq = 0;
    const undoPage = await mountAdd({
      openPin: async () => ({ state: 'open', wall_session: `sess-${++pinSeq}`, parent: true, user_id: 'u-alma' }),
      add: async () => saved as never,
      remove: async (session, id) => {
        removed.push([session, id]);
        undoTries += 1;
        if (undoTries === 1) throw { status: 403, message: 'open your list with your PIN' };
        return { state: 'removed', id, words: 'Removed.' };
      },
    });
    try {
      await undoPage.addPie();
      await undoPage.tap('Undo');
      expect(undoPage.text()).toContain('Your PIN timed out. Enter it again.');
      await undoPage.tapNode(undoPage.faces()[0]!);
      for (const d of ['1', '2', '3', '4']) await undoPage.key(d);
      expect(removed).toEqual([['sess-1', saved.id], ['sess-2', saved.id]]);
      expect(undoPage.text()).toContain('Removed');
    } finally {
      await undoPage.done();
    }

    // 2. Change on an existing event asks for a fresh PIN -> entering PIN resumes the PATCH with the edited draft.
    let changeTries = 0;
    let pinSeq2 = 0;
    const changedBodies: [string, string, unknown][] = [];
    const changePage = await mountAdd({
      added: async () => ({ events: [event] }),
      openPin: async () => ({ state: 'open', wall_session: `c-${++pinSeq2}`, parent: true, user_id: 'u-alma' }),
      change: async (session, id, body) => {
        changedBodies.push([session, id, body]);
        changeTries += 1;
        if (changeTries === 1) throw { status: 403, message: 'open your list with your PIN' };
        return { state: 'changed', id, words: 'Changed.', event: { ...event, title: String((body as { title: string }).title) } };
      },
    });
    try {
      await changePage.tap('Change or remove one added here');
      await changePage.tap('Pancake picnic');
      await changePage.tapNode(changePage.faces()[0]!);
      for (const d of ['1', '2', '3', '4']) await changePage.key(d);
      await changePage.tap('Change it');
      await changePage.key('s'); // "Pancake picnics"
      await changePage.tap('Next');
      await changePage.tap('Next');
      await changePage.tap('Save');
      expect(changePage.text()).toContain('Your PIN timed out. Enter it again.');
      await changePage.tapNode(changePage.faces()[0]!);
      for (const d of ['1', '2', '3', '4']) await changePage.key(d);
      expect(changedBodies.map(([s, id]) => [s, id])).toEqual([['c-1', event.id], ['c-2', event.id]]);
      expect(changePage.text()).toContain('Changed');
      expect(changePage.text()).toContain('Pancake picnics');
    } finally {
      await changePage.done();
    }
  });
});
