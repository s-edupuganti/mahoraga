import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  NOTHING_KNOWN,
  type BuiltInPermission,
  type BuiltInPermissions,
  type BuiltInPermissionsSource,
} from "../../contracts/built-in-permissions";
import { isOlder } from "../application/built-in-screen-driver";

export interface BuiltInScreenMcp {
  readonly command: string;
  readonly args: readonly string[];
}

/** `ready`: nothing is known that speaks against starting it. Only `check` asks the helper. */
export type BuiltInScreenState =
  | { readonly status: "stopped" }
  | { readonly status: "not-installed"; readonly fromSource?: true }
  | { readonly status: "macos-too-old"; readonly needs: string }
  | { readonly status: "refused" }
  | { readonly status: "needs-permission"; readonly missing: readonly BuiltInPermission[] }
  | { readonly status: "ready"; readonly generation: number; readonly mcp: BuiltInScreenMcp };

export interface BuiltInScreenDriver {
  state(): BuiltInScreenState;
  subscribe(listener: (state: BuiltInScreenState) => void): () => void;
  start(): void;
  /** Asks the helper what is so now, and gives the threads a new driver if a permission changed. */
  check(): Promise<BuiltInPermissions>;
  stop(): void;
}

const PERMISSIONS = ["screenRecording", "appControl"] as const;
const PERMISSION_NAMES: Record<BuiltInPermission, string> = {
  screenRecording: "“Screen Recording”",
  appControl: "“App control”",
};

/** What is wrong and what to do, for the person. Nothing while it is ready. */
export function whyNotReady(state: BuiltInScreenState): string | undefined {
  switch (state.status) {
    case "not-installed":
      if (state.fromSource) {
        return "The screen driver is not built yet, and this Mahoraga runs from source. Run “node apps/desktop/scripts/build-screen-helper.mjs --from-source” in its folder once, then start Mahoraga again.";
      }
      return "The screen driver is missing from this copy of Mahoraga. Install Mahoraga again.";
    case "macos-too-old":
      return `The screen driver needs macOS ${state.needs} or later. Update macOS in System Settings.`;
    case "refused":
      return "The screen driver did not start: it cannot confirm that Mahoraga is unchanged. Quit and reopen Mahoraga. If that does not help, install it again.";
    case "needs-permission":
      return `Mahoraga cannot use the screen: macOS has not allowed ${state.missing.map((which) => PERMISSION_NAMES[which]).join(" and ")}. Allow it in setup: Settings, General, “Open setup”.`;
    default:
      return undefined;
  }
}

const HELPER_APP = "Mahoraga Screen.app";
const HELPER_PROGRAM = path.join("Contents", "MacOS", "mahoraga-screen");

interface HelperPlace {
  readonly packaged: boolean;
  /** Of the packed app. */
  readonly resourcesPath: string;
  /** `apps/desktop` of the checkout, for a run from source. */
  readonly sourceFolder: string;
}

const packedHelper = ({ resourcesPath }: HelperPlace) =>
  path.join(resourcesPath, "..", "Helpers", HELPER_APP);

