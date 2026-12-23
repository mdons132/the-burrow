/**
 * APPLE CALENDAR, the family feed's other home: its settings.
 *
 * iCloud has no OAuth client to mint for a self-hosted app. It speaks CalDAV
 * (RFC 4791) to an Apple Account address and an APP-SPECIFIC PASSWORD, which
 * the owner makes at account.apple.com and can revoke there on its own.
 *
 * As with Google, credentials live in the environment and nowhere else. They
 * never reach the database, the export, a log line or a payload. When any of
 * the three settings is present the family feed is Apple's; Google's family
 * settings are then not read. The work feed is Google's either way.
 */

export const APPLE_SERVER = 'https://caldav.icloud.com';

/** The settings that say "the family calendar is Apple's". */
export const APPLE_ENV = ['BURROW_CAL_APPLE_ID', 'BURROW_CAL_APPLE_PASSWORD', 'BURROW_CAL_APPLE_CALENDAR'] as const;

export type AppleConfig = {
  appleId: string;
  password: string;
  /** The calendar's name as the Calendar app shows it, or its path on the server (what the setup tool writes). */
  calendar: string;
  /** iCloud, unless a test or another CalDAV server is named. */
  server: string;
};

export type AppleEnv = Record<string, string | undefined>;

const value = (env: AppleEnv, name: string) => env[name]?.trim() || null;

/** True when any Apple setting is present, complete or not. */
export function appleChosen(env: AppleEnv = process.env): boolean {
  return APPLE_ENV.some((name) => value(env, name) !== null);
}

/** The whole configuration, or null when a setting is missing. */
export function appleConfig(env: AppleEnv = process.env): AppleConfig | null {
  const [appleId, password, calendar] = APPLE_ENV.map((name) => value(env, name));
  if (!appleId || !password || !calendar) return null;
  return { appleId, password, calendar, server: value(env, 'BURROW_CAL_APPLE_SERVER') ?? APPLE_SERVER };
}

/** Which settings are still missing, by name only. */
export function missingAppleSettings(env: AppleEnv = process.env): string[] {
  return APPLE_ENV.filter((name) => value(env, name) === null);
}

/** Whose calendar the family feed is, for the words a person reads. */
export function familyService(): 'Apple' | 'Google' {
  return appleChosen() ? 'Apple' : 'Google';
}
