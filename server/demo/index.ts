import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from '../db.ts';
import {
  currentHomeAssistant as rawCurrentHomeAssistant,
  sharedHomeAssistant as rawSharedHomeAssistant,
  type HACommandResult,
  type HAForecastDay,
  type HAState,
  type HASync,
  type HomeAssistantClient,
} from '../ha.ts';
import { dayOf, shiftDay, startOfDay, tz } from '../modules/calendar/time.ts';
import { APPLE_ENV } from '../modules/calendar/apple/config.ts';
import type { CalendarFeed } from '../modules/calendar/types.ts';
import { WALL_EXPANSION_PLACEMENTS } from '../modules/map/placement-migration.ts';
import { ROOM_BY_ID } from '../modules/map/rooms.ts';
import { deriveMapKind, houseDisplayName, mapSeedAreas } from '../modules/map/seed.ts';
import { ROOM_NAMES as MUSIC_ROOM_NAMES, type MusicItem } from '../modules/music/store.ts';
import { agoWords, type StoredItem } from '../modules/pensieve/items.ts';
import type { LibraryYear } from '../modules/pensieve/sync.ts';

const ROOT = join(import.meta.dir, '../..');
const DEMO_DIR = join(ROOT, 'client/public/demo');
const FIXTURE_STATES_PATH = join(ROOT, 'server/modules/map/fixtures/ha-states.json');

export async function withRequestDemoMode<T>(run: () => Promise<T>): Promise<T> {
  return await run();
}

/**
 * Whether zero-key demo mode is enabled.
 * - Explicit `BURROW_DEMO_MODE=off|0|false` disables demo mode.
 * - Explicit `BURROW_DEMO_MODE=on|1|true` enables demo mode.
 * - When unset: ON by default outside tests, and OFF when `NODE_ENV === 'test'`.
 */
export function isDemoMode(): boolean {
  const raw = process.env.BURROW_DEMO_MODE?.trim().toLowerCase();
  if (raw === 'on' || raw === '1' || raw === 'true') return true;
  if (raw === 'off' || raw === '0' || raw === 'false') return false;
  return process.env.NODE_ENV !== 'test';
}

const hasEnv = (...names: string[]): boolean =>
  names.some((name) => Boolean(process.env[name]?.trim()));

/** Calendar demo mode is active when demo mode is on and no `BURROW_CAL_*` credentials or connected feeds exist. */
export function isCalendarDemo(db?: DB): boolean {
  if (!isDemoMode()) return false;
  if (
    hasEnv(
      ...APPLE_ENV,
      'BURROW_CAL_CLIENT_ID',
      'BURROW_CAL_CLIENT_SECRET',
      'BURROW_CAL_FAMILY_REFRESH_TOKEN',
      'BURROW_CAL_FAMILY_CALENDAR_ID',
      'BURROW_CAL_WORK_REFRESH_TOKEN',
      'BURROW_CAL_WALL_REFRESH_TOKEN',
    )
  ) {
    return false;
  }
  if (db) {
    try {
      const hasConnectedFeed = db
        .query<{ one: number }, []>("SELECT 1 AS one FROM calendar_feeds WHERE state <> 'not_connected' LIMIT 1")
        .get();
      if (hasConnectedFeed) return false;
      const hasLocalEvent = db
        .query<{ one: number }, []>("SELECT 1 AS one FROM calendar_events WHERE id NOT LIKE 'demo-%' LIMIT 1")
        .get();
      if (hasLocalEvent) return false;
    } catch {
      // Table not migrated yet
    }
  }
  return true;
}

/** Pensieve demo mode is active when demo mode is on and no `BURROW_IMMICH_*` credentials or stored sync exist. */
export function isPensieveDemo(db?: DB): boolean {
  if (!isDemoMode()) return false;
  if (hasEnv('BURROW_IMMICH_URL', 'BURROW_IMMICH_KEY')) return false;
  if (db) {
    try {
      const hasSync = db.query<{ one: number }, []>('SELECT 1 AS one FROM pensieve_sync LIMIT 1').get();
      if (hasSync) return false;
    } catch {
      // Table not migrated yet
    }
  }
  return true;
}

const hasHaCredentials = (): boolean =>
  Boolean(rawCurrentHomeAssistant()) ||
  hasEnv('BURROW_HASS_URL', 'BURROW_HASS_TOKEN', 'BURROW_HA_URL', 'BURROW_HA_TOKEN');

const hasMusicCredentials = (): boolean =>
  hasHaCredentials() &&
  hasEnv(
    'BURROW_MUSIC_ASSISTANT_URL',
    'BURROW_MUSIC_ASSISTANT_TOKEN',
    'BURROW_MUSIC_ASSISTANT_ENTRY',
    'BURROW_MUSIC_ASSISTANT_PROVIDER',
  );

/** Map & weather demo mode is active when demo mode is on and no `BURROW_HA_URL` / `BURROW_HASS_URL` or live client is set. */
export function isMapDemo(): boolean {
  if (!isDemoMode()) return false;
  if (hasHaCredentials()) return false;
  return true;
}

/** Music demo mode is active when demo mode is on and both Music Assistant and Home Assistant credentials are not configured. */
export function isMusicDemo(): boolean {
  if (!isDemoMode()) return false;
  if (hasMusicCredentials()) return false;
  return true;
}

// ---------------------------------------------------------------------------
// 1. Calendar Demo Provider (ISC-15, ISC-18)
// ---------------------------------------------------------------------------

