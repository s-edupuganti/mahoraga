/** Repeatable controller trials. Only coordinates go to Freefall. The fixture never receives the plan. */
import { setTimeout as delay } from "node:timers/promises";
import { ask, findFreefall, LabError, LabTimeout } from "./control.mjs";
import { startPage } from "./page.mjs";
import { readPicture, seriesView } from "./picture.mjs";

const LOOK_MS = 10_000;

export function planSeries(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new LabError("Use an unsigned 32-bit seed.");
  // Reproducible Fisher-Yates shuffle. Keep modal open/close paired and vary both field orders.
  let state = seed;
  const shuffle = (items) => {
    for (let i = items.length - 1; i > 0; i -= 1) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      const j = Math.floor((state / 2 ** 32) * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  };
  const buttons = () => shuffle(["one", "two", "three", "four"]);
  const fields = () => shuffle(["fieldA", "fieldB"]);
  const clicks = [
    ...buttons(),
    ...fields(),
    "canvas",
    ...buttons(),
    "open",
    "close",
    ...buttons(),
    ...fields(),
    "canvas",
  ];
  return [
    ...clicks.map((target) => ({ action: "click", target })),
    { action: "scroll", target: "scroll" },
    { action: "drag", target: "from", destination: "to" },
  ];
}

function ready(report, fixture) {
  if (!report) throw new LabError("The fixture stopped reporting.");
  if (report.escaped || !report.visible || !report.focused)
    throw new LabError("The fixture lost focus or visibility.");
  if (report.page !== fixture.page || report.salt !== fixture.salt)
    throw new LabError("The fixture changed.");
  return report;
}

// The dialog can change the layout between trials. Within one trial, every
// rectangle used to map a pixel or read a receipt must stay put until dispatch.
const layout = ({ marks, stamp, targets }) => JSON.stringify([marks, stamp, targets]);

function command(view, step) {
  const { x, y } = view.aim(step.target);
  const line = [step.action, x, y];
  if (step.action === "drag") {
    const end = view.aim(step.destination);
    line.push(end.x, end.y);
  }
  if (step.action === "scroll") line.push(0, 120);
  return line.join(" ");
}

// The series sends one coordinate command. As in screen-outcome.ts, only explicit
// pre-input errors prove refusal. In 0.3.2 even a lost acknowledgement says "error".
function rejection(line, reply) {
  if (typeof reply !== "string" || !reply.startsWith(line + " (") || !reply.endsWith(")")) return;
  const status = reply.slice(line.length + 2, -1);
  if (/^(?:simulated|ok, (?:simulated(?:, would ask user)?|would ask user))$/.test(status))
    return "Freefall simulated the command.";
  // Notes can nest. A truncated or second status cannot prove rejection.
  let depth = 0;
  for (const char of status) {
    if (char === "\n" || char === "\r") return;
    if (char === "(") depth++;
    if (char === ")" && --depth < 0) return;
  }
  if (depth !== 0) return;
  if (/^(denied|refused|skipped|not drawn|not run|not pressed)(:|$)/.test(status))
    return "Freefall refused or skipped the command.";
  if (
    /^error: (stale_target|no_target_app|off_target_(?:app|element|window)|element_disabled|background_focus|open_not_found|secure_field|guide_mode|mode_unavailable|no pointer lane|held|denied)(:|$)/.test(
      status,
    )
  )
    return "Freefall blocked the command before input.";
}

export function runSeries(settings) {
  return runSeriesWith(settings, async (home) => {
    const options = { redact: true };
    const port = await findFreefall(home, options);
    const send = (request, ms) => ask(home, port, request, ms, options);
    const page = await startPage({ series: true });
    return { send, page };
  });
}

// The recording tests supply both endpoints together, with no fallback to a real controller.
export async function runSeriesWith(
  { home, openPage, seed, onRow = () => {}, timeoutMs = 30_000 },
  connect,
) {
  const plan = planSeries(seed);
  const { send, page } = await connect(home);
  const start = performance.now();
  const rows = [];
  let fixture;
  let highestSeq = -1;
  const observe = async (until) => {
    const remaining = Math.ceil(until - performance.now());
    if (remaining <= 0) throw new LabTimeout("Timed out waiting for the picture.");
    const frame = await send({ op: "observe" }, Math.min(LOOK_MS, remaining));
    const received = performance.now();
    if (frame?.mode !== "drive") throw new LabError("The series requires Drive throughout.");
    if (
      !Number.isSafeInteger(frame.seq) ||
      frame.seq < 0 ||
      frame.seq < highestSeq ||
      typeof frame.jpeg !== "string"
    )
      throw new LabError("Missing or regressing frame.");
    highestSeq = frame.seq;
    return { ...frame, received };
  };

  function beforeInput(report, index, expectedLayout) {
    ready(report, fixture);
    if (report.count !== index || report.hit !== (plan[index - 1]?.target ?? null))
      throw new LabError("Unexpected fixture activity.");
    if (expectedLayout && layout(report) !== expectedLayout)
      throw new LabError("The layout changed.");
    return report;
  }

  // Acquire two independent views before every action. This preparation is outside
  // the measured interval. Abort if the page advances without the runner's command.
  async function prepare(row, index) {
    const until = performance.now() + Math.min(6000, timeoutMs);
    let last;
    while (performance.now() < until) {
      const frame = await observe(until);
      const report = beforeInput(page.latest(), index, last?.layout);
      if (last && frame.seq === last.seq) {
        await delay(40);
        continue;
      }
      let line;
      try {
        const view = seriesView(readPicture(frame.jpeg), report);
        if (!view.matches(index, report.hit))
          throw new LabError("Missing the current fixture receipt.");
        line = command(view, row);
      } catch (error) {
        // During initial browser launch Freefall can still show the previous app.
        if (index !== 0 || last || !(error instanceof LabError)) throw error;
        await delay(50);
        continue;
      }
      if (last) {
        if (last.line !== line) throw new LabError("The target moved.");
        const now = beforeInput(await page.next(1500), index, last.layout);
        if (now.n <= report.n) throw new LabError("Missing a newer fixture report.");
        row.beforeSeq = frame.seq;
        return { line, layout: last.layout, n: now.n };
      }
      last = { seq: frame.seq, line, layout: layout(report) };
      await delay(40);
    }
    throw new LabError("Could not confirm two fresh pictures of the fixture.");
  }

  async function trial(row, index) {
    const { line, layout: expectedLayout, n } = await prepare(row, index);
    const before = beforeInput(page.latest(), index, expectedLayout);
    if (before.n < n) throw new LabError("The fixture report regressed.");
    const sent = performance.now();
    row.dispatchMs = sent - start;
    const elapsed = () => performance.now() - sent;
    // The control channel may reply later than the visual evidence. Never wait for
    // an acknowledgement to start observing, and never replay an uncertain command.
    const acknowledge = async () => {
      const replies = await send({ op: "act", lines: [line] }, timeoutMs);
      row.replyMs = elapsed();
      // Freefall can return "(ok, simulated)" or a nominal success with a readback
      // warning. Neither is a clean acknowledgement of this exact command.
      const reply = Array.isArray(replies) && replies.length === 1 ? replies[0] : null;
      if (reply !== line + " (ok)") {
        const reason = rejection(line, reply);
        row.rejected = reason !== undefined;
        throw new LabError(reason ?? "The command was not acknowledged as successful.");
      }
      row.ackMs = row.replyMs;
    };
    const evidence = async () => {
      const deadline = sent + timeoutMs;
      const check = () => {
        const report = ready(page.latest(), fixture);
        if (report.count === index) return;
        row.hit = report.hit;
        row.eventMs = report.receivedMs - sent;
        if (report.count !== index + 1 || report.hit !== row.target || row.eventMs < 0)
          throw new LabError("Unexpected target or number of events.");
      };
      while (performance.now() < deadline) {
        check();
        // A final short poll can expire as the overall budget runs out. Keep the
        // evidence already collected, but never mask a connection or parsing error.
        const finalPoll = deadline - performance.now() <= LOOK_MS;
        let frame;
        try {
          frame = await observe(deadline);
        } catch (error) {
          if (error instanceof LabTimeout && finalPoll && row.lastSeq !== null) break;
          throw error;
        }
        check();
        const previous = row.lastSeq ?? row.beforeSeq;
        row.lastSeq = frame.seq;
        if (frame.seq === previous) row.staleFrames += 1;
        else if (seriesView(readPicture(frame.jpeg), before).matches(index + 1, row.target)) {
          row.visibleMs = frame.received - sent;
          row.visibleSeq = frame.seq;
          // The current Freefall protocol gives no frame source clock.
          if (Number.isFinite(frame.capturedAtMs)) {
            row.captureMs = frame.capturedAtMs;
            row.sourceTimestampMissing = false;
          }
          break;
        } else row.unrelatedFrames += 1;
        if (row.rejected) break;
        await delay(30);
      }
      if (row.visibleMs === null) {
        if (row.unrelatedFrames > 0)
          throw new LabError("Newer pictures did not show the requested target and action number.");
        if (row.staleFrames > 0) throw new LabError("Only stale pictures arrived.");
        throw new LabError("No picture arrived before the deadline.");
      }
      if (row.hit === null) await page.waitFor((r) => r.escaped || r.count !== index, 1500);
      check();
      if (row.hit === null) throw new LabError("The fixture did not confirm the action.");
    };
    const [ack, visible] = await Promise.allSettled([acknowledge(), evidence()]);
    if (ack.status === "rejected") throw ack.reason;
    if (visible.status === "rejected") throw visible.reason;
    const final = ready(await page.next(1500), fixture);
    if (final.count !== index + 1 || final.hit !== row.target)
      throw new LabError("The fixture changed again.");
  }

  try {
    await openPage(page.url);
    const first = await page.waitFor(() => true, 15000);
    if (!first) throw new LabError("The fixture did not open.");
    fixture = { page: first.page, salt: first.salt };
    let passed = true;
    for (const [index, step] of plan.entries()) {
      const row = {
        version: 1,
        seed,
        trial: index + 1,
        ...step,
        result: "skip",
        correct: null,
        hit: null,
        beforeSeq: null,
        lastSeq: null,
        visibleSeq: null,
        staleFrames: 0,
        unrelatedFrames: 0,
        dispatchMs: null,
        replyMs: null,
        ackMs: null,
        rejected: false,
        eventMs: null,
        visibleMs: null,
        captureMs: null,
        sourceTimestampMissing: true,
      };
      if (passed) {
        try {
          await trial(row, index);
          row.correct = true;
          row.result = "ok";
        } catch (error) {
          if (!(error instanceof LabError)) throw error;
          row.correct = false;
          row.result =
            row.dispatchMs !== null && row.ackMs === null && !row.rejected ? "unknown" : "fail";
          row.reason =
            row.result === "unknown" ? "Action outcome uncertain. Do not retry." : error.message;
          passed = false;
        }
      }
      rows.push(row);
      onRow(row);
    }
    return { passed, rows };
  } finally {
    page.close();
  }
}
