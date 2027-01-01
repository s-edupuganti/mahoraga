import { expect, test } from "@playwright/test";
import { builtInReply } from "../../contracts/built-in-screen-reply";
import {
  BUILT_IN_SCREEN_BATCH_TOOL,
  BUILT_IN_SCREEN_TOOLS,
  builtInScreenLooks,
  builtInScreenToolName,
} from "../../contracts/screen-driver-tools";
import { screenOutcomeOf } from "../../contracts/screen-outcome";
import { screenRowWords } from "../../contracts/screen-words";
import {
  BATCH_DONE,
  CHROME_READ,
  CLICKED,
  DID_NOT_ACT,
  DONE_SENTENCES,
  INTERRUPTED,
  KEYS_SENT,
  MAY_HAVE_ACTED,
  NO_FOREGROUND,
  SENTENCES_VERSION,
} from "./screen-driver-results";

const said = (...texts: readonly string[]) => ({
  content: texts.map((text) => ({ type: "text", text })),
});
const reading = (tool: string, text: string, isError = false, input: unknown = {}) =>
  builtInReply(tool, input, said(text), isError);
const came = (...given: Parameters<typeof reading>) => reading(...given)?.came;

const [FIRST_KEY, SECOND_KEY] = KEYS_SENT;
const key = { tool: "press_key", args: { key: "b", modifiers: ["cmd"] } };
const look = { tool: "get_window_state", args: {} };
const NO_EFFECT = FIRST_KEY.replace(
  "Sent, effect not verified:",
  "Sent, but probably had no effect:",
);
const PARTLY = FIRST_KEY.replace("Sent, effect not verified:", "Partly done:");
const NO_TAB = "refused (browser_tab_not_found): tab tab-1 is not known for target bt-1";

const broken = (at: number, total: number, ...lines: readonly string[]) =>
  [
    `run_steps: step ${at} of ${total} failed; ${at - 1} step(s) ran before it, ${total - at} not run`,
    ...lines,
  ].join("\n");
const batch = (text: string, steps: readonly unknown[], isError = false) =>
  reading("run_steps", text, isError, { steps });
const results = (...given: Parameters<typeof batch>) =>
  batch(...given)?.steps.map((step) => step.came);

test("the sentences are the packed driver's, so read them again in the source of a new one", async () => {
  const { screenDriver } = await import("../../scripts/build-screen-helper.mjs");
  expect(screenDriver.version).toBe(SENTENCES_VERSION);
});

test("every tool that does more than look is read as done by its own sentence, and its row says so", () => {
  const acting = BUILT_IN_SCREEN_TOOLS.filter(
    (tool) => tool !== BUILT_IN_SCREEN_BATCH_TOOL && !builtInScreenLooks(tool),
  );
  expect(Object.keys(DONE_SENTENCES).sort()).toEqual([...acting].sort());
  const withoutWords = ["agent_display", "set_agent_cursor"];
  for (const [tool, sentences] of Object.entries(DONE_SENTENCES)) {
    for (const sentence of sentences) {
      expect(came(tool, sentence), sentence).toBe("done");
      const step = {
        toolName: builtInScreenToolName(tool),
        input: {},
        status: "success",
        output: said(sentence),
      } as const;
      expect(screenOutcomeOf(step), sentence).toBe("ran");
      const unsure = /^(?:Screen step|Failed|Partly done)/;
      if (withoutWords.includes(tool)) continue;
      expect(screenRowWords(step), sentence).not.toMatch(unsure);
      expect(screenRowWords({ ...step, output: said("Something else.") }), tool).toMatch(unsure);
    }
  }
});

test("a tool's own sentence does not vouch for another tool", () => {
  expect(came("click", "ok")).toBe("unclear");
  expect(came("click", "Clipboard write succeeded as text;")).toBe("unclear");
  expect(came("summon_dragon", "ok")).toBe("unclear");
  expect(came("toString", "ok")).toBe("unclear");
  expect(came("summon_dragon", "✅ Done.")).toBe("done");
});

test("a reply that does not say done is partly done, unclear, refused or failed", () => {
  expect(came("press_key", PARTLY)).toBe("partly");
  expect(came("press_key", NO_EFFECT)).toBe("unclear");
  expect(came("press_key", "")).toBe("unclear");
  expect(
    came("set_window_frame", "The window frame did not settle at the requested geometry."),
  ).toBe("unclear");
  expect(came("browser_cdp", NO_TAB)).toBe("refused");
  expect(came("press_key", NO_FOREGROUND, true)).toBe("refused");
  expect(came("press_key", FIRST_KEY, true)).toBe("failed");
});