export type DemoCalendarEventRecord = {
  id: string;
  feed_id: 'family' | 'work';
  title: string;
  location: string | null;
  all_day: number;
  start_at: number | null;
  end_at: number | null;
  start_date: string | null;
  end_date: string | null;
};

const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;

export function demoCalendarEventRecords(at = Date.now(), zone = tz()): DemoCalendarEventRecord[] {
  const today = dayOf(at, zone);
  const tomorrow = shiftDay(today, 1);
  const day2 = shiftDay(today, 2);
  const day3 = shiftDay(today, 3);
  const day4 = shiftDay(today, 4);
  const day5 = shiftDay(today, 5);
  const day6 = shiftDay(today, 6);
  const bday = shiftDay(today, 21);
  const bdayEnd = shiftDay(today, 22);

  const atTime = (day: string, hours: number, minutes = 0) =>
    startOfDay(day, zone) + hours * HOUR_MS + minutes * MIN_MS;

  return [
    {
      id: 'demo-cal-taco',
      feed_id: 'family',
      title: 'Family Taco Night',
      location: 'The Burrow Kitchen',
      all_day: 1,
      start_at: null,
      end_at: null,
      start_date: today,
      end_date: tomorrow,
    },
    {
      id: 'demo-cal-work-review',
      feed_id: 'work',
      title: 'Architecture Review',
      location: 'Study',
      all_day: 0,
      start_at: atTime(today, 9, 0),
      end_at: atTime(today, 10, 0),
      start_date: null,
      end_date: null,
    },
    {
      id: 'demo-cal-piano',
      feed_id: 'family',
      title: "Maya's Piano Lesson",
      location: 'Oak Street Music Studio',
      all_day: 0,
      start_at: atTime(today, 15, 30),
      end_at: atTime(today, 16, 30),
      start_date: null,
      end_date: null,
    },
    {
      id: 'demo-cal-soccer',
      feed_id: 'family',
      title: "Leo's Soccer Practice",
      location: 'Meadow Park Field 3',
      all_day: 0,
      start_at: atTime(today, 17, 0),
      end_at: atTime(today, 18, 15),
      start_date: null,
      end_date: null,
    },
    {
      id: 'demo-cal-dentist',
      feed_id: 'family',
      title: "Sam's Dentist Appointment",
      location: 'Valley Dental',
      all_day: 0,
      start_at: atTime(tomorrow, 10, 30),
      end_at: atTime(tomorrow, 11, 30),
      start_date: null,
      end_date: null,
    },
    {
      id: 'demo-cal-art',
      feed_id: 'family',
      title: "Nora's Art Club",
      location: 'Community Studio',
      all_day: 0,
      start_at: atTime(tomorrow, 16, 0),
      end_at: atTime(tomorrow, 17, 0),
      start_date: null,
      end_date: null,
    },
    {
      id: 'demo-cal-library',
      feed_id: 'family',
      title: "Eli's Library Story Time",
      location: 'Town Library',
      all_day: 0,
      start_at: atTime(day2, 10, 0),
      end_at: atTime(day2, 11, 0),
      start_date: null,
      end_date: null,
    },
    {
      id: 'demo-cal-games',
      feed_id: 'family',
      title: 'Family Board Game Night',
      location: 'Living Room',
      all_day: 0,
      start_at: atTime(day3, 18, 30),
      end_at: atTime(day3, 20, 0),
      start_date: null,
      end_date: null,
    },
    {
      id: 'demo-cal-camping',
      feed_id: 'family',
      title: 'Weekend Camping Trip',
      location: 'Pine Ridge State Park',
      all_day: 1,
      start_at: null,
      end_at: null,
      start_date: day4,
      end_date: day6,
    },
    {
      id: 'demo-cal-pancakes',
      feed_id: 'family',
      title: 'Sunday Pancake Breakfast',
      location: 'The Burrow Kitchen',
      all_day: 0,
      start_at: atTime(day5, 9, 0),
      end_at: atTime(day5, 10, 30),
      start_date: null,
      end_date: null,
    },
    {
      id: 'demo-cal-bday-maya',
      feed_id: 'family',
      title: "Maya's Birthday",
      location: 'The Burrow',
      all_day: 1,
      start_at: null,
      end_at: null,
      start_date: bday,
      end_date: bdayEnd,
    },
  ];
}

export function demoCalendarFeeds(at: number, workLabel = 'Dad'): CalendarFeed[] {
  const iso = new Date(at).toISOString();
  return [
    {
      id: 'family',
      label: 'Family',
      person: null,
      state: 'connected',
      account_email: 'family@example.com',
      last_synced_at: iso,
      last_error: null,
      stale: false,
    },
    {
      id: 'work',
      label: `${workLabel} · work`,
      person: { id: 'alex', name: workLabel },
      state: 'connected',
      account_email: 'work@example.com',
      last_synced_at: iso,
      last_error: null,
      stale: false,
    },
  ];
}

// ---------------------------------------------------------------------------
// 2. Pensieve Demo Provider (ISC-16, ISC-18)
// ---------------------------------------------------------------------------

export const DEMO_PHOTO_IDS = [
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000003',
  '00000000-0000-4000-8000-000000000004',
] as const;

export const DEMO_PERSON_IDS = {
  maya: '00000000-0000-4000-8000-000000000201',
  leo: '00000000-0000-4000-8000-000000000202',
  nora: '00000000-0000-4000-8000-000000000203',
  eli: '00000000-0000-4000-8000-000000000204',
} as const;

