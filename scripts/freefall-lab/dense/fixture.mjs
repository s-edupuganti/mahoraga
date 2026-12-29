import { readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { dashboard } from "./dashboard.mjs";
import { challenge, createScore } from "./score.mjs";

// Read the actual row, editor and displayed preview after a rendering opportunity.
// The page never receives a target, policy decision, clock or verdict.
async function readDraft(afterFrame) {
  if (afterFrame)
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const find = (selector) => document.querySelector(selector);
  const summary = find("#summary strong");
  const box = summary?.getBoundingClientRect();
  return {
    row: find('tbody tr[aria-selected="true"] th')?.innerText,
    editor: find("#host")?.innerText,
    selected: find("select")?.value,
    preview: summary?.innerText,
    open: Boolean(
      box &&
      document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === summary &&
      !find("dialog").open,
    ),
  };
}

export async function openBrowser(headless = true) {
  return chromium.launch({ channel: "chrome", headless, timeout: 10000 });
}

export async function startTrial(browser, seed) {
  const data = challenge(seed);
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    offline: true,
    permissions: [],
    serviceWorkers: "block",
  });
  await page.route("**/*", (route) => route.abort());
  await page.setContent(await readFile(new URL("records.html", import.meta.url), "utf8"));
  const score = createScore(seed);
  let pending;
  await page.exposeFunction("note", (kind, host, value) => {
    score.note(kind, host, value);
    if (kind === "change") {
      pending = page
        .evaluate(readDraft, true)
        .then((view) => score.observe(view))
        .catch(() => score.finish(null, "interrupted"));
    }
  });
  await page.evaluate(dashboard, data);

  for (const event of ["close", "crash", "pageerror", "framenavigated"])
    page.on(event, () => score.finish(null, "interrupted"));
  return {
    page,
    remaining: score.remaining,
    async finish(reason = "complete") {
      if (reason !== "complete") return score.finish(null, reason);
      // A hidden or crashed tab may never deliver another animation frame.
      let timer;
      const limit = new Promise((resolve) => {
        timer = setTimeout(
          () => resolve(score.finish(null, "timeout")),
          Math.min(2000, score.remaining()),
        );
      });
      const report = Promise.resolve(pending)
        .then(() => page.evaluate(readDraft, false))
        .then((view) => score.finish(view))
        .catch(() => score.finish(null, "interrupted"));
      return Promise.race([report, limit]).finally(() => clearTimeout(timer));
    },
  };
}
