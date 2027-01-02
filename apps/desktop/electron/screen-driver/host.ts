import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  NOTHING_KNOWN,
  type BuiltInPermission,
  type BuiltInPermissions,
  type BuiltInPermissionsSource,
} from "../../contracts/built-in-permissions";

export interface BuiltInScreenMcp {
  readonly command: string;
  readonly args: readonly string[];
}

/** `ready`: nothing is known that speaks against starting it. Only `check` asks the helper. */
export type BuiltInScreenState =
  | { readonly status: "stopped" }
  | { readonly status: "not-installed" }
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

export function builtInScreenHelperPath(options: {
  readonly packaged: boolean;
  readonly automated: boolean;
  readonly resourcesPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): string | undefined {
  const { packaged, automated, resourcesPath, env } = options;
  const named = env.MAHORAGA_SCREEN_HELPER_PATH?.trim() || undefined;
  if (!packaged) return named;
  const own = path.join(
    resourcesPath,
    "..",
    "Helpers",
    "Mahoraga Screen.app",
    "Contents",
    "MacOS",
    "mahoraga-screen",
  );
  if (!automated) return own;
  return named !== undefined && path.resolve(named) === own ? own : undefined;
}

/** The oldest macOS the helper is for, if its Info.plist says so. */
function oldestMacOS(helperPath: string): string | undefined {
  try {
    const plist = readFileSync(path.join(path.dirname(helperPath), "..", "Info.plist"), "utf8");
    return /<key>LSMinimumSystemVersion<\/key>\s*<string>([\d.]+)<\/string>/.exec(plist)?.[1];
  } catch {
    return undefined;
  }
}

const isOlder = (version: string, than: string) =>
  version.localeCompare(than, "en", { numeric: true }) < 0;

export function createBuiltInScreenDriver(options: {
  readonly helperPath: string | undefined;
  readonly macOS: string;
  readonly permissions: Pick<BuiltInPermissionsSource, "readScreenPermissions">;
}): BuiltInScreenDriver {
  const { helperPath: command = "", macOS, permissions } = options;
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
    for (const listener of listeners) {
      try {
        listener(next);
      } catch {
        // A thread can fail to register its tools. Its error can name a private extension.
        console.error("[screen-driver] a listener failed to handle the state", next.status);
      }
    }
  };
  const isStopped = () => current.status === "stopped";
  /** What is known without the helper. On an older macOS it refuses, but cannot say that as the reason. */
  const problem = (): BuiltInScreenState | undefined => {
    if (!existsSync(command)) return { status: "not-installed" };
    const needs = oldestMacOS(command);
    return needs && isOlder(macOS, needs) ? { status: "macos-too-old", needs } : undefined;
  };
  const start = () => {
    generation += 1;
    set(problem() ?? { status: "ready", generation, mcp: { command, args: ["mcp"] } });
  };
  const learn = (seen: BuiltInPermissions) => {
    if (seen.problem === "refused") return set({ status: "refused" });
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
        answered = check;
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

/** Setup reads the same state, and has its own words for each problem. */
export function permissionsForSetup(
  driver: Pick<BuiltInScreenDriver, "state" | "check">,
  source: BuiltInPermissionsSource,
): BuiltInPermissionsSource {
  return {
    async readScreenPermissions() {
      const seen = await driver.check();
      const state = driver.state();
      if (state.status === "not-installed") return { ...NOTHING_KNOWN, problem: "missing" };
      if (state.status === "macos-too-old") {
        return { ...NOTHING_KNOWN, problem: "macos-too-old", needs: state.needs };
      }
      return seen;
    },
    askFor: (which) => source.askFor(which),
    openSettingsFor: (which) => source.openSettingsFor(which),
  };
}