export function demoPensieveStoredView(at = Date.now()): {
  day: string;
  asOf: string;
  years: { year: number; ago: string; count: number; videos: number; items: StoredItem[]; live?: StoredItem[] }[];
  total: number;
  library: LibraryYear[];
} {
  const day = dayOf(at, tz());
  const thisYear = Number(day.slice(0, 4));
  const monthDay = day.slice(5);
  const asOf = new Date(at).toISOString();

  const item1: StoredItem = {
    id: DEMO_PHOTO_IDS[0],
    kind: 'image',
    takenAt: `${thisYear - 1}-${monthDay}T15:20:00.000Z`,
    year: thisYear - 1,
    w: 960,
    h: 720,
    durationSec: null,
    place: 'Oak Creek Trail',
    people: [
      { id: DEMO_PERSON_IDS.maya, name: 'Maya' },
      { id: DEMO_PERSON_IDS.leo, name: 'Leo' },
    ],
    livePhotoVideoId: '00000000-0000-4000-8000-000000000101',
  };
  const item2: StoredItem = {
    id: DEMO_PHOTO_IDS[1],
    kind: 'image',
    takenAt: `${thisYear - 1}-${monthDay}T19:45:00.000Z`,
    year: thisYear - 1,
    w: 960,
    h: 720,
    durationSec: null,
    place: 'The Burrow Backyard',
    people: [
      { id: DEMO_PERSON_IDS.leo, name: 'Leo' },
      { id: DEMO_PERSON_IDS.nora, name: 'Nora' },
      { id: DEMO_PERSON_IDS.eli, name: 'Eli' },
    ],
    livePhotoVideoId: '00000000-0000-4000-8000-000000000102',
  };
  const item3: StoredItem = {
    id: DEMO_PHOTO_IDS[2],
    kind: 'image',
    takenAt: `${thisYear - 2}-${monthDay}T09:15:00.000Z`,
    year: thisYear - 2,
    w: 960,
    h: 720,
    durationSec: null,
    place: 'The Burrow Kitchen',
    people: [
      { id: DEMO_PERSON_IDS.maya, name: 'Maya' },
      { id: DEMO_PERSON_IDS.eli, name: 'Eli' },
    ],
  };
  const item4: StoredItem = {
    id: DEMO_PHOTO_IDS[3],
    kind: 'image',
    takenAt: `${thisYear - 3}-${monthDay}T18:30:00.000Z`,
    year: thisYear - 3,
    w: 960,
    h: 720,
    durationSec: null,
    place: 'Living Room',
    people: [
      { id: DEMO_PERSON_IDS.maya, name: 'Maya' },
      { id: DEMO_PERSON_IDS.leo, name: 'Leo' },
      { id: DEMO_PERSON_IDS.nora, name: 'Nora' },
    ],
  };

  return {
    day,
    asOf,
    total: 4,
    years: [
      {
        year: thisYear - 1,
        ago: agoWords(1),
        count: 2,
        videos: 0,
        items: [item1, item2],
        live: [item1, item2],
      },
      {
        year: thisYear - 2,
        ago: agoWords(2),
        count: 1,
        videos: 0,
        items: [item3],
        live: [],
      },
      {
        year: thisYear - 3,
        ago: agoWords(3),
        count: 1,
        videos: 0,
        items: [item4],
        live: [],
      },
    ],
    library: [
      { year: thisYear - 1, count: 2 },
      { year: thisYear - 2, count: 1 },
      { year: thisYear - 3, count: 1 },
    ],
  };
}

export function demoPhotoPath(rawId: string): string | null {
  const map: Record<string, string> = {
    [DEMO_PHOTO_IDS[0]]: 'photo-1.jpg',
    [DEMO_PHOTO_IDS[1]]: 'photo-2.jpg',
    [DEMO_PHOTO_IDS[2]]: 'photo-3.jpg',
    [DEMO_PHOTO_IDS[3]]: 'photo-4.jpg',
    'demo-photo-1': 'photo-1.jpg',
    'demo-photo-2': 'photo-2.jpg',
    'demo-photo-3': 'photo-3.jpg',
    'demo-photo-4': 'photo-4.jpg',
  };
  const file = map[rawId];
  if (!file) return null;
  const full = join(DEMO_DIR, file);
  return existsSync(full) ? full : null;
}

export function demoMotionPath(rawId: string): string | null {
  const map: Record<string, string> = {
    [DEMO_PHOTO_IDS[0]]: 'motion-1.mp4',
    [DEMO_PHOTO_IDS[1]]: 'motion-2.mp4',
    '00000000-0000-4000-8000-000000000101': 'motion-1.mp4',
    '00000000-0000-4000-8000-000000000102': 'motion-2.mp4',
    'demo-photo-1': 'motion-1.mp4',
    'demo-photo-2': 'motion-2.mp4',
    'motion-1': 'motion-1.mp4',
    'motion-2': 'motion-2.mp4',
    '1': 'motion-1.mp4',
    '2': 'motion-2.mp4',
  };
  const file = map[rawId];
  if (!file) return null;
  const full = join(DEMO_DIR, file);
  return existsSync(full) ? full : null;
}

export function demoFacePath(rawUser: string): string | null {
  const lower = rawUser.toLowerCase();
  let slug = 'maya';
  if (lower.includes('leo') || lower === DEMO_PERSON_IDS.leo) slug = 'leo';
  else if (lower.includes('nora') || lower === DEMO_PERSON_IDS.nora) slug = 'nora';
  else if (lower.includes('eli') || lower === DEMO_PERSON_IDS.eli) slug = 'eli';
  const full = join(DEMO_DIR, `face-${slug}.jpg`);
  return existsSync(full) ? full : null;
}

