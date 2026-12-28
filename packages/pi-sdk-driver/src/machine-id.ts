import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const IOREG_TIMEOUT_MS = 2_000;

export interface MachineIdSources {
  readonly platform: NodeJS.Platform;
  readonly runIoreg: () => Promise<string>;
  readonly readMachineIdFile: () => Promise<string>;
}

const systemSources: MachineIdSources = {
  platform: process.platform,
  runIoreg: async () =>
    (
      await promisify(execFile)("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        timeout: IOREG_TIMEOUT_MS,
      })
    ).stdout,
  readMachineIdFile: () => readFile("/etc/machine-id", "utf8"),
};

export async function readMachineId(sources: MachineIdSources): Promise<string | undefined> {
  let raw: string | undefined;
  try {
    if (sources.platform === "darwin") {
      raw = /"IOPlatformUUID" = "([^"]+)"/.exec(await sources.runIoreg())?.[1];
    } else if (sources.platform === "linux") {
      raw = (await sources.readMachineIdFile()).trim();
    }
  } catch {
    return undefined;
  }
  return raw ? createHash("sha256").update(raw).digest("hex") : undefined;
}

let machineId: Promise<string | undefined> | undefined;

export function currentMachineId(): Promise<string | undefined> {
  return (machineId ??= readMachineId(systemSources));
}
