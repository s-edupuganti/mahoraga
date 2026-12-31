import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import {
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  stubNextOpenDialog,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { levelsIn } from "../helpers/levels";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/setup-layout");
/** Where the traffic lights end, from the top of the window (see `trafficLightPosition`). */
const TRAFFIC_LIGHTS_BOTTOM = 34;

/** Where the text itself starts, whatever box it is in. */
const textLeft = (locator: Locator) =>
  locator.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return Math.min(...[...range.getClientRects()].map((rect) => rect.left));
  });

const middle = async (locator: Locator) => {
  const box = (await locator.boundingBox())!;
  return box.y + box.height / 2;
};

const look = (locator: Locator) =>
  locator.evaluate((element) => {
    const { backgroundColor, borderTopColor, color, opacity } = getComputedStyle(element);
    return { backgroundColor, borderTopColor, color, opacity };
  });

test("setup lines up, says what each part is, and keeps clear of the window buttons", async () => {
  test.skip(process.platform !== "darwin", "The window buttons and Freefall are on a Mac");
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("setup-layout");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home, { version: "0.3.1" });
  freefall.setMode("drive");
  await freefall.allow();
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: home,
      MAHORAGA_FREEFALL_APP: freefall.appPath,
      MAHORAGA_SETUP: "1",
      MAHORAGA_LEVEL: undefined,
    },
  });

  try {
    const window = await harness.firstWindow();
    const setup = window.getByTestId("setup");
    const drive = setup.getByTestId("setup-drive");
    const step = (name: string) =>
      setup.locator("section").filter({ has: window.getByRole("heading", { name }) });
    const screen = step("Let it use your screen");
    const status = screen.getByText("Ready. Your chats can use the screen.");
    const scrollTo = (place: "top" | "middle" | "bottom") =>
      setup.evaluate((element, to) => {
        const end = element.scrollHeight - element.clientHeight;
        element.scrollTop = to === "top" ? 0 : to === "middle" ? end / 2 : end;
      }, place);
    const capture = async (name: string) => {
      for (const theme of ["light", "dark"] as const) {
        await window.evaluate((mode) => globalThis.window.piApp?.setThemeMode(mode), theme);
        await expect
          .poll(() => window.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
          .toBe(theme);
        // The colours fade over to the new theme.
        await window.evaluate(() =>
          Promise.all(document.getAnimations().map((animation) => animation.finished)),
        );
        for (const place of ["top", "middle", "bottom"] as const) {
          await scrollTo(place);
          await window.screenshot({ path: join(ARTIFACTS, `${name}-${place}-${theme}.png`) });
        }
      }
    };

    await expect(setup).toBeFocused();
    expect
      .soft(await setup.evaluate((element) => getComputedStyle(element).boxShadow), "no ring")
      .toBe("none");
    await expect(status).toBeVisible({ timeout: 20_000 });
    await expect(drive.getByRole("button", { name: "Use Background" })).toBeVisible();
    await setup.getByRole("radio", { name: "Look" }).click();
    await expect(setup.getByRole("radio", { name: "Look" })).toBeChecked();
    await capture("no-folder");

    await test.step("the Freefall notes and the line under the levels start at the left", async () => {
      const title = await textLeft(screen.getByRole("heading"));
      expect.soft(await textLeft(status)).toBeCloseTo(title, 0);
      const outdated = setup.getByTestId("setup-outdated");
      const box = (await outdated.boundingBox())!;
      const words = outdated.getByText("You have Freefall 0.3.1.");
      const button = outdated.getByRole("button", { name: "Get Freefall 0.3.2" });
      expect.soft((await textLeft(words)) - box.x).toBeLessThan(20);
      expect.soft((await button.boundingBox())!.x).toBeCloseTo(await textLeft(words), 0);
      expect.soft((await look(outdated)).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      const card = (await step("Permission level").boundingBox())!;
      expect.soft(await textLeft(setup.getByTestId("setup-level-start"))).toBeCloseTo(card.x, 0);
    });

    await test.step("with no folder the provider list has words, and all three look off", async () => {
      const provider = setup.getByLabel("Provider");
      const key = setup.locator("input[type=password]");
      const connect = setup.getByRole("button", { name: "Connect", exact: true });
      await expect.soft(provider.locator("option:checked")).toHaveText("Provider");
      await expect.soft(key).toHaveAttribute("placeholder", "API key");
      for (const field of [provider, key, connect]) await expect(field).toBeDisabled();
      expect.soft(await look(provider)).toEqual(await look(connect));
      expect.soft(await look(key)).toEqual(await look(connect));
      await expect.soft(setup.getByText("Choose a folder in step 1 first.")).toBeVisible();
    });

    await test.step("Freefall's mode is one short row, apart from the permissions", async () => {
      const row = (await drive.boundingBox())!;
      expect.soft(row.height).toBeLessThan(90);
      expect
        .soft(await middle(drive.getByText("✓")))
        .toBeCloseTo(await middle(drive.getByRole("button", { name: "Use Background" })), 0);
      expect.soft(await drive.evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe("1px");
    });

    await test.step("with no mode picked the words keep the whole width", async () => {
      freefall.setMode("guide");
      const use = drive.getByRole("button", { name: "Turn on Drive" });
      await expect(use).toBeVisible({ timeout: 20_000 });
      const words = (await drive.getByText("Points at things").boundingBox())!;
      expect.soft((await use.boundingBox())!.y).toBeGreaterThanOrEqual(words.y + words.height);
      await capture("no-mode");
      freefall.setMode("drive");
      await expect(use).toHaveCount(0, { timeout: 20_000 });
    });

    await test.step("what is left to do stands out from what is done", async () => {
      for (const [name, label] of [
        ["Choose a folder to work in", "Step 1"],
        ["Connect a model", "Step 2"],
        ["Let it use your screen", "Step 3, done"],
        ["Permission level", "Step 4"],
      ] as const) {
        await expect.soft(step(name).getByRole("img", { name: label, exact: true })).toBeVisible();
      }
      const settings = await look(setup.getByRole("button", { name: "Open full settings" }));
      const skip = await look(setup.getByRole("button", { name: "Skip for now" }));
      expect.soft(settings.backgroundColor).not.toBe(skip.backgroundColor);
      const radio = setup.getByRole("radio", { name: "Look" });
      const colours = await radio.evaluate((element) => {
        const probe = document.createElement("i");
        probe.style.color = "var(--text-strong)";
        element.after(probe);
        const ink = getComputedStyle(probe).color;
        probe.remove();
        return { ink, radio: getComputedStyle(element).accentColor };
      });
      expect.soft(colours.radio).toBe(colours.ink);
      await expect.soft(setup.getByText(/^Freefall’s mode above/)).toBeVisible();
      await setup.getByRole("radio", { name: "Drive" }).click();
      await levelsIn(setup).confirm.click();
      await expect.soft(setup.getByText(/^Freefall’s mode above/)).toHaveCount(0);
    });

    await test.step("scrolled text stays under the window buttons, and keys still scroll", async () => {
      await scrollTo("bottom");
      expect.soft((await setup.boundingBox())!.y).toBeGreaterThanOrEqual(TRAFFIC_LIGHTS_BOTTOM);
      await scrollTo("top");
      await setup.focus();
      await window.keyboard.press("PageDown");
      await expect.poll(() => setup.evaluate((element) => element.scrollTop)).toBeGreaterThan(100);
    });

    await test.step("with a folder the fields work again", async () => {
      await stubNextOpenDialog(harness, [workspace]);
      await setup.getByRole("button", { name: "Choose folder" }).click();
      await expect(setup.getByLabel("Provider")).toBeEnabled();
      await expect(setup.getByLabel("Provider").locator("option:checked")).toHaveText("OpenAI");
      await capture("folder");
    });
  } finally {
    await harness.close();
    await freefall.quit();
  }
});