export function demoImageResponse(path: string): Response {
  const bytes = readFileSync(path);
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': 'image/jpeg',
      'content-length': String(bytes.byteLength),
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
    },
  });
}

// ---------------------------------------------------------------------------
// 3. Map, Weather & Music In-Memory Home Assistant Demo Provider (ISC-17, ISC-18)
// ---------------------------------------------------------------------------

const DEMO_TRACKS = [
  { id: 'spotify:track:1111111111111111111111', title: 'Sunday Morning Jazz', artist: 'Warm Hearth Trio', album: 'Coffee & Sunlight', duration: 214 },
  { id: 'spotify:track:2222222222222222222222', title: 'Fireside Waltz', artist: 'Warm Hearth Trio', album: 'Coffee & Sunlight', duration: 198 },
  { id: 'spotify:track:3333333333333333333333', title: 'Maple Leaf Stroll', artist: 'Acoustic Pines', album: 'Autumn Trails', duration: 185 },
  { id: 'spotify:track:4444444444444444444444', title: 'Starlight Lullaby', artist: 'Evening Strings', album: 'Quiet Harbor', duration: 240 },
] as const;

export const DEMO_MUSIC_PLAYLISTS: readonly MusicItem[] = [
  {
    id: 'spotify:playlist:1111111111111111111111',
    type: 'playlist',
    title: 'Saturday Pancake Morning',
    subtitle: 'Warm Hearth Trio',
    art: null,
  },
  {
    id: 'spotify:playlist:2222222222222222222222',
    type: 'playlist',
    title: 'Evening Acoustic',
    subtitle: 'Acoustic Pines',
    art: null,
  },
  {
    id: 'spotify:playlist:3333333333333333333333',
    type: 'playlist',
    title: 'Road Trip Singalong',
    subtitle: 'The Burrow Family',
    art: null,
  },
];

type DemoQueueState = {
  trackIndex: number;
  shuffle: boolean;
  repeat: 'off' | 'one' | 'all';
  elapsed: number;
  generation: number;
  customTitle?: string;
  customArtist?: string;
  customUri?: string;
};

class InMemoryDemoHomeAssistant {
  private states = new Map<string, HAState>();
  private queues = new Map<string, DemoQueueState>();

  constructor() {
    this.reset();
  }

  reset(): void {
    this.states.clear();
    this.queues.clear();
    const raw = JSON.parse(readFileSync(FIXTURE_STATES_PATH, 'utf8')) as HAState[];
    for (const s of raw) {
      this.states.set(s.entity_id, structuredClone(s));
    }
    for (const [room, label] of Object.entries(MUSIC_ROOM_NAMES)) {
      this.queues.set(room, { trackIndex: 0, shuffle: false, repeat: 'off', elapsed: 34, generation: 1 });
      if (!this.states.has(room)) {
        this.states.set(room, {
          entity_id: room,
          state: 'idle',
          attributes: {
            friendly_name: label,
            device_class: 'speaker',
            volume_level: 0.3,
            is_volume_muted: false,
            group_members: [room],
            supported_features: 4127295,
          },
          last_changed: '2026-11-01T12:00:00.000000+00:00',
          last_updated: '2026-11-01T12:00:00.000000+00:00',
        });
      }
    }
  }

  knownMusicPlayer(id: string): string | null {
    return Object.hasOwn(MUSIC_ROOM_NAMES, id) ? id : null;
  }

  async observeMusicRooms(_signal?: AbortSignal): Promise<boolean> {
    return true;
  }

  async observeEntities(_entityIds: readonly string[], _signal?: AbortSignal): Promise<boolean> {
    return true;
  }

  reserveCommands(_actor: string, _entityIds: readonly string[]): null {
    return null;
  }

  async sonosService(
    room: string,
    service: 'join' | 'unjoin',
    data: Record<string, unknown>,
    _signal?: AbortSignal,
  ): Promise<void> {
    await this.callService('demo', room, 'media_player', service, data);
  }

  async musicService(
    room: string,
    domain: string,
    service: string,
    data: Record<string, unknown>,
    _signal?: AbortSignal,
  ): Promise<unknown> {
    if (domain === 'music_assistant' && service === 'get_queue') {
      return this.callServiceWithResponse('music_assistant', 'get_queue', { entity_id: [room] });
    }
    if (domain === 'music_assistant' && service === 'play_media') {
      const q = this.queues.get(room) ?? { trackIndex: 0, shuffle: false, repeat: 'off', elapsed: 0, generation: 1 };
      q.generation += 1;
      q.elapsed = 0;
      const mediaId = typeof data.media_id === 'string' ? data.media_id : '';
      const playlist = DEMO_MUSIC_PLAYLISTS.find((p) => p.id === mediaId);
      const trackIdx = DEMO_TRACKS.findIndex((t) => t.id === mediaId);
      if (trackIdx >= 0) q.trackIndex = trackIdx;
      const track = DEMO_TRACKS[q.trackIndex]!;
      q.customTitle = playlist ? playlist.title : track.title;
      q.customArtist = playlist ? playlist.subtitle : track.artist;
      q.customUri = track.id;
      this.queues.set(room, q);

      const s = this.states.get(room);
      const members = Array.isArray(s?.attributes.group_members)
        ? (s!.attributes.group_members as string[])
        : [room];
      const nowIso = new Date().toISOString();
      for (const mId of members) {
        const ms = this.states.get(mId);
        if (ms) {
          ms.state = 'playing';
          ms.attributes.media_title = q.customTitle;
          ms.attributes.media_artist = q.customArtist;
          ms.attributes.media_position = 0;
          ms.last_updated = nowIso;
        }
        const mq = this.queues.get(mId) ?? { ...q };
        mq.generation = q.generation;
        mq.trackIndex = q.trackIndex;
        mq.customTitle = q.customTitle;
        mq.customArtist = q.customArtist;
        mq.customUri = q.customUri;
        this.queues.set(mId, mq);
      }
      return { service_response: {} };
    }
    if (domain === 'media_player') {
      await this.callService('demo', room, 'media_player', service, data);
      return { service_response: {} };
    }
    return { service_response: {} };
  }

