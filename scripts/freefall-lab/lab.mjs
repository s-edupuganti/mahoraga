/** The checks. Each one that acts first makes sure that it can only reach the lab's own page. */
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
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
const POINT_MODES = new Set(["guide", "dry-run"]);

// Freefall 0.4's menu_state, verified focus and readback notes, in wire order. A field
// name is quoted screen text, not a status. Never accept an arbitrary suffix after it.
const ACKNOWLEDGED = new RegExp(
  "^ok" +
    "(?:, its window came to the front first)?" +
    "(?:, its menu is open now(?:: press an item of it)?|, its menu closed|, no menu showed)?" +
    "(?:, its list of suggestions is open now(?:: press the suggestion you want to pick it)?)?" +
    "(?:, the file is selected now)?" +
    "(?:, into (?:textfield|textarea|textbox|searchfield|combobox|field|document|edit)" +
    String.raw`(?: (?:in )?"(?:[^"\\\r\n]|\\["\\nt]){1,80}")?)?` +
    "(?:, the row's look changed after the press)?$",
  "u",
);
const SIMULATED = /^(?:simulated|ok, (?:simulated(?:, would ask user)?|would ask user))$/;

function checkReceipts(lines, replies, mode) {
  if (!Array.isArray(replies)) throw new LabError("Freefall returned a malformed action result.");
  for (const [index, line] of lines.entries()) {
    const reply = replies[index];
    const where = `Freefall action line ${index + 1}`;
    if (index >= replies.length) throw new LabError(`${where} is missing a reply. Do not retry.`);
    if (typeof reply !== "string" || !reply.endsWith(")")) {
      throw new LabError(`${where} has a malformed reply.`);
    }
    if (!reply.startsWith(line + " ("))
      throw new LabError(`${where} answered a different command.`);
    const status = reply.slice(line.length + 2, -1);
    if (status === "ok") continue;
    if (SIMULATED.test(status)) {
      if (POINT_MODES.has(mode) && line.startsWith("point ")) continue;
      throw new LabError(`${where} was simulated.`);
    }
    if (/, (?:did nothing|text not in the field)$/.test(status)) {
      throw new LabError(`${where} reported no effect.`);
    }
    if (status.endsWith(", typed into a secure field, not read back")) {
      throw new LabError(`${where} reported a secure field. The lab has none.`);
    }
    if (status.endsWith(", stopped")) throw new LabError(`${where} stopped.`);
    if (/^(?:denied|refused|skipped|not drawn|not run|not pressed):/.test(status)) {
      throw new LabError(`${where} was refused or skipped.`);
    }
    if (/^(?:error:|unconfirmed:|sent, )/.test(status)) {
      throw new LabError(`${where} was not acknowledged as successful. Do not retry.`);
    }
    if (!/^(?:click|press|type) /.test(line) || !ACKNOWLEDGED.test(status)) {
      throw new LabError(`${where} has an unrecognized status.`);
    }
  }
  if (replies.length > lines.length) throw new LabError("Freefall returned extra action replies.");
}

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

/** As `paceLines` in the app's screen-fast-tools.ts: a wait wherever typing meets a key press. */
export function paced(lines, paceMs) {
  const verb = (line = "") => /^(type|press)\b/.exec(line)?.[1];
  return lines.flatMap((line, index) => {
    const [before, now] = [verb(lines[index - 1]), verb(line)];
    return paceMs > 0 && before && now && before !== now ? [`wait ${paceMs}`, line] : [line];
  });
}

const ms = (value) => Math.round(value);

// waitFor includes the latest sample. An unchanged field may still be waiting
// for input. A different value needs both a newer report and a new edit.
function fieldContinues(before, after, mode) {
  return (
    typeof before.page === "string" &&
    before.page.length > 0 &&
    after?.page === before.page &&
    after.visible === true &&
    after.inputFocused === true &&
    (mode !== "drive" || after.focused === true) &&
    typeof after.inputValue === "string" &&
    Number.isSafeInteger(after.n) &&
    after.n > 0 &&
    after.n >= before.n &&
    Number.isSafeInteger(after.edits) &&
    after.edits >= 0 &&
    after.edits >= before.edits &&
    ((after.edits === before.edits && after.inputValue === before.inputValue) ||
      (after.n > before.n && after.edits > before.edits))
  );
}

async function watchBatch(page, mode, report, word, send) {
  let latest;
  let before;
  let lost = false;
  let deadline;
  const inspect = (sample) => {
    // Until the socket write, allow a heartbeat only if the field,
    // event counters and geometry are still exactly what we aimed at.
    if (
      !fieldContinues(latest ?? report, sample, mode) ||
      (!before && !isDeepStrictEqual({ ...sample, n: report.n }, report))
    )
      lost = true;
    else latest = sample;
    // Even a matching word cannot end observation before the action reply.
    return lost || (deadline !== undefined && sample.inputValue === word);
  };
  // The page only retains its newest report. Subscribe before sending and
  // inspect every interim report. waitFor has no cancel operation, so use
  // short, renewable windows and drain the last one even on receipt failure.
  const duringAction = async () => {
    try {
      while (deadline === undefined && !lost) await page.waitFor(inspect, 25);
    } catch {
      lost = true;
    }
  };
  const watching = duringAction();
  try {
    // waitFor samples synchronously, but connecting can take time. Keep the
    // original aim intact until the last synchronous check before writing.
    if (lost || !latest) return;
    const sendBy = performance.now() + PAGE_MS;
    await send(() => {
      if (lost || before || deadline !== undefined) return false;
      if (inspect(page.latest()) || performance.now() >= sendBy) return false;
      before = latest;
      return true;
    });
  } finally {
    deadline = performance.now() + PAGE_MS;
    await watching;
  }
  if (lost || !before) return;
  const match = await page.waitFor(inspect, Math.max(0, deadline - performance.now()));
  const after = match ?? (await page.next(PAGE_MS));
  if (
    lost ||
    !fieldContinues(latest, after, mode) ||
    after.n <= before.n ||
    after.edits <= before.edits
  )
    return;
  return { match, after };
}

