/** The checks. Each one that acts first makes sure that it can only reach the lab's own page. */
import { setTimeout as delay } from "node:timers/promises";
import { ask, findFreefall, LabError } from "./control.mjs";
import { startPage } from "./page.mjs";
import { aimAt, readPicture, showsNewestClick } from "./picture.mjs";

const LOOKS = 3;
const CYCLES = 3;
const LOOK_MS = 10_000;
/** Freefall may check each line for risk first, or ask the person. */
const ACT_MS = 30_000;
const OPEN_MS = 15_000;
const STEADY_MS = 5_000;
/** For what a browser needs to tell what happened, on top of the settle time. */
const PAGE_MS = 2_000;
const ACTING_MODES = new Set(["background", "drive"]);

export function timings(values) {
  const sorted = values.toSorted((one, other) => one - other);
  const middle = sorted.length / 2;
  const at = (share) => sorted[Math.ceil(share * sorted.length) - 1];
  return {
    min: sorted[0],
    median: (sorted[Math.ceil(middle) - 1] + sorted[Math.floor(middle)]) / 2,
    p95: at(0.95),
  };
}

const ms = (value) => Math.round(value);

/**
 * Runs every check and returns the scorecard and its rows. Throws a `LabError` when there is no
 * Freefall or no page to check. `home` and `openPage` keep tests away from the real ones.
 */
