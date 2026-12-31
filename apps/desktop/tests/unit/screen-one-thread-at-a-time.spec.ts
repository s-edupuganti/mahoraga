import { expect, test } from "@playwright/test";
import { oneScreen, screen } from "../helpers/screen-threads";

/** One Mac: `open` brings an app to the front, and what is typed goes to the one in front. */
function mac() {
  let front = "Finder";
  const typed: string[] = [];
  return {
    typed,
    freefall: (tool: string, { lines }: Record<string, unknown>) => {
      if (tool === "observe") return JSON.stringify({ mode: "drive", front });
      return (lines as string[]).map((line) => {
        front = /^open "(.+)"$/.exec(line)?.[1] ?? front;
        const text = /^type "(.+)"$/.exec(line)?.[1];
        if (text) typed.push(`${front}: ${text}`);
        return `${line} (ok)`;
      });
    },
  };
}

for (const tool of [screen("act"), "screen_do"])
  for (const when of ["while this thread works", "between two messages of this thread"])
    for (const others of ["another thread opens an app", "nobody does anything (control)"])
      test(`${tool}: text goes to the app this thread saw, when ${others} ${when}`, async () => {
        const { typed, freefall } = mac();
        const openThread = oneScreen(freefall);
        const [notes, messages] = [await openThread("notes"), await openThread("messages")];
        const later = when.startsWith("between");
        await notes.run(tool, { lines: ['open "Notes"'] });
        expect(await notes.run(screen("observe"))).toContain("Notes");
        if (later) await notes.ends();
        if (others.startsWith("another")) {
          await messages.run(tool, { lines: ['open "Messages"'] });
          await messages.run(screen("observe"));
          await messages.run(tool, { lines: ['open "Messages"'] });
          await messages.ends();
        }
        if (later) await notes.says();

        const told = await notes.run(tool, { lines: ['type "My PIN is 1234"'] });
        expect(typed.filter((line) => !line.startsWith("Notes"))).toEqual([]);
        // Whichever of the two threads was held back, its row says so.
        if (typed.length === 0) expect(told).toContain("was not run, because");
      });
