import {
  NOTHING_KNOWN,
  type BuiltInPermission,
  type BuiltInPermissions,
  type BuiltInPermissionsSource,
} from "../../contracts/built-in-permissions";

type Env = Readonly<Record<string, string | undefined>>;

/** What uses the screen for the agent in this run, and why it is that one. */
export type ScreenDriverChoice =
  | { readonly driver: "built-in"; readonly because: "asked-for" | "default" }
  | {
      readonly driver: "freefall";
      readonly because: "asked-for" | "other-system" | "older-macos";
    };

/**
 * The only place that chooses between the driver inside Mahoraga and the Freefall app. Everything
 * else follows its answer, so one variable leads back to Freefall (docs/using-mahoraga.md).
 */
export function chooseScreenDriver(options: {
  /** `MAHORAGA_SCREEN_DRIVER`. Only the two exact words ask for something. */
  readonly asked: string | undefined;
  /** As in `darwin-arm64`, the only one that the helper is built for. */
  readonly system: string;
  readonly macOS: string;
  /** The oldest macOS the helper is for. Undefined when nothing says so. */
  readonly helperNeeds: string | undefined;
}): ScreenDriverChoice {
  const { asked, system, macOS, helperNeeds } = options;
  if (asked === "builtin") return { driver: "built-in", because: "asked-for" };
  if (asked === "freefall") return { driver: "freefall", because: "asked-for" };
  if (system !== "darwin-arm64") return { driver: "freefall", because: "other-system" };
  if (helperNeeds !== undefined && isOlder(macOS, helperNeeds)) {
    return { driver: "freefall", because: "older-macos" };
  }
  return { driver: "built-in", because: "default" };
}

/** Whether one version of macOS comes before another. */
export function isOlder(version: string, than: string): boolean {
  return version.localeCompare(than, "en", { numeric: true }) < 0;
}

/** With Freefall nobody asks for these permissions, and nothing may reach the helper. */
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
  readonly driver: ScreenDriverChoice["driver"];
  readonly automated: boolean;
  readonly helper: BuiltInPermissionsSource;
}): BuiltInPermissionsSource {
  const { driver, automated, helper } = options;
  if (driver === "freefall") return notConnected;
  return automated ? standIn() : helper;
}

/** `debugged`: Playwright starts every app this way, also where a test leaves the test mode out. */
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
