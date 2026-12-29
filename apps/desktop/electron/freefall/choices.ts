/** Freefall's own settings, which it reads when it opens. Setup writes them so nobody has to open it. */
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ScreenSetupMode } from "../../contracts/setup";
import { hasLocalModel } from "./local-model";

const execFileAsync = promisify(execFile);
const DEFAULTS = "/usr/bin/defaults";

/**
 * A model on this Mac, which Freefall needs only for whole tasks of its own. With it Freefall also
 * keeps its safety check and speech here, so it sends nothing to a company and needs no key.
 */
const LOCAL_MODEL = { provider: "Local", model: "qwen3-vl:4b-instruct" };
/** Freefall never acts with this one. */
const PRACTICE_PROVIDER = "Demo";

export interface FreefallChoices {
  /** Whether Freefall's own first run is over, so opening it shows no welcome or question. */
  made(): Promise<boolean>;
  /** Saves a mode the person agreed to. A real model they gave Freefall before stays. */
  save(mode: ScreenSetupMode): Promise<void>;
  /** Whether Freefall can do whole tasks of its own. On "Local" that takes a model on this Mac. */
  runsTasks(): Promise<boolean>;
}

export function createFreefallChoices(home: string): FreefallChoices {
  // `defaults` ignores a path that goes through a symbolic link.
  const domain = () => path.join(realpathSync(home), "Library", "Preferences", "ai.freefall.app");
  const read = async (key: string): Promise<string | undefined> => {
    try {
      return (await execFileAsync(DEFAULTS, ["read", domain(), key])).stdout.trim();
    } catch {
      return undefined;
    }
  };
  const write = async (key: string, ...value: string[]): Promise<void> => {
    await execFileAsync(DEFAULTS, ["write", domain(), key, ...value]);
  };
  const agreed = async () =>
    (await read("disclosureRecipients")) !== undefined ||
    (await read("disclosureAccepted")) === "1";
  const made = async () => (await read("onboarded")) === "1" && (await agreed());
  return {
    made,
    save: async (mode) => {
      if (!(await made()) || (await read("provider")) === PRACTICE_PROVIDER) {
        await write("provider", LOCAL_MODEL.provider);
        await write("model", LOCAL_MODEL.model);
        await write("providerPickedForMe", "-bool", "false");
        // Nobody receives anything, so the list of agreed companies is empty.
        if (!(await agreed())) await write("disclosureRecipients", "-array");
        await write("onboarded", "-bool", "true");
      }
      if (mode === "drive") await write("driveConsent", "-bool", "true");
      await write("mode", mode);
      // From 0.4.0, Freefall ignores the mode until this is true, and may start in Drive instead.
      await write("modeChosen", "-bool", "true");
    },
    runsTasks: async () =>
      (await read("provider")) !== LOCAL_MODEL.provider ||
      hasLocalModel(home, (await read("model")) || LOCAL_MODEL.model),
  };
}
