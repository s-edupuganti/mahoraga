import { expect, test } from "@playwright/test";
import { oneScreen, screen } from "../helpers/screen-threads";

const RETURN = { lines: ["press return"] };

for (const who of ["another thread", "the same thread (control)"])
  test(`a Return that nobody confirmed is not pressed again without a question by ${who}`, async () => {
    let pressed = 0;
    const openThread = oneScreen((tool) => {
      if (tool === "observe") return JSON.stringify({ mode: "drive" });
      pressed += 1;
      return "press return (error: no answer)";
    });
    const first = await openThread("first");
    await first.run(screen("act"), RETURN);
    const next = who.startsWith("another") ? await openThread("second") : first;
    await next.run(screen("observe"));
    const again = next.run(screen("act"), RETURN);
    // Held back at once, or asked about. Either is fine, a second Return is not.
    await Promise.race([again, expect.poll(() => next.asked.length).toBeGreaterThan(0)]);
    expect(pressed).toBe(1);
  });
