import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { parse } from "yaml";

interface Fuses {
  readonly wantedFuses: (platform: string) => Readonly<Record<string, boolean>>;
  readonly assertFuses: (app: string, platform: string) => Promise<void>;
}
const loadFuses = async () => (await import("../../scripts/electron-fuses.mjs")) as Fuses;

// The marker in front of the switches in every Electron binary, then the version and their number.
const MARKER = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";
const AS_SHIPPED = "00001100";

test("the package is built with the switches that are checked in it", async () => {
  const { wantedFuses } = await loadFuses();
  const config = parse(
    await readFile(resolve(__dirname, "../../electron-builder.yml"), "utf8"),
  ) as { readonly electronFuses: Readonly<Record<string, boolean>> };
  const configured = Object.entries(config.electronFuses).map(([name, on]) => [
    name[0]!.toUpperCase() + name.slice(1),
    on,
  ]);
  expect(Object.fromEntries(configured)).toEqual(wantedFuses("darwin"));
  expect(wantedFuses("linux")).toEqual(wantedFuses("darwin"));
  expect(wantedFuses("win32")).toEqual({ ...wantedFuses("darwin"), RunAsNode: true });
});

test("the check names each switch of a package that is wrong", async () => {
  const { assertFuses } = await loadFuses();
  const folder = await mkdtemp(join(tmpdir(), "electron-fuses-"));
  try {
    const check = async (states: string, platform = "darwin") => {
      const app = join(folder, "electron");
      await writeFile(app, `code ${MARKER}\x01${String.fromCharCode(states.length)}${states} code`);
      return assertFuses(app, platform).then(
        () => [],
        (error: Error) => error.message.split("\n").slice(1),
      );
    };
    expect(await check(AS_SHIPPED)).toEqual([]);
    expect(await check("10110001")).toEqual([
      "RunAsNode is on and must be off",
      "EnableNodeOptionsEnvironmentVariable is on and must be off",
      "EnableNodeCliInspectArguments is on and must be off",
      "EnableEmbeddedAsarIntegrityValidation is off and must be on",
      "OnlyLoadAppFromAsar is off and must be on",
    ]);
    expect(await check("00001")).toEqual(["OnlyLoadAppFromAsar is missing and must be on"]);
    expect(await check(AS_SHIPPED, "win32")).toEqual(["RunAsNode is off and must be on"]);
    expect(await check("10001100", "win32")).toEqual([]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