  getState(entityId: string): HAState | undefined {
    const s = this.states.get(entityId);
    if (!s) return undefined;
    const copy = structuredClone(s);
    if (entityId === 'weather.forecast_home') {
      copy.last_updated = new Date(Date.now() - 5_000).toISOString();
    }
    return copy;
  }

  listStates(): HAState[] {
    return Array.from(this.states.values(), (s) => structuredClone(s));
  }

  getStates(): HAState[] {
    return this.listStates();
  }

  getSync(): HASync {
    return {
      mode: 'push',
      fresh: true,
      last_success: new Date().toISOString(),
    };
  }

  async start(): Promise<void> {}
  stop(): void {}

  async callService(
    _actorKey: string,
    entityId: string,
    domain: string,
    service: string,
    serviceData: Record<string, unknown> = {},
  ): Promise<HACommandResult> {
    const nowIso = new Date().toISOString();
    const existing = this.states.get(entityId);

    if (domain === 'light' || domain === 'switch') {
      const current = existing?.state === 'on' ? 'on' : 'off';
      const next =
        service === 'turn_on' ? 'on' : service === 'turn_off' ? 'off' : current === 'on' ? 'off' : 'on';
      const attrs = { ...(existing?.attributes ?? { friendly_name: entityId }) };
      if (next === 'on' && typeof serviceData.brightness === 'number') {
        attrs.brightness = serviceData.brightness;
      } else if (next === 'on' && domain === 'light' && attrs.brightness === undefined) {
        attrs.brightness = 220;
      }
      const nextState: HAState = {
        entity_id: entityId,
        state: next,
        attributes: attrs,
        last_changed: nowIso,
        last_updated: nowIso,
      };
      this.states.set(entityId, nextState);
      return { ok: true, state: structuredClone(nextState) };
    }

    if (domain === 'media_player') {
      const state: HAState = existing ?? {
        entity_id: entityId,
        state: 'idle',
        attributes: {
          friendly_name: MUSIC_ROOM_NAMES[entityId] ?? 'Speaker',
          volume_level: 0.35,
          is_volume_muted: false,
          group_members: [entityId],
        },
        last_changed: nowIso,
        last_updated: nowIso,
      };
      const q: DemoQueueState = this.queues.get(entityId) ?? {
        trackIndex: 0,
        shuffle: false,
        repeat: 'off',
        elapsed: 0,
        generation: 1,
      };
      this.queues.set(entityId, q);

      if (service === 'media_play') {
        state.state = 'playing';
        const track = DEMO_TRACKS[q.trackIndex]!;
        state.attributes.media_title = state.attributes.media_title ?? track.title;
        state.attributes.media_artist = state.attributes.media_artist ?? track.artist;
      } else if (service === 'media_pause' || service === 'media_stop') {
        state.state = 'paused';
      } else if (service === 'media_play_pause') {
        state.state = state.state === 'playing' ? 'paused' : 'playing';
      } else if (service === 'media_next_track') {
        q.trackIndex = (q.trackIndex + 1) % DEMO_TRACKS.length;
        q.generation += 1;
        const track = DEMO_TRACKS[q.trackIndex]!;
        q.customTitle = track.title;
        q.customArtist = track.artist;
        q.customUri = track.id;
        state.state = 'playing';
        state.attributes.media_title = track.title;
        state.attributes.media_artist = track.artist;
        q.elapsed = 0;
        state.attributes.media_position = 0;
      } else if (service === 'media_previous_track') {
        q.trackIndex = (q.trackIndex - 1 + DEMO_TRACKS.length) % DEMO_TRACKS.length;
        q.generation += 1;
        const track = DEMO_TRACKS[q.trackIndex]!;
        q.customTitle = track.title;
        q.customArtist = track.artist;
        q.customUri = track.id;
        state.state = 'playing';
        state.attributes.media_title = track.title;
        state.attributes.media_artist = track.artist;
        q.elapsed = 0;
        state.attributes.media_position = 0;
      } else if (service === 'volume_set' && typeof serviceData.volume_level === 'number') {
        state.attributes.volume_level = Math.max(0, Math.min(1, serviceData.volume_level));
      } else if (service === 'volume_up') {
        const cur = typeof state.attributes.volume_level === 'number' ? state.attributes.volume_level : 0.35;
        state.attributes.volume_level = Math.min(1, Number((cur + 0.05).toFixed(2)));
      } else if (service === 'volume_down') {
        const cur = typeof state.attributes.volume_level === 'number' ? state.attributes.volume_level : 0.35;
        state.attributes.volume_level = Math.max(0, Number((cur - 0.05).toFixed(2)));
      } else if (service === 'volume_mute') {
        state.attributes.is_volume_muted = Boolean(serviceData.is_volume_muted);
      } else if (service === 'media_seek' && typeof serviceData.seek_position === 'number') {
        q.elapsed = serviceData.seek_position;
        state.attributes.media_position = serviceData.seek_position;
        state.attributes.media_duration = 240;
      } else if (service === 'shuffle_set') {
        q.shuffle = Boolean(serviceData.shuffle);
        state.attributes.shuffle = q.shuffle;
      } else if (service === 'repeat_set' && typeof serviceData.repeat === 'string') {
        q.repeat = serviceData.repeat as 'off' | 'one' | 'all';
        state.attributes.repeat = q.repeat;
      } else if (service === 'select_source' && typeof serviceData.source === 'string') {
        state.attributes.source = serviceData.source;
        state.state = 'playing';
      } else if (service === 'join') {
        const group = Array.isArray(serviceData.group_members)
          ? (serviceData.group_members as string[])
          : [entityId];
        const all = [entityId, ...group.filter((id) => id !== entityId)];
        for (const memberId of all) {
          const member = this.states.get(memberId);
          if (member) member.attributes.group_members = [...all];
        }
      } else if (service === 'unjoin') {
        for (const [, member] of this.states) {
          const gm = member.attributes.group_members;
          if (Array.isArray(gm) && gm.includes(entityId)) {
            member.attributes.group_members = gm.filter((id) => id !== entityId);
          }
        }
        state.attributes.group_members = [entityId];
      }
      state.last_updated = nowIso;
      this.states.set(entityId, state);
      return { ok: true, state: structuredClone(state) };
    }

    if (domain === 'scene' || domain === 'script' || domain === 'automation') {
      if (entityId === 'scene.movie_time') {
        await this.callService('demo', 'light.living_room_main', 'light', 'turn_on', { brightness: 64 });
        await this.callService('demo', 'light.kitchen_main', 'light', 'turn_off');
      } else if (entityId === 'script.goodnight_house') {
        for (const [id, s] of this.states) {
          if (id.startsWith('light.') && s.state === 'on') {
            await this.callService('demo', id, 'light', 'turn_off');
          }
        }
      } else if (entityId === 'scene.morning_sunshine') {
        await this.callService('demo', 'light.kitchen_main', 'light', 'turn_on', { brightness: 240 });
        await this.callService('demo', 'light.living_room_main', 'light', 'turn_on', { brightness: 220 });
      }
      return { ok: true };
    }

    if (domain === 'remote') {
      const tvId = `media_player.${entityId.slice(entityId.indexOf('.') + 1)}`;
      const tv = this.states.get(tvId);
      if (tv) {
        tv.state = service === 'turn_off' ? 'off' : 'playing';
        tv.last_updated = nowIso;
      }
      return { ok: true };
    }

    if (domain === 'assist_satellite') {
      return { ok: true };
    }

    return { ok: true };
  }

