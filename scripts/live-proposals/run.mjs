import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import { prepareFixture } from "./fixture.mjs";
import { createRecorder } from "./recorder.mjs";

const { values } = parseArgs({ options: { "video-first": { type: "boolean" } } });
const transports = ["selective-jpeg", "canvas-video"];
if (values["video-first"]) transports.reverse();

// Ground truth stays in Node. No answer is supplied to the pixel classifier.
const trials = [
  { scene: 1, revision: 1, text: "Choose red", redLeft: true, expected: "left" },
  { scene: 2, revision: 1, text: "Choose red", redLeft: false, expected: "right" },
  { scene: 2, revision: 2, text: "Choose blue", expected: "left" },
];

async function measure(browser, transport) {
  const page = await browser.newPage({ offline: true, serviceWorkers: "block", permissions: [] });
  const recorder = createRecorder(5000);
  const verdicts = {};
  const errors = [];
  try {
    page.on("pageerror", (error) => errors.push(error.message));
    await page.exposeFunction("submit", (proposal) => {
      const result = recorder.record(proposal);
      verdicts[result] = (verdicts[result] ?? 0) + 1;
    });
    await page.evaluate(prepareFixture, transport);
    for (const { expected, ...input } of trials) {
      recorder.expect({ scene: input.scene, revision: input.revision, side: expected });
      await page.evaluate((instruction) => window.present(instruction), input);
      await wait(600);
    }
    recorder.stop();
    const metrics = await page.evaluate(() => window.finish());
    const passed =
      verdicts.accepted === trials.length &&
      !errors.length &&
      !verdicts.invalid &&
      !verdicts.incorrect &&
      !verdicts.late &&
      metrics.encodedBytes > 0 &&
      (transport === "canvas-video" ? metrics.frames > 3 : metrics.frames === 2);
    return {
      transport,
      requestedFps: transport === "canvas-video" ? 10 : null,
      ...metrics,
      firstCorrectMs: recorder.latencies,
      verdicts,
      errors,
      passed,
    };
  } finally {
    recorder.stop();
    await page.close();
  }
}

// Separate from page timers, including if playback or encoder shutdown never settles.
// Playwright terminates its own browser child when the Node process exits.
const watchdog = setTimeout(() => {
  console.error("Local video test timed out after 15 seconds");
  process.exit(1);
}, 15000);
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true, timeout: 5000 });
  const results = [];
  for (const transport of transports) {
    results.push(await measure(browser, transport));
  }
  console.log(
    JSON.stringify(
      {
        kind: "offline-simulation",
        browser: browser.version(),
        provider: "disabled",
        liveCapability: "unverified",
        apiCostUsd: 0,
        results,
      },
      null,
      2,
    ),
  );
  if (results.some((row) => !row.passed)) process.exitCode = 1;
} finally {
  await browser?.close();
  clearTimeout(watchdog);
}
