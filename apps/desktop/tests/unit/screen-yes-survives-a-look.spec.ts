import { expect, test } from "@playwright/test";
import { oneScreen, screen } from "../helpers/screen-threads";

const CLICKS = { lines: ["click 1 2", "click 3 4", "click 5 6"] };

for (const others of ["another thread looks at the screen", "nobody does anything (control)"])
  test(`a yes to a repeated batch counts when ${others} meanwhile`, async () => {
    let batches = 0;
    const openThread = oneScreen((tool, { lines }) => {
      if (tool === "observe") return JSON.stringify({ mode: "drive" });
      batches += 1;
      return (lines as string[]).map((line) => `${line} (ok)`);
    });
    const [clicking, looking] = [await openThread("clicking"), await openThread("looking")];
    await clicking.run(screen("observe"));
    await clicking.run(screen("act"), CLICKS);
    const again = clicking.run(screen("act"), CLICKS);
    await expect.poll(() => clicking.asked).toHaveLength(1);
    if (others.startsWith("another")) await looking.run(screen("observe"));
    clicking.answer(true);
    expect(await again).not.toContain("changed while waiting");
    expect(batches).toBe(2);
  });
