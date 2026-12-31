import { expect, test } from "@playwright/test";
import { oneScreen, screen } from "../helpers/screen-threads";

// Freefall has one turn for everybody. In 0.3.2, 0.4.0 and 0.6.0 this is what a second caller is
// told (`server/session.py`, `idle`), and its Stop takes no task number.
const BUSY = "busy, stop the active task first";

for (const [tool, input] of [
  [screen("act"), { lines: ["click 10 20"] }],
  ["screen_task", { text: "Another job", seconds: 1 }],
] as const)
  for (const next of ["Stop, as the answer says", "nothing (control)"])
    test(`a task of one thread runs to its end when another is refused ${tool} and then does ${next}`, async () => {
      let checks = 0;
      let outcome: string | null | undefined;
      const openThread = oneScreen((name) => {
        if (name === "observe") return JSON.stringify({ mode: "drive" });
        if (name === "stop") {
          if (outcome === null) outcome = "stopped";
          return JSON.stringify({ stopped: true });
        }
        if (name === "task_status") {
          // The task needs about three seconds.
          if (++checks > 10) outcome ??= "completed";
          return JSON.stringify({ task_id: 1, outcome });
        }
        if (outcome === null) return new Error(BUSY);
        outcome = null;
        return JSON.stringify({ task_id: 1 });
      });
      const exporting = (await openThread("exporting")).run("screen_task", { text: "Export it" });
      await expect.poll(() => checks).toBeGreaterThan(0);
      const other = await openThread("other");
      expect(await other.run(tool, input)).toMatch(/busy|was not run, because/);
      if (next.startsWith("Stop")) await other.run(screen("stop"));
      await exporting;
      expect(outcome).toBe("completed");
    });
