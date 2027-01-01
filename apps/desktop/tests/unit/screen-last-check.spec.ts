import { expect, test } from "@playwright/test";
import { oneScreen, screen } from "../helpers/screen-threads";

const MISSING = "This screen step was not run, because Freefall's answer is missing.";
const ACT = screen("act");
const CLICKS = { lines: ["click 1 2", "click 3 4", "click 5 6"] };
const OTHER_CLICKS = { lines: ["click 7 8", "click 9 10", "click 11 12"] };
const RETURN = { lines: ["press return"] };

for (const waits of [false, true]) {
  const when = waits ? "after a yes" : "at once";

  const start = () => {
    let missing = false;
    const sent: string[] = [];
    const checked: string[] = [];
    const open = oneScreen(
      (tool, { lines }) => {
        if (tool === "observe") return JSON.stringify({ mode: "drive" });
        sent.push(...(lines as string[]));
        return (lines as string[]).map((line) => `${line} (ok)`);
      },
      {
        level: waits ? "look" : "drive",
        lastCheck: ({ toolCallId }) => {
          checked.push(toolCallId);
          return missing ? MISSING : undefined;
        },
      },
    );
    type Thread = Awaited<ReturnType<typeof open>>;
    const act = async (thread: Thread, input: typeof CLICKS) => {
      const before = thread.asked.length;
      const running = thread.run(ACT, input);
      if (waits) {
        await expect.poll(() => thread.asked.length).toBe(before + 1);
        thread.answer(true);
      }
      return running;
    };
    const refused = async (thread: Thread, input: typeof CLICKS) => {
      const before = [thread.asked.length, checked.length, sent.length] as const;
      if (!waits) missing = true;
      const running = thread.run(ACT, input);
      if (waits) {
        await expect.poll(() => thread.asked.length).toBe(before[0] + 1);
        expect(checked).toHaveLength(before[1]);
        missing = true;
        thread.answer(true);
      }
      expect(await running).toBe(MISSING);
      expect(checked).toHaveLength(before[1] + 1);
      expect(sent).toHaveLength(before[2]);
      missing = false;
    };
    return { open, sent, act, refused };
  };

  test(`clicks the last check refuses ${when} are not remembered as a first try`, async () => {
    const { open, sent, refused } = start();
    const thread = await open("one");
    await refused(thread, CLICKS);
    const asked = thread.asked.length;
    expect(await thread.run(ACT, CLICKS)).toContain("click 5 6 (ok)");
    expect(thread.asked).toHaveLength(asked);
    expect(sent).toEqual(CLICKS.lines);

    const again = thread.run(ACT, CLICKS);
    await expect.poll(() => thread.asked).toHaveLength(asked + 1);
    expect(thread.asked.at(-1)).toContain("may repeat an earlier click");
    thread.answer(false);
    await again;
  });

  test(`clicks the last check refuses ${when} do not replace the ones that were sent`, async () => {
    const { open, act, refused } = start();
    const thread = await open("one");
    await act(thread, CLICKS);
    const next = waits ? [...CLICKS.lines, ...OTHER_CLICKS.lines] : OTHER_CLICKS.lines;
    await refused(thread, { lines: next });
    const asked = thread.asked.length;
    const again = thread.run(ACT, CLICKS);
    await expect.poll(() => thread.asked).toHaveLength(asked + 1);
    expect(thread.asked.at(-1)).toContain("may repeat an earlier click");
    thread.answer(false);
    await again;
  });

  test(`a Return the last check refuses ${when} is not in doubt`, async () => {
    const { open, sent, refused } = start();
    const thread = await open("one");
    await refused(thread, RETURN);
    expect(await thread.run(ACT, CLICKS)).toContain("click 5 6 (ok)");
    expect(sent).toEqual(CLICKS.lines);
  });

  test(`a step the last check refuses ${when} is no use of the screen for another thread`, async () => {
    const { open, sent, act, refused } = start();
    const [first, second] = [await open("first"), await open("second")];
    await first.run(screen("observe"));
    await second.run(screen("observe"));
    await refused(first, CLICKS);
    if (waits) {
      expect(await second.run(ACT, OTHER_CLICKS)).toContain("another thread is using the screen");
      await first.ends();
    }
    expect(await act(second, OTHER_CLICKS)).toContain("click 11 12 (ok)");
    expect(sent).toEqual(OTHER_CLICKS.lines);
  });
}

test("the last check is told what Pi lists for the step's tool, or nothing when Pi lists none", async () => {
  const told: unknown[] = [];
  const lastCheck = (_event: unknown, tool: unknown) => {
    told.push(tool);
    return undefined;
  };
  const listed = await oneScreen(() => "click 1 2 (ok)", { lastCheck })("listed");
  await listed.run(ACT, { lines: ["click 1 2"] });
  const unlisted = await oneScreen(() => "click 1 2 (ok)", { lastCheck, offered: [] })("unlisted");
  await unlisted.run(ACT, { lines: ["click 1 2"] });
  expect(told).toEqual([{ name: ACT, exposure: "direct" }, undefined]);
});

test("a refused step leaves the screen with the thread that already had it", async () => {
  let missing = false;
  const open = oneScreen(() => "click 1 2 (ok)", {
    lastCheck: () => (missing ? MISSING : undefined),
  });
  const [first, second] = [await open("first"), await open("second")];
  await first.run(ACT, { lines: ["click 1 2"] });
  missing = true;
  expect(await first.run(ACT, CLICKS)).toBe(MISSING);
  missing = false;
  expect(await second.run(ACT, CLICKS)).toContain("another thread is using the screen");
});
