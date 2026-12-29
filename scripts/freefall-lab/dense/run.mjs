import { createInterface } from "node:readline";
import { openBrowser, startTrial } from "./fixture.mjs";
import { createScore, task, TRIAL_MS } from "./score.mjs";

async function manual(seed) {
  let browser, input, timer;
  try {
    browser = await openBrowser(false);
    const { page, remaining, finish } = await startTrial(browser, seed);
    input = createInterface({ input: process.stdin, output: process.stderr });
    console.error(task);
    console.error(
      `Stop the agent first. Press Return to score, or Ctrl+C to interrupt. Limit ${TRIAL_MS / 1000} seconds.`,
    );
    const reason = await new Promise((resolve) => {
      const interrupt = () => resolve("interrupted");
      input.once("line", () => resolve("complete"));
      input.once("SIGINT", interrupt);
      input.once("close", interrupt);
      for (const event of ["close", "crash", "pageerror", "framenavigated"])
        page.once(event, interrupt);
      timer = setTimeout(() => resolve("timeout"), remaining());
    });
    return { browser: browser.version(), ...(await finish(reason)) };
  } catch {
    console.error("Could not run the local dashboard. Check the Chrome installation.");
    const unavailable = createScore(seed).finish(null, "interrupted");
    unavailable.ms.end = null;
    return { browser: null, ...unavailable };
  } finally {
    clearTimeout(timer);
    input?.close();
    await browser?.close().catch(() => {});
  }
}

const [mode, rawSeed, ...extra] = process.argv.slice(2);
const seed = Number(rawSeed);
if (
  !process.stdin.isTTY ||
  mode !== "--manual" ||
  extra.length ||
  !/^\d+$/.test(rawSeed) ||
  seed > 0xffffffff
) {
  console.error(
    "From an interactive terminal run node scripts/freefall-lab/dense/run.mjs --manual <unsigned 32-bit seed>",
  );
  process.exitCode = 2;
} else {
  const report = await manual(seed);
  console.log(JSON.stringify({ source: "manual", ...report }));
  if (!report.correct) process.exitCode = 1;
}
