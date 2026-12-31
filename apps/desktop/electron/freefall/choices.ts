/** Freefall's own settings, which it reads when it opens. Setup writes them so nobody has to open it. */
import { execFile, type ChildProcess, type ExecFileException } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { ScreenSetupMode } from "../../contracts/setup";
import { hasLocalModel } from "./local-model";

const DEFAULTS = "/usr/bin/defaults";
/** It answers in about 10 ms, from memory or a small file. */
const DEFAULTS_LIMIT_MS = 10_000;

/**
 * A model on this Mac, which Freefall needs only for whole tasks of its own. With it Freefall also
 * keeps its safety check and speech here, so it sends nothing to a company and needs no key.
 */
const LOCAL_MODEL = { provider: "Local", model: "qwen3-vl:4b-instruct" };
/** Freefall never acts with this one. */
const PRACTICE_PROVIDER = "Demo";

/** macOS was asked, and did not answer before the limit. What was asked may still happen. */
export class NoAnswer extends Error {
  constructor() {
    super("macOS did not answer in time");
  }
}

/** The last program of each kind, until it has really ended. */
const last = new Map<string, Promise<void>>();

/**
 * Runs one of macOS's own small programs and gives what it wrote. At the limit it is killed, and
 * nothing it does later counts. Only one of a kind runs at a time, so one that cannot even be
 * killed is never joined by more. Waiting for it counts towards the limit.
 */
export function runHelper(file: string, args: readonly string[], limitMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess | undefined;
    let over = false;
    const timer = setTimeout(() => {
      over = true;
      child?.kill("SIGKILL");
      reject(child ? new NoAnswer() : new Error("macOS is still busy with an earlier request"));
    }, limitMs);
    const fail = (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    };
    const start = () =>
      new Promise<void>((ended) => {
        if (over) return ended();
        child = execFile(file, [...args], (error, stdout) => {
          if (error) return fail(error);
          clearTimeout(timer);
          resolve(stdout);
        });
        child.once("exit", () => ended());
        child.once("error", () => ended());
      });
    last.set(file, (last.get(file) ?? Promise.resolve()).then(start).catch(fail));
  });
}

export interface FreefallChoices {
  /**
   * Whether Freefall's own first run is over, so opening it shows no welcome or question. Rejects
   * when macOS does not say.
   */
  made(): Promise<boolean>;
  /**
   * Saves a mode the person agreed to. A real model they gave Freefall before stays. Rejects unless
   * macOS confirms every part.
   */
  save(mode: ScreenSetupMode): Promise<void>;
  /**
   * Whether Freefall can do whole tasks of its own. On "Local" that takes a model on this Mac. No
   * when macOS does not say.
   */
  runsTasks(): Promise<boolean>;
}

export function createFreefallChoices(home: string, run = runHelper): FreefallChoices {
  // `defaults` ignores a path that goes through a symbolic link.
  const domain = () => path.join(realpathSync(home), "Library", "Preferences", "ai.freefall.app");
  const read = async (key: string): Promise<string | undefined> => {
    try {
      return (await run(DEFAULTS, ["read", domain(), key], DEFAULTS_LIMIT_MS)).trim();
    } catch (error) {
      const { code } = error as ExecFileException;
      // It ends with 1 when nothing is saved, and only a Mac has it. Anything else is no answer:
      // taken for "nothing", the person's own model would be written over.
      if (code === 1 || code === "ENOENT") return undefined;
      throw error;
    }
  };
  const write = async (key: string, ...value: string[]): Promise<void> => {
    await run(DEFAULTS, ["write", domain(), key, ...value], DEFAULTS_LIMIT_MS);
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
    runsTasks: async () => {
      try {
        return (
          (await read("provider")) !== LOCAL_MODEL.provider ||
          (await hasLocalModel(home, (await read("model")) || LOCAL_MODEL.model))
        );
      } catch {
        return false;
      }
    },
  };
}
