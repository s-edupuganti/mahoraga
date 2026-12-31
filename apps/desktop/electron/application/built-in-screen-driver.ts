import {
  NOTHING_KNOWN,
  type BuiltInPermission,
  type BuiltInPermissions,
  type BuiltInPermissionsSource,
} from "../../contracts/built-in-permissions";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Whether the screen driver inside Mahoraga (#502) uses the screen for the agent. Only the exact
 * word says so; without it, or with any other, it is the Freefall app.
 */
export function usesBuiltInScreenDriver(env: Env): boolean {
  return env.MAHORAGA_SCREEN_DRIVER === "builtin";
}

/** Until #502 connects the helper that holds the permissions. */
export const notConnected: BuiltInPermissionsSource = {
  readScreenPermissions: () => Promise.resolve(NOTHING_KNOWN),
  askFor: () => Promise.reject(new Error("Mahoraga’s screen helper is not connected.")),
  openSettingsFor: () => Promise.reject(new Error("Mahoraga’s screen helper is not connected.")),
};

/** Knows only what a test tells it, and notes what it would have done. */
export interface StandInPermissions extends BuiltInPermissionsSource {
  answer: BuiltInPermissions;
  readonly did: string[];
}

/**
 * The only way to the helper. A run that a test starts or drives gets the stand-in, so it cannot
 * read this Mac's permissions, make macOS ask, or open System Settings.
 */
export function builtInPermissionsFor(options: {
  readonly env: Env;
  /** Playwright starts every app this way, also where a test leaves the test mode out. */
  readonly debugged: boolean;
  readonly helper: BuiltInPermissionsSource;
}): BuiltInPermissionsSource {
  const { env, debugged, helper } = options;
  if (!usesBuiltInScreenDriver(env)) return notConnected;
  return isAutomatedRun(env, debugged) ? standIn() : helper;
}

export function isAutomatedRun(env: Env, debugged: boolean): boolean {
  return env.PI_APP_TEST_MODE !== undefined || env.PI_APP_TEST_LANE !== undefined || debugged;
}

function standIn(): StandInPermissions {
  const source: StandInPermissions = {
    answer: NOTHING_KNOWN,
    did: [],
    readScreenPermissions: () => Promise.resolve(source.answer),
    askFor: async (which: BuiltInPermission) => void source.did.push(`ask ${which}`),
    openSettingsFor: async (which: BuiltInPermission) => void source.did.push(`open ${which}`),
  };
  return source;
}