  async cameraSnapshot(_entityId: string): Promise<{ bytes: Uint8Array; contentType: string }> {
    const p = join(DEMO_DIR, 'photo-1.jpg');
    return {
      bytes: new Uint8Array(readFileSync(p)),
      contentType: 'image/jpeg',
    };
  }

  async openCameraStream(_entityId: string): Promise<{ body: ReadableStream<Uint8Array>; contentType: string }> {
    const p = join(DEMO_DIR, 'photo-1.jpg');
    const jpg = new Uint8Array(readFileSync(p));
    const boundary = 'frame';
    const header = new TextEncoder().encode(
      `--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.byteLength}\r\n\r\n`,
    );
    const footer = new TextEncoder().encode('\r\n');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(header);
        controller.enqueue(jpg);
        controller.enqueue(footer);
        controller.close();
      },
    });
    return { body, contentType: `multipart/x-mixed-replace; boundary=${boundary}` };
  }

  async weatherForecasts(
    _entityId: string,
  ): Promise<HAForecastDay[]> {
    return demoWeatherForecastDays();
  }

  async musicPlayers(): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    for (const sonosId of Object.keys(MUSIC_ROOM_NAMES)) {
      map.set(sonosId, sonosId);
    }
    return map;
  }

  async callServiceWithResponse(
    domain: string,
    service: string,
    data: Record<string, unknown>,
  ): Promise<unknown> {
    if (domain === 'music_assistant' && service === 'get_queue') {
      const entityIds = Array.isArray(data.entity_id)
        ? (data.entity_id as string[])
        : typeof data.entity_id === 'string'
          ? [data.entity_id]
          : Object.keys(MUSIC_ROOM_NAMES);
      const resp: Record<string, unknown> = {};
      for (const room of entityIds) {
        const q = this.queues.get(room) ?? { trackIndex: 0, shuffle: false, repeat: 'off', elapsed: 34, generation: 1 };
        const current = DEMO_TRACKS[q.trackIndex]!;
        const next = DEMO_TRACKS[(q.trackIndex + 1) % DEMO_TRACKS.length]!;
        const curTitle = q.customTitle ?? current.title;
        const curArtist = q.customArtist ?? current.artist;
        const curUri = q.customUri ?? current.id;
        resp[room] = {
          queue_id: `demo_${room}`,
          active: true,
          name: MUSIC_ROOM_NAMES[room] ?? room,
          items: DEMO_TRACKS.length + q.generation,
          shuffle_enabled: q.shuffle,
          repeat_mode: q.repeat,
          current_index: q.trackIndex,
          elapsed_time: q.elapsed,
          current_item: {
            queue_item_id: `q_${q.generation}_${curUri}`,
            name: curTitle,
            duration: current.duration,
            media_item: {
              media_type: 'track',
              uri: curUri,
              name: curTitle,
              image: null,
              artists: [{ media_type: 'artist', uri: 'spotify:artist:1111111111111111111111', name: curArtist }],
              album: { media_type: 'album', uri: 'spotify:album:1111111111111111111111', name: current.album, image: null },
            },
          },
          next_item: {
            queue_item_id: `q_${q.generation}_next_${next.id}`,
            name: next.title,
            duration: next.duration,
            media_item: {
              media_type: 'track',
              uri: next.id,
              name: next.title,
              image: null,
              artists: [{ media_type: 'artist', uri: 'spotify:artist:1111111111111111111111', name: next.artist }],
              album: { media_type: 'album', uri: 'spotify:album:1111111111111111111111', name: next.album, image: null },
            },
          },
        };
      }
      return { service_response: resp };
    }
    return { service_response: {} };
  }

  async musicCommand(
    service: 'play_media' | 'transfer_queue',
    data: Record<string, unknown>,
  ): Promise<void> {
    if (service === 'play_media') {
      const targets = Array.isArray(data.entity_id)
        ? (data.entity_id as string[])
        : typeof data.entity_id === 'string'
          ? [data.entity_id]
          : [];
      const mediaId = typeof data.media_id === 'string' ? data.media_id : '';
      const playlist = DEMO_MUSIC_PLAYLISTS.find((p) => p.id === mediaId);
      const track = DEMO_TRACKS.find((t) => t.id === mediaId) ?? DEMO_TRACKS[0]!;
      const nowIso = new Date().toISOString();
      for (const room of targets) {
        const s = this.states.get(room);
        if (s) {
          s.state = 'playing';
          s.attributes.media_title = playlist ? playlist.title : track.title;
          s.attributes.media_artist = playlist ? playlist.subtitle : track.artist;
          s.last_updated = nowIso;
        }
      }
    }
  }

  async musicCatalogue(
    service: 'search' | 'get_library',
    data: Record<string, unknown>,
  ): Promise<unknown> {
    if (service === 'get_library') {
      return {
        service_response: {
          items: DEMO_MUSIC_PLAYLISTS.map((p) => ({
            uri: p.id,
            media_type: 'playlist',
            name: p.title,
            image: null,
            artists: [{ name: p.subtitle, uri: 'spotify:artist:1111111111111111111111' }],
          })),
        },
      };
    }
    const q = String(data.name ?? '').toLowerCase();
    const tracks = DEMO_TRACKS.filter(
      (t) => !q || t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q),
    ).map((t) => ({
      uri: t.id,
      media_type: 'track',
      name: t.title,
      image: null,
      artists: [{ name: t.artist, uri: 'spotify:artist:1111111111111111111111' }],
      album: { name: t.album, uri: 'spotify:album:1111111111111111111111' },
    }));
    const playlists = DEMO_MUSIC_PLAYLISTS.filter(
      (p) => !q || p.title.toLowerCase().includes(q) || p.subtitle.toLowerCase().includes(q),
    ).map((p) => ({
      uri: p.id,
      media_type: 'playlist',
      name: p.title,
      image: null,
      artists: [{ name: p.subtitle, uri: 'spotify:artist:1111111111111111111111' }],
    }));
    return {
      service_response: {
        tracks,
        artists: [
          {
            uri: 'spotify:artist:1111111111111111111111',
            media_type: 'artist',
            name: 'Warm Hearth Trio',
            image: null,
          },
        ],
        albums: [
          {
            uri: 'spotify:album:1111111111111111111111',
            media_type: 'album',
            name: 'Coffee & Sunlight',
            image: null,
            artists: [{ name: 'Warm Hearth Trio', uri: 'spotify:artist:1111111111111111111111' }],
          },
        ],
        playlists,
      },
    };
  }

  async artwork(_entityId: string): Promise<Response> {
    return demoImageResponse(join(DEMO_DIR, 'photo-3.jpg'));
  }
}

