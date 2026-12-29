import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
    modeChosen: true,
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
  await expect.poll(saved).toEqual({
    ...before,
    driveConsent: true,
    mode: "drive",
    modeChosen: true,
  });
});

// From 0.4.0, Freefall ignores the saved mode until `modeChosen` is true, and starts in Drive if
// Drive was ever agreed to. It saves false when it first opens; older ones never save it.
for (const modeChosen of [false, true, undefined])
  for (const driveConsent of [true, false])
    test(`Background counts as chosen (modeChosen ${modeChosen}, Drive agreed ${driveConsent})`, async () => {
      const before = {
        onboarded: true,
        provider: "OpenAI",
        model: "gpt-6-luna",
        disclosureRecipients: ["OpenAI"],
        disclosureScope: 1,
        driveConsent,
        mode: "drive",
        ...(modeChosen === undefined ? {} : { modeChosen }),
      };
      await given(before);
      await createFreefallChoices(home).save("background");
      await expect.poll(saved).toEqual({ ...before, mode: "background", modeChosen: true });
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

const LOCAL = { provider: "Local", model: "qwen3-vl:4b-instruct" };
/** Names the address Freefall reaches its local model at, as its own config file does. */
async function localServerAt(address: string) {
  const folder = join(home, ".config", "freefall");
  await mkdir(folder, { recursive: true });
  const config = `provider = "x"\n\n[base_urls]\nopenai = "https://example.com"\nollama = "${address}"\n`;
  await writeFile(join(folder, "config.toml"), config);
}
/** Stands in for Ollama, which lists the models it has. */
async function withLocalModels(
  models: readonly string[],
  use: (asked: string[]) => Promise<void>,
  status = 200,
) {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ object: "list", data: models.map((id) => ({ id })) }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  await localServerAt(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
  try {
    await use(asked);
  } finally {
    await new Promise((done) => server.close(done));
  }
}

test("a local model runs whole tasks only once it is on this Mac", async () => {
  await given(LOCAL);
  const choices = createFreefallChoices(home);
  await withLocalModels(["gemma3:4b"], async () => {
    expect(await choices.runsTasks()).toBe(false);
  });
  await withLocalModels(["gemma3:4b", LOCAL.model], async (asked) => {
    expect(await choices.runsTasks()).toBe(true);
    expect(asked).toEqual(["GET /v1/models"]);
  });
});

test("a local model named without a tag is the latest one", async () => {
  await given({ provider: "Local", model: "llava" });
  await withLocalModels(["llava:latest"], async () => {
    expect(await createFreefallChoices(home).runsTasks()).toBe(true);
  });
});

test("nothing listening, or an error, is no local model", async () => {
  await given(LOCAL);
  await localServerAt("http://127.0.0.1:9/v1");
  expect(await createFreefallChoices(home).runsTasks()).toBe(false);
  await withLocalModels(
    [LOCAL.model],
    async () => expect(await createFreefallChoices(home).runsTasks()).toBe(false),
    500,
  );
});

test("a server of the person's own on another computer is trusted, not contacted", async () => {
  await given(LOCAL);
  await localServerAt("http://models.invalid:11434/v1");
  expect(await createFreefallChoices(home).runsTasks()).toBe(true);
});

test("any other model, or none saved, keeps whole tasks", async () => {
  await localServerAt("http://127.0.0.1:9/v1");
  const choices = createFreefallChoices(home);
  expect(await choices.runsTasks()).toBe(true);
  await given({ provider: "OpenAI", model: "gpt-6-luna" });
  expect(await choices.runsTasks()).toBe(true);
});
