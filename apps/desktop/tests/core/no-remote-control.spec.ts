import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { buildDesktopLaunchEnv, electronCliArgs, makeUserDataDir } from "../helpers/electron-app";

const desktopDir = resolve(__dirname, "../..");
const electron = createRequire(__filename)("electron") as string;
const STARTED = 7;

// A run from source that takes itself for a package. The real ones are in tests/production. That
// a run from source starts is shown by every other test: Playwright starts them all this way.
for (const way of [
  "--remote-debugging-port=0",
  "-remote-debugging-port=0",
  "--remote-debugging-pipe",
]) {
  test(`a packaged app started with ${way} says why it does not start, and ends`, async () => {
    const own = await mkdtemp(join(tmpdir(), "no-remote-control-"));
    const userDataDir = await makeUserDataDir();
    const said = join(own, "said.jsonl");
    const preload = join(own, "preload.cjs");
    await writeFile(said, "");
    // No real message and no window may open in front of the person.
    await writeFile(
      preload,
      `const { app, dialog } = require("electron");
      dialog.showErrorBox = (title, content) =>
        require("node:fs").appendFileSync(${JSON.stringify(said)}, JSON.stringify({ title, content }) + "\\n");
      app.once("will-finish-launching", () => process.exit(${STARTED}));`,
    );
    const child = spawn(electron, ["-r", preload, ...electronCliArgs(desktopDir), way], {
      cwd: desktopDir,
      env: {
        ...buildDesktopLaunchEnv(userDataDir, join(own, "agent"), { testMode: "foreground" }),
        ELECTRON_FORCE_IS_PACKAGED: "1",
      },
      stdio: "ignore",
    });
    const ended = once(child, "exit");
    const limit = setTimeout(() => child.kill("SIGKILL"), 20_000);
    expect(await ended).toEqual([1, null]);
    clearTimeout(limit);

    const name = way.replace(/^-+/, "--").replace("=0", "");
    expect(
      (await readFile(said, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown),
    ).toEqual([
      {
        title: "Mahoraga cannot start while another program can control its window",
        content: `It was started with ${name}. Another program could then answer Mahoraga’s questions for you. Nothing was changed. Open Mahoraga again without it.`,
      },
    ]);
    expect(await readdir(userDataDir), "it wrote nothing").toEqual([]);
  });
}