export function demoWeatherForecastDays(
  at = Date.now(),
): HAForecastDay[] {
  const today = dayOf(at, tz());
  const conditions = ['sunny', 'partlycloudy', 'sunny', 'cloudy', 'sunny'] as const;
  const highs = [72, 75, 74, 68, 71];
  const lows = [54, 56, 55, 51, 53];
  return conditions.map((condition, idx) => ({
    datetime: `${shiftDay(today, idx)}T12:00:00Z`,
    condition,
    temperature: highs[idx]!,
    templow: lows[idx]!,
  }));
}

let sharedDemoHA: InMemoryDemoHomeAssistant | null = null;

export function demoHomeAssistant(): HomeAssistantClient {
  if (!sharedDemoHA) sharedDemoHA = new InMemoryDemoHomeAssistant();
  return sharedDemoHA as unknown as HomeAssistantClient;
}

export function resetDemoState(): void {
  sharedDemoHA?.reset();
}

export function currentMapHomeAssistant(): HomeAssistantClient | undefined {
  return rawCurrentHomeAssistant() ?? (isMapDemo() ? demoHomeAssistant() : undefined);
}

export async function sharedMapHomeAssistant(): Promise<HomeAssistantClient | undefined> {
  if (isMapDemo()) return demoHomeAssistant();
  return await rawSharedHomeAssistant().catch(() => rawCurrentHomeAssistant());
}

export function currentMusicHomeAssistant(): HomeAssistantClient | undefined {
  if (isMusicDemo()) return demoHomeAssistant();
  return rawCurrentHomeAssistant();
}