export async function runLab({ home, settleMs, openPage }) {
  const startedAt = performance.now();
  const port = await findFreefall(home);
  const rows = [];
  const card = {
    freefallPort: port,
    mode: undefined,
    settleMs,
    observeMedianMs: undefined,
    clickPass: null,
    batchPass: null,
    pointSafe: null,
    staleSeqCount: null,
    totalMs: undefined,
  };

  const observe = async () => {
    const { mode, seq, jpeg } = (await ask(home, port, { op: "observe" }, LOOK_MS)) ?? {};
    if (typeof mode !== "string" || !Number.isInteger(seq) || typeof jpeg !== "string") {
      throw new LabError("Freefall's look has no mode, number or picture.");
    }
    card.mode ??= mode;
    if (mode !== card.mode) throw new LabError("Freefall's mode was changed during the run.");
    return { seq, jpeg };
  };
  const act = async (lines) => {
    const replies = await ask(home, port, { op: "act", lines }, ACT_MS);
    const ran = Array.isArray(replies) && replies.length === lines.length;
    if (!ran || !replies.every((reply) => /\(ok(?:,[^()]*)?\)$/.test(reply))) {
      throw new LabError(`Freefall did not run it all: ${[replies].flat().join("; ")}`);
    }
  };

  const page = await startPage();
  /** What the page says now. Nothing acts unless it can be seen and, in Drive, has the keyboard. */
  const readyPage = async () => {
    const report = await page.next(PAGE_MS);
    if (!report) throw new LabError("The page stopped answering.");
    if (!report.visible) throw new LabError("The page is not visible.");
    if (card.mode === "drive" && !report.focused) {
      throw new LabError("The page is not in front, so clicks and keys could go elsewhere.");
    }
    return report;
  };
  const aim = async (target) => {
    const { seq, jpeg } = await observe();
    const picture = readPicture(jpeg);
    const report = await readyPage();
    return { seq, report, ...aimAt(picture, report, target) };
  };

  let failure;
  const check = async (name, run, { acts = false } = {}) => {
    if (failure) {
      rows.push({ name, result: "skip", note: "an earlier check failed" });
    } else if (acts && !ACTING_MODES.has(card.mode)) {
      rows.push({ name, result: "skip", note: `Freefall only shows things in ${card.mode} mode` });
    } else {
      try {
        rows.push({ name, result: "ok", note: await run() });
      } catch (error) {
        if (!(error instanceof LabError)) throw error;
        failure = error;
        rows.push({ name, result: "FAIL", note: error.message });
      }
    }
  };

  const clickButton = async () => {
    const target = await aim("button");
    const before = target.report.clicks;
    await act([`click ${target.x} ${target.y}`]);
    await delay(settleMs);
    const look = await observe();
    const after = await page.waitFor(({ clicks }) => clicks > before, PAGE_MS);
    if (after?.clicks !== before + 1) {
      throw new LabError(
        after ? "One click arrived more than once." : "The click did not reach the page's button.",
      );
    }
    // The number alone is not enough: the page's frame counter can raise it before the click does.
    const fresh = look.seq > target.seq && showsNewestClick(readPicture(look.jpeg), after);
    return { fresh, target, after };
  };

  try {
    await openPage(page.url).catch(() => {
      throw new LabError("The page could not be opened in the browser.");
    });
    if (!(await page.waitFor(() => true, OPEN_MS))) {
      throw new LabError("The page did not open in the browser.");
    }

    await check("look", async () => {
      const [times, sizes] = [[], []];
      for (let index = 0; index < LOOKS; index += 1) {
        const from = performance.now();
        const { jpeg } = await observe();
        times.push(performance.now() - from);
        sizes.push(Buffer.byteLength(jpeg, "base64"));
      }
      const { min, median, p95 } = timings(times);
      card.observeMedianMs = ms(median);
      return `min ${ms(min)} / median ${ms(median)} / p95 ${ms(p95)} ms, JPEG ${sizes.join(", ")} bytes`;
    });

    await check("find page", async () => {
      // A window that is still opening moves, so two different pictures must agree.
      const until = performance.now() + STEADY_MS;
      let last;
      for (;;) {
        try {
          const now = await aim("button");
          if (last && now.seq !== last.seq && now.x === last.x && now.y === last.y) {
            return `button at ${now.x} ${now.y} in Freefall's picture`;
          }
          if (now.seq !== last?.seq) last = now;
          if (performance.now() > until) throw new LabError("The page does not hold still.");
        } catch (error) {
          if (!(error instanceof LabError) || performance.now() > until) throw error;
          last = undefined;
        }
        await delay(100);
      }
    });

    await check(
      "click",
      async () => {
        card.clickPass = false;
        const { target, after } = await clickButton();
        card.clickPass = true;
        const { type, clientX, clientY } = after.lastClick;
        const { x, y, width, height } = target.report.button;
        const off = Math.hypot(clientX - x - width / 2, clientY - y - height / 2);
        // In Background Freefall presses the button itself, which has no place to report.
        return card.mode === "drive"
          ? `${type} landed ${off.toFixed(1)} CSS px from the middle`
          : `${type} reached the button`;
      },
      { acts: true },
    );

    await check(
      "fresh picture",
      async () => {
        let stale = 0;
        for (let index = 0; index < CYCLES; index += 1) {
          if (!(await clickButton()).fresh) stale += 1;
        }
        card.staleSeqCount = stale;
        return `${CYCLES - stale} of ${CYCLES} looks ${settleMs} ms after a click showed it`;
      },
      { acts: true },
    );
    // An old picture is a bad result, but every click arrived, so the next check is still safe.
    if (card.staleSeqCount > 0) rows.at(-1).result = "FAIL";

    await check(
      "batch",
      async () => {
        card.batchPass = false;
        // Nothing is typed until a click alone has put the cursor in the lab's own field.
        const first = await aim("input");
        if (first.report.inputFocused) throw new LabError("Something else is in the page's field.");
        await act([`click ${first.x} ${first.y}`]);
        if (!(await page.waitFor(({ inputFocused }) => inputFocused, PAGE_MS))) {
          throw new LabError("The click did not put the cursor in the page's field.");
        }
        const { x, y, report } = await aim("input");
        if (!report.inputFocused || report.inputValue !== "") {
          throw new LabError("The page's field was left or changed by something else.");
        }
        await act([`click ${x} ${y}`, 'type "mahoraga-ok"', "press cmd+a", 'type "verified"']);
        if (!(await page.waitFor(({ inputValue }) => inputValue === "verified", PAGE_MS))) {
          throw new LabError('The field does not hold "verified".');
        }
        card.batchPass = true;
        return 'one call clicked, typed, selected all and typed "verified"';
      },
      { acts: true },
    );

    await check("point only", async () => {
      const { x, y, report } = await aim("button");
      await act([`point ${x} ${y} "check"`]);
      await delay(settleMs);
      const after = await page.next(PAGE_MS);
      if (!after) throw new LabError("The page stopped answering.");
      card.pointSafe = after.clicks === report.clicks;
      if (!card.pointSafe) throw new LabError("Pointing at the button clicked it.");
      return "the button was not clicked";
    });

    if (card.mode && !ACTING_MODES.has(card.mode)) {
      const last = await page.next(PAGE_MS);
      const untouched = last?.clicks === 0 && last.edits === 0;
      rows.push({
        name: "untouched",
        result: untouched ? "ok" : "FAIL",
        note: untouched ? "no click and no text reached the page" : "the page was changed",
      });
    }
  } finally {
    page.close();
  }
  card.totalMs = ms(performance.now() - startedAt);
  return { card, rows, passed: rows.every(({ result }) => result !== "FAIL") };
}

export function table({ card, rows }) {
  const width = Math.max(...rows.map(({ name }) => name.length));
  return [
    `Freefall on port ${card.freefallPort}, ${card.mode ?? "unknown"} mode, settle ${card.settleMs} ms`,
    ...rows.map(
      ({ name, result, note }) => `  ${result.padEnd(4)}  ${name.padEnd(width)}  ${note}`,
    ),
    `  ${(card.totalMs / 1_000).toFixed(1)} s in all`,
  ].join("\n");
}