export function builtInScreenHelperPath(
  options: HelperPlace & {
    readonly automated: boolean;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
): string | undefined {
  const { packaged, automated, sourceFolder, env } = options;
  const named = env.MAHORAGA_SCREEN_HELPER_PATH?.trim() || undefined;
  if (!packaged) {
    // The place where build-screen-helper.mjs puts the one for a run from source.
    const built = path.join(sourceFolder, "build", "native", "from-source", HELPER_APP);
    return named ?? (automated ? undefined : path.join(built, HELPER_PROGRAM));
  }
  const own = path.join(packedHelper(options), HELPER_PROGRAM);
  if (!automated) return own;
  return named !== undefined && path.resolve(named) === own ? own : undefined;
}

/**
 * The oldest macOS the helper of this app is for. Also where a run gets no helper, or none is built
 * yet: this only reads the Info.plist that every helper gets.
 */
export function helperNeedsMacOS(place: HelperPlace): string | undefined {
  return oldestMacOS(
    place.packaged
      ? path.join(packedHelper(place), "Contents", "Info.plist")
      : path.join(place.sourceFolder, "resources", "screen-helper.Info.plist"),
  );
}

function oldestMacOS(infoPlist: string): string | undefined {
  try {
    const plist = readFileSync(infoPlist, "utf8");
    return /<key>LSMinimumSystemVersion<\/key>\s*<string>([\d.]+)<\/string>/.exec(plist)?.[1];
  } catch {
    return undefined;
  }
}

export function createBuiltInScreenDriver(options: {
  readonly helperPath: string | undefined;
  readonly macOS: string;
  /** Then a missing helper is one that was not built yet. */
  readonly fromSource?: boolean;
  readonly permissions: Pick<BuiltInPermissionsSource, "readScreenPermissions">;
}): BuiltInScreenDriver {
  const { helperPath: command = "", macOS, fromSource, permissions } = options;
  const listeners = new Set<(state: BuiltInScreenState) => void>();
  /** What macOS last said about each. */
  const known: Partial<Record<BuiltInPermission, string>> = {};
  let current: BuiltInScreenState = { status: "stopped" };
  let generation = 0;
  let asked = 0;
  let answered = 0;

  const set = (next: BuiltInScreenState) => {
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    current = next;
    for (const listener of listeners) listener(next);
  };
  const isStopped = () => current.status === "stopped";
  /** What is known without the helper. On an older macOS it refuses, but cannot say that as the reason. */
  const problem = (): BuiltInScreenState | undefined => {
    if (!existsSync(command)) {
      return { status: "not-installed", ...(fromSource ? { fromSource } : {}) };
    }
    const needs = oldestMacOS(path.join(path.dirname(command), "..", "Info.plist"));
    return needs && isOlder(macOS, needs) ? { status: "macos-too-old", needs } : undefined;
  };
  const start = () => {
    generation += 1;
    set(problem() ?? { status: "ready", generation, mcp: { command, args: ["mcp"] } });
  };
  const learn = (seen: BuiltInPermissions) => {
    if (seen.refused !== undefined) return set({ status: "refused" });
    // No answer is no news. Only what was seen without asking can have ended since.
    const seenByItself = current.status === "not-installed" || current.status === "macos-too-old";
    if (!seenByItself && PERMISSIONS.every((which) => seen[which] === "unknown")) return;
    let changed = false;
    for (const which of PERMISSIONS) {
      const said = seen[which];
      if (said === "unknown") continue;
      changed ||= known[which] !== undefined && known[which] !== said;
      known[which] = said;
    }
    const missing = PERMISSIONS.filter(
      (which) => known[which] === "off" || known[which] === "none",
    );
    if (missing.length > 0) set({ status: "needs-permission", missing });
    else if (changed || current.status !== "ready") start();
  };

  return {
    state: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start,
    async check() {
      if (isStopped()) return NOTHING_KNOWN;
      const check = (asked += 1);
      const found = problem();
      if (found) {
        set(found);
        return NOTHING_KNOWN;
      }
      const seen = await permissions.readScreenPermissions().catch(() => NOTHING_KNOWN);
      // What a later check has learned stands, and a driver that was stopped meanwhile stays so.
      if (check < answered || isStopped()) return seen;
      answered = check;
      learn(seen);
      return seen;
    },
    stop() {
      set({ status: "stopped" });
    },
  };
}

/** Setup reads the same state. What its rows cannot say comes as the error of the read. */
export function permissionsForSetup(
  driver: Pick<BuiltInScreenDriver, "state" | "check">,
  source: BuiltInPermissionsSource,
): BuiltInPermissionsSource {
  return {
    async readScreenPermissions() {
      const seen = await driver.check();
      const state = driver.state();
      if (state.status === "not-installed" || state.status === "macos-too-old") {
        throw new Error(whyNotReady(state));
      }
      return seen;
    },
    askFor: (which) => source.askFor(which),
    openSettingsFor: (which) => source.openSettingsFor(which),
  };
}
