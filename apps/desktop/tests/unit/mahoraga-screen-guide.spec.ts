import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PERMISSION_LEVELS, type PermissionLevel } from "../../contracts/mahoraga";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";
import { screenGuide } from "../../electron/mahoraga/screen-guide";

const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;
const TOOLS = ["bash", ...["observe", "act", "point", "set_mode"].map(screen)];

test("without the screen tools nothing is added at any level", () => {
  for (const level of PERMISSION_LEVELS) {
    expect(screenGuide(level, ["bash", "read", "mcp__github__create_issue"]), level).toBe(
      undefined,
    );
  }
});

test("at the talk level it says only that the screen is off", () => {
  const guide = screenGuide("talk", TOOLS);
  expect(guide).toContain("screen is off");
  expect(guide).not.toContain("freefall_");
});

test("each level names itself and the modes it allows", () => {
  const allowed: Readonly<Record<Exclude<PermissionLevel, "talk">, string>> = {
    look: "It allows looking at the screen, but no mode that points or acts.",
    point: "It allows looking at the screen and these Freefall modes: dry-run, guide.",
    write: "It allows looking at the screen and these Freefall modes: dry-run, guide.",
    act: "It allows looking at the screen and these Freefall modes: dry-run, guide, background.",
    drive:
      "It allows looking at the screen and these Freefall modes: dry-run, guide, background, drive.",
  };
  for (const [level, words] of Object.entries(allowed)) {
    const guide = screenGuide(level as PermissionLevel, TOOLS);
    expect(guide).toContain(`permission level is ${level}.`);
    expect(guide).toContain(words);
    expect(guide).not.toContain("switch mode yourself");
    expect(guide).toContain("Mahoraga asks the person");
  }
});

test("above talk it says how to look, what each mode can do, and to do the work itself", () => {
  for (const level of PERMISSION_LEVELS.filter((name) => name !== "talk")) {
    const guide = screenGuide(level, TOOLS) ?? "";
    for (const part of [
      "freefall_observe",
      "The person picks that mode in Freefall's own menu",
      "Do not call freefall_set_mode to choose another",
      "mode unavailable on this client",
      'guide: you can only draw. Call freefall_act with the line `point X Y "label"`',
      'background: freefall_act lines such as `open "Calculator"` and `click X Y` act inside windows you can see',
      "stays behind the window in front",
      'drive: the same lines use the real pointer and keyboard, and `open "Name"` brings that app to the front',
      "dry-run: nothing really happens",
      "Prefer screen_do for act then check",
      "Send a whole sequence as several lines in one call",
      "screen_task",
      "Never poll freefall_task_status and never wait with sleep in the shell",
      "Never ask the person to click, open or bring something forward for you",
      "drive requires explicit app consent",
      "Allow Drive mode is turned on in Freefall's Settings",
      "separate pointing model",
    ]) {
      expect(guide, level).toContain(part);
    }
    expect(guide, level).not.toContain("Demo model");
    expect(guide.length, level).toBeLessThan(2_400);
  }
});

test("each task is told the level it starts at, and only while the screen tools can be reached", async () => {
  let level: PermissionLevel = "look";
  let exposure = "direct";
  let start: ((event: unknown) => unknown) | undefined;
  await createMahoragaExtension({
    settings: () => ({ defaultLevel: level, shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
    screen: { subscribe: () => () => undefined },
  })({
    on: (event: string, handler: typeof start) => {
      if (event === "before_agent_start") start = handler;
    },
    registerTool: () => undefined,
    getAllTools: () => TOOLS.map((name) => ({ name, exposure })),
  } as unknown as ExtensionAPI);
  const startTask = async () => {
    const systemPromptOptions = { sections: {} };
    await start?.({ type: "before_agent_start", systemPromptOptions });
    return systemPromptOptions.sections;
  };

  expect(await startTask()).toStrictEqual({ screen: screenGuide("look", TOOLS) });
  level = "drive";
  expect(await startTask()).toStrictEqual({ screen: screenGuide("drive", TOOLS) });
  exposure = "hidden";
  expect(await startTask()).toStrictEqual({});
});
