/**
 * How long the reader of shell commands takes for long and hostile texts, run by hand. Not a
 * regression test: that the work only grows with the length is checked in
 * `unit/shell-commands.spec.ts` and `unit/shell-input.spec.ts`, by counting and not by time.
 *
 *   pnpm exec playwright test -c apps/desktop/playwright.config.ts \
 *     apps/desktop/tests/perf/shell-reading-profile.spec.ts
 */
import { cpus, loadavg } from "node:os";
import { test } from "@playwright/test";
import { shellCommands } from "../../contracts/shell-commands";
import { everyTimeReasons } from "../../contracts/undo-mark";
import { LONG_SHELL_INPUTS, LONG_SHELL_TEXTS } from "../helpers/reading-work";

test.skip(Boolean(process.env.CI), "Timings from a shared runner say nothing.");

const LENGTHS = [250_000, 1_000_000];

test("how long a text of up to a megabyte takes", () => {
  test.setTimeout(600_000);
  const time = (run: () => unknown) => {
    const { user } = process.cpuUsage();
    run();
    return Math.round(process.cpuUsage({ user, system: 0 }).user / 1_000);
  };
  const rows = Object.entries({ ...LONG_SHELL_TEXTS, ...LONG_SHELL_INPUTS }).map(
    ([name, textOf]) => ({
      name,
      ...Object.fromEntries(
        LENGTHS.flatMap((length) => {
          const text = textOf(length);
          const size = `${length / 1_000}k`;
          return [
            [`read ${size} ms`, time(() => shellCommands(text))],
            [`judge ${size} ms`, time(() => everyTimeReasons(text))],
          ];
        }),
      ),
    }),
  );
  console.log(`${cpus()[0]?.model}, load ${loadavg()[0]?.toFixed(1)}, processor time`);
  console.table(rows);
});