/**
 * Runs every check and returns the scorecard and its rows. Throws a `LabError` when there is no
 * Freefall or no page to check. `home` and `openPage` keep tests away from the real ones.
 */
export async function runLab({ home, settleMs, paceMs = 100, batchRepeats = 1, openPage }) {
  const startedAt = performance.now();
  const options = { redact: true };
  const port = await findFreefall(home, options);
  const send = (request, timeout, beforeWrite) =>
    ask(home, port, request, timeout, { ...options, beforeWrite });
  const rows = [];
  const card = {
    freefallPort: port,
    mode: undefined,
    settleMs,
    paceMs,
    observeMedianMs: undefined,
    clickPass: null,
    batchPass: null,
    batchPassedCount: null,
    batchTotalCount: null,
    pointSafe: null,
    staleSeqCount: null,
    totalMs: undefined,
  };

  const observe = async () => {
    const { mode, seq, jpeg } = (await send({ op: "observe" }, LOOK_MS)) ?? {};
    if (typeof mode !== "string" || !Number.isInteger(seq) || typeof jpeg !== "string") {
      throw new LabError("Freefall's look has no mode, number or picture.");
    }
    if (!ACTING_MODES.has(mode) && !POINT_MODES.has(mode)) {
      throw new LabError("Freefall returned an unknown mode.");
    }
    card.mode ??= mode;
    if (mode !== card.mode) throw new LabError("Freefall's mode was changed during the run.");
    return { seq, jpeg };
  };
  const act = async (lines, beforeWrite) => {
    const replies = await send({ op: "act", lines }, ACT_MS, beforeWrite);
    checkReceipts(lines, replies, card.mode);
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
  const aim = async (target, frame) => {
    const { seq, jpeg } = frame ?? (await observe());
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
    const { type, clientX, clientY } = after.lastClick ?? {};
    if (type !== "click" || (card.mode === "drive" && ![clientX, clientY].every(Number.isFinite))) {
      throw new LabError("The page returned an invalid click report.");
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
        // A moving window can settle. A lost reply or a mode change must end the run.
        const frame = await observe();
        try {
          const now = await aim("button", frame);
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
        // Background presses the button itself, with no place to report.
        if (card.mode === "background") return "click reached the button";
        const { clientX, clientY } = after.lastClick;
        const { x, y, width, height } = target.report.button;
        const off = Math.hypot(clientX - x - width / 2, clientY - y - height / 2);
        return `click landed ${off.toFixed(1)} CSS px from the middle`;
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
        card.batchPassedCount = 0;
        card.batchTotalCount = batchRepeats;
        let previous = first.report;
        let held = "";
        const wrong = [];
        for (let number = 1; number <= batchRepeats; number += 1) {
          const { x, y, report } = await aim("input");
          if (
            !fieldContinues(previous, report, card.mode) ||
            report.n <= previous.n ||
            report.edits !== previous.edits ||
            report.inputValue !== held
          ) {
            throw new LabError("The page's field was left or changed by something else.");
          }
          // Another word each time, so one left from the last batch does not pass for this one.
          const word = number === 1 ? "verified" : `verified-${number}`;
          const lines = ['type "mahoraga-ok"', "press cmd+a", `type "${word}"`];
          const evidence = await watchBatch(page, card.mode, report, word, (beforeWrite) =>
            act(paced([`click ${x} ${y}`, ...lines], paceMs), beforeWrite),
          );
          if (!evidence) {
            throw new LabError(`Batch ${number} lost focus or lacked fresh field evidence.`);
          }
          const { match, after } = evidence;
          previous = after;
          if (match?.inputValue === word) {
            card.batchPassedCount += 1;
            held = word;
            continue;
          }
          // Only a missed Select All leaves this exact, fixture-generated value. Nothing
          // else is safe to overwrite on the next trial or to print in the report.
          const missed = held + "mahoraga-ok" + word;
          if (after.inputValue !== missed) {
            throw new LabError(`Batch ${number} lost focus or left unexpected field contents.`);
          }
          held = missed;
          wrong.push(`batch ${number} does not hold "${word}" but "${missed}"`);
        }
        const count = `${card.batchPassedCount} of ${batchRepeats}`;
        if (wrong.length > 0) throw new LabError(`${count} arrived: ${wrong.join("; ")}`);
        card.batchPass = true;
        return `${count} calls clicked, typed, selected all and typed over it, pace ${paceMs} ms`;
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