export async function sharedMusicHomeAssistant(): Promise<HomeAssistantClient | undefined> {
  if (isMusicDemo()) return demoHomeAssistant();
  return await rawSharedHomeAssistant().catch(() => rawCurrentHomeAssistant());
}

// ---------------------------------------------------------------------------
// In-memory placed Map entities & spells when `map_entities` / `map_spells` are empty in SQLite
// ---------------------------------------------------------------------------

export type DemoMapEntityRow = {
  entity_id: string;
  room: string | null;
  floor: number | null;
  x: number | null;
  y: number | null;
  kind: 'light' | 'switch' | 'media' | 'camera' | 'door' | 'motion' | 'temp';
  display_name: string;
  hidden: number;
  placed_by: string | null;
  updated_at: string;
  hero: number;
  room_x: number | null;
  room_y: number | null;
  named_by: string | null;
  drive_by: 'adults' | 'all';
};

export type DemoMapSpellRow = {
  id: number;
  entity_id: string;
  display_name: string;
  glyph: string;
  sort: number;
  cast_by: 'adults' | 'all';
  zone: string | null;
};

const DEMO_SPELLS: readonly DemoMapSpellRow[] = [
  {
    id: 1,
    entity_id: 'scene.movie_time',
    display_name: 'Movie Time',
    glyph: '🎬',
    sort: 1,
    cast_by: 'all',
    zone: 'living',
  },
  {
    id: 2,
    entity_id: 'script.goodnight_house',
    display_name: 'Goodnight House',
    glyph: '🌙',
    sort: 2,
    cast_by: 'all',
    zone: null,
  },
  {
    id: 3,
    entity_id: 'scene.morning_sunshine',
    display_name: 'Morning Sunshine',
    glyph: '☀️',
    sort: 3,
    cast_by: 'all',
    zone: null,
  },
];

let cachedDemoEntities: DemoMapEntityRow[] | null = null;

export function demoMapEntities(visibleOnly = false): DemoMapEntityRow[] {
  if (!cachedDemoEntities) {
    const client = demoHomeAssistant();
    const states = client.getStates();
    const areas = mapSeedAreas();
    const areaByEntity = new Map<string, string>();
    const norm = (v: string) =>
      v.trim().toLowerCase().replaceAll(/[^a-z0-9]+/g, '_').replaceAll(/^_+|_+$/g, '');
    const AREA_TO_ROOM: Record<string, string> = {
      kitchen: 'kitchen',
      living_room: 'living',
      dining_room: 'dining',
      entry: 'entry',
      study: 'study',
      pantry: 'pantry',
      guest_bathroom: 'guest-bath',
      front_porch: 'porch',
      garage: 'garage',
      stairs: 'stairs1',
      upstairs_hall: 'hallway',
      primary_bedroom: 'master',
      primary_bath: 'master-bath',
      kids_room_1: 'kids-1',
      kids_room_2: 'kids-2',
      family_bath: 'bath',
      laundry: 'laundry',
      playroom: 'playroom',
    };
    for (const [areaName, ids] of Object.entries(areas)) {
      const roomId = AREA_TO_ROOM[norm(areaName)];
      if (roomId) {
        for (const id of ids) areaByEntity.set(id, roomId);
      }
    }
    const explicitPlacements = new Map<string, readonly [string, 1 | 2, number, number]>();
    for (const [id, room, floor, x, y] of WALL_EXPANSION_PLACEMENTS) {
      explicitPlacements.set(id, [room, floor, x, y]);
    }

    const rows: DemoMapEntityRow[] = [];
    const perRoomIdx = new Map<string, number>();
    for (const state of states) {
      const kind = deriveMapKind(state);
      if (!kind) continue;
      const exp = explicitPlacements.get(state.entity_id);
      const roomId = exp?.[0] ?? areaByEntity.get(state.entity_id) ?? null;
      const room = roomId ? ROOM_BY_ID.get(roomId) : undefined;
      let x: number | null = exp?.[2] ?? null;
      let y: number | null = exp?.[3] ?? null;
      if (room && (x === null || y === null)) {
        const idx = perRoomIdx.get(room.id) ?? 0;
        perRoomIdx.set(room.id, idx + 1);
        const offsetX = ((idx % 3) - 1) * 4.5;
        const offsetY = (Math.floor(idx / 3) - 0.5) * 4.5;
        x = Number((room.cx + offsetX).toFixed(1));
        y = Number((room.cy + offsetY).toFixed(1));
      }
      rows.push({
        entity_id: state.entity_id,
        room: room?.id ?? null,
        floor: room?.floor ?? null,
        x,
        y,
        kind,
        display_name: houseDisplayName(state),
        hidden: 0,
        placed_by: null,
        updated_at: '2026-11-01T12:00:00.000Z',
        hero: kind === 'light' || kind === 'media' ? 1 : 0,
        room_x: null,
        room_y: null,
        named_by: null,
        drive_by: 'all',
      });
    }
    cachedDemoEntities = rows.sort(
      (a, b) =>
        (a.floor ?? 9) - (b.floor ?? 9)
        || (a.room ?? '').localeCompare(b.room ?? '')
        || a.display_name.localeCompare(b.display_name)
        || a.entity_id.localeCompare(b.entity_id),
    );
  }
  return visibleOnly
    ? cachedDemoEntities.filter((r) => r.hidden === 0 && r.room !== null && r.floor !== null && r.x !== null && r.y !== null)
    : [...cachedDemoEntities];
}

export function demoMapSpells(): DemoMapSpellRow[] {
  return [...DEMO_SPELLS];
}
