import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { createFreefallChoices } from "../../electron/freefall/choices";

const run = promisify(execFile);
test.skip(process.platform !== "darwin", "Freefall's settings are macOS preferences");

let home: string;
test.beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "fc-"));
  await mkdir(join(home, "Library", "Preferences"), { recursive: true });
});
test.afterEach(() => rm(home, { recursive: true, force: true }));

const plist = () => join(home, "Library", "Preferences", "ai.freefall.app.plist");
async function saved(): Promise<Record<string, unknown>> {
  await readFile(plist());
  const { stdout } = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist()]);
  return JSON.parse(stdout) as Record<string, unknown>;
}
const given = (values: Record<string, unknown>) =>
  run("/usr/bin/python3", [
    "-c",
    "import json,plistlib,sys; plistlib.dump(json.loads(sys.argv[2]), open(sys.argv[1],'wb'))",
    plist(),
    JSON.stringify(values),
  ]);

test("a new Freefall gets a mode, a model on this Mac and nobody to send to", async () => {
  const choices = createFreefallChoices(home);
  expect(await choices.made()).toBe(false);
  await choices.save("drive");
  await expect.poll(saved).toEqual({
    provider: "Local",
    model: "qwen3-vl:4b-instruct",
    providerPickedForMe: false,
    disclosureRecipients: [],
    onboarded: true,
    driveConsent: true,
    mode: "drive",
  });
  expect(await choices.made()).toBe(true);
});

test("Background never allows Drive", async () => {
  await createFreefallChoices(home).save("background");
  await expect.poll(saved).toMatchObject({ mode: "background" });
  expect(await saved()).not.toHaveProperty("driveConsent");
});

test("a Freefall with a real model keeps it and what was agreed", async () => {
  const before = {
    onboarded: true,
    provider: "OpenAI",
    model: "gpt-6-luna",
    disclosureRecipients: ["OpenAI"],
    mode: "background",
  };
  await given(before);
  const choices = createFreefallChoices(home);
  expect(await choices.made()).toBe(true);
  await choices.save("drive");
  await expect.poll(saved).toEqual({ ...before, driveConsent: true, mode: "drive" });
});

test("one that can only practise gets a model with which it can act", async () => {
  await given({ onboarded: true, provider: "Demo", model: "demo", disclosureAccepted: true });
  await createFreefallChoices(home).save("drive");
  await expect.poll(saved).toMatchObject({ provider: "Local", mode: "drive" });
});

test("a first run left half way is not over", async () => {
  await given({ provider: "OpenAI", model: "gpt-6-luna", onboarded: true });
  expect(await createFreefallChoices(home).made()).toBe(false);
});