const RETRIED = "background delivery was refused, and the foreground retry failed: ";
for (const [file, sentences] of Object.entries(MAY_HAVE_ACTED)) {
  for (const sentence of sentences) {
    test(`an error after the step had begun is unclear: ${sentence} (${file})`, () => {
      expect(came("click", sentence, true)).toBe("unclear");
      expect(came("run_steps", sentence, true, { steps: [key] })).toBe("unclear");
      for (const line of [sentence, `${RETRIED}${sentence}`, `${sentence} (reason: gone)`]) {
        const text = broken(1, 2, `1. press_key ERROR (action): ${line}`);
        expect(batch(text, [key, key], true), line).toEqual({
          came: "unclear",
          steps: [{ came: "unclear", said: line }],
        });
      }
    });
  }
}

test("an error before anything was sent is still failed, and refused when it says so", () => {
  for (const sentence of DID_NOT_ACT) {
    expect(came("click", sentence, true), sentence).toBe("failed");
  }
  expect(came("click", `${INTERRUPTED} Nothing was done.`, true)).toBe("refused");
  expect(came("click", `the window "${INTERRUPTED}" is gone`, true)).toBe("failed");
});

test("a step that got no answer is unclear, also below Mahoraga's own words", () => {
  for (const words of [
    "MCP request timed out after 120000ms",
    "MCP request aborted",
    "MCP connection closed",
  ]) {
    for (const tool of ["click", "run_steps"]) {
      const input = { steps: [key] };
      expect(builtInReply(tool, input, said(words), true)?.came, words).toBe("unclear");
      expect(
        builtInReply(tool, input, said("This may have acted.", words), true)?.came,
        words,
      ).toBe("unclear");
    }
    expect(came("click", `This may have acted.\n${words}`, true), words).toBe("unclear");
    expect(builtInReply("list_windows", {}, said(words), true)).toBeUndefined();
  }
});

test("a step whose reply was not saved has no outcome, as in a thread opened again", () => {
  const step = { toolName: builtInScreenToolName("click"), input: {} };
  expect(screenOutcomeOf({ ...step, status: "success" })).toBeUndefined();
  expect(screenOutcomeOf({ ...step, status: "success", output: said("") })).toBe("unclear");
  expect(screenOutcomeOf({ ...step, status: "running" })).toBeUndefined();
});

test("a step that only looks came to nothing", () => {
  expect(reading("get_window_state", CHROME_READ)).toBeUndefined();
  expect(reading("get_window_state", "gone", true)).toBeUndefined();
  expect(batch("run_steps: 1/1 steps ok", [look])).toBeUndefined();
});

test("a batch is read step by step", () => {
  const two = `run_steps: 2/2 steps ok\n1. press_key ok: ${FIRST_KEY}\n2. press_key ok: ${SECOND_KEY}`;
  expect(batch(two, [key, key])).toEqual({
    came: "done",
    steps: [
      { came: "done", said: FIRST_KEY },
      { came: "done", said: SECOND_KEY },
    ],
  });
  expect(batch(BATCH_DONE, [{ click: { pid: 1663 } }])).toEqual({
    came: "done",
    steps: [{ came: "done", said: CLICKED }],
  });
  for (const [last, whole] of [
    [NO_EFFECT, "unclear"],
    [PARTLY, "partly"],
    [NO_TAB, "partly"],
  ] as const) {
    expect(batch(two.replace(SECOND_KEY, last), [key, key])?.came, last).toBe(whole);
  }
  expect(results(two.replace(/: [^:]*: performed.*$/, ""), [key, key])).toEqual([
    "done",
    "unclear",
  ]);
});

test("a batch whose reply does not fit its steps is unclear", () => {
  const one = `run_steps: 1/1 steps ok\n1. press_key ok: ${FIRST_KEY}`;
  expect(batch(one, [key])?.came).toBe("done");
  expect(batch(one, [key, key])?.came).toBe("unclear");
  expect(batch(one, [{ tool: "click", args: {} }])?.came).toBe("unclear");
  expect(batch(`Note\n${one}`, [key])?.came).toBe("unclear");
  expect(batch(one, ["press_key"])?.came).toBe("unclear");
  expect(reading("run_steps", one)?.came).toBe("unclear");
  const spoofed = `run_steps: 2/2 steps ok\n1. press_key ok: ${FIRST_KEY}\nobservation: no change (below)\n2. press_key ok: ${SECOND_KEY}`;
  expect(batch(spoofed, [key, key])?.came).toBe("unclear");
});

test("a look inside a batch went through when its line says ok, and the batch is read by the steps that act", () => {
  const seen = "window_id=1464 pid=19040 size=1312x844 elements=15";
  const three = `run_steps: 3/3 steps ok\n1. press_key ok: ${FIRST_KEY}\n2. get_window_state ok: ${seen}\n3. press_key ok: ${SECOND_KEY}`;
  const steps = [key, look, key];
  expect(batch(three, steps)).toEqual({
    came: "done",
    steps: [
      { came: "done", said: FIRST_KEY },
      { came: "done", said: seen },
      { came: "done", said: SECOND_KEY },
    ],
  });
  expect(batch(three.replace(`: ${seen}`, ""), steps)?.came).toBe("done");
  expect(batch(three.replace("2. get_window_state ok", "2. get_window_state"), steps)?.came).toBe(
    "unclear",
  );
  expect(batch(three.replace(SECOND_KEY, NO_EFFECT), steps)?.came).toBe("unclear");
  const lost = broken(
    2,
    3,
    `1. press_key ok: ${FIRST_KEY}`,
    "2. get_window_state ERROR (action): the window is gone",
  );
  expect(batch(lost, steps, true)?.came).toBe("partly");
});

test("a look that broke off did not act, whatever its error says", () => {
  for (const sentence of Object.values(MAY_HAVE_ACTED).flat()) {
    const text = broken(1, 2, `1. get_window_state ERROR (action): ${sentence}`);
    expect(batch(text, [look, key], true), sentence).toEqual({
      came: "failed",
      steps: [{ came: "failed", said: sentence }],
    });
  }
});

test("the look a batch ends with is not one of its steps, and a failed one undoes nothing", () => {
  const one = `run_steps: 1/1 steps ok\n1. press_key ok: ${FIRST_KEY}`;
  const seen = `${one}\nobservation: no change since s0000002a (below)`;
  const unseen = `${one}\nobservation: get_window_state ERROR: the window is gone`;
  for (const text of [seen, unseen]) {
    expect(batch(text, [key, look]), text).toEqual({
      came: "done",
      steps: [{ came: "done", said: FIRST_KEY }],
    });
  }
});

test("a batch that broke off is partly done once a step went through", () => {
  const ok = `1. press_key ok: ${FIRST_KEY}`;
  const error = "press_key ERROR (action): input interrupted: borrowed focus expired";
  const steps = Array.from({ length: 30 }, () => key);
  expect(batch(broken(2, 30, ok, `2. ${error}`), steps, true)).toEqual({
    came: "partly",
    steps: [
      { came: "done", said: FIRST_KEY },
      { came: "unclear", said: "input interrupted: borrowed focus expired" },
    ],
  });
  expect(batch(broken(1, 30, `1. ${error}`), steps, true)?.came).toBe("unclear");
  expect(batch(broken(2, 2, ok, `2. ${error}`), [key, key], true)?.came).toBe("partly");
  const gone = "press_key ERROR (action): the window is gone";
  expect(batch(broken(2, 30, ok, `2. ${gone}`), steps, true)?.came).toBe("partly");
  expect(batch(broken(1, 30, `1. ${gone}`), steps, true)?.came).toBe("failed");
  expect(
    batch(broken(1, 2, `1. press_key ERROR (action): ${NO_FOREGROUND}`), [key, key], true)?.came,
  ).toBe("refused");
  const nothingSeen = `1. press_key ok: ${NO_EFFECT}`;
  expect(batch(broken(2, 2, nothingSeen, `2. ${error}`), [key, key], true)?.came).toBe("unclear");
  expect(
    batch(
      "run_steps rejected before running anything: step 2 of the batch: `args` must be an object",
      [key, key],
      true,
    )?.came,
  ).toBe("refused");
});

test("a long report that the driver cut still says that the batch was partly done", () => {
  const ok = `1. press_key ok: ${FIRST_KEY}`;
  expect(
    results(broken(4, 4, ok, "2. press_key ok: Sent, eff"), [key, key, key, key], true),
  ).toEqual(["done", "unclear", "unclear", "failed"]);
  expect(batch(broken(4, 4, ok), [key, key, key, key], true)?.came).toBe("partly");
});
