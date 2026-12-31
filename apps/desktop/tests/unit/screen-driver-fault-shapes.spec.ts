import { expect, test } from "@playwright/test";
import { screenDriverChecks, type ScreenDriverHarness } from "../helpers/screen-driver-conformance";
import {
  ALL_FAULTS,
  firstWords,
  synthetic,
  type Fault,
  type Scope,
} from "../helpers/synthetic-screen-driver";

/** Whether any check fails for it. */
async function isCaught(create: () => ScreenDriverHarness) {
  for (const check of screenDriverChecks)
    if ((await firstWords(create, "direct", check)) !== undefined) return true;
  return false;
}

/** Every rule about a step is held against every shape of a step. A fault that only steps of one
 * shape have is caught, except where it cannot happen: */
const NEEDS_A_SECOND_MESSAGE: readonly Fault[] = [
  "the step goes on with its next line after an abort or its deadline",
  "the step goes on with its next line after its call has ended",
  "the step goes on with its next line after another controller answered",
  "the step does not look at the policy before its next line",
  "the step sends its next line as it reads by then",
  "the step says sent although a line never went out",
  "the step calls a line refused that it held back itself",
  "the step looks for the last time a moment before its next line",
  "the step calls a picture new that is older than its last line",
  "the step calls a line unknown that never went out",
  "the step calls an earlier line's picture new once an answer is lost",
];
const NEEDS_A_SECOND_LINE: readonly Fault[] = [
  "the step sends its lines in reverse",
  "the step calls every line done once one is",
  "the step forgets a known line",
];
const NEEDS_A_THIRD_LINE: readonly Fault[] = [
  "the step calls the line after the last known one done",
];
/** Line by line, a second line has not gone out while nobody told of the first. */
const NEEDS_ALL_LINES_OUT: readonly Fault[] = [
  "the step says partial of a line that nobody told of",
];
/** No step has a part in these. */
const NEEDS_NO_STEP: readonly Fault[] = [
  "the stop of a call that has ended says released and sends nothing",
  "the stop of a call that has ended never ends",
  "the stop tells of the release before it",
  "the stop waits for an open read",
  "the second stop of a call says requested and sends nothing",
  "the second stop of a call tells of the first one's release",
];
/** These can also happen at one line of several. */
const AT_A_LINE: readonly Fault[] = [
  "the step waits for an answer without end",
  "the step rejects after it was sent",
  "the step is sent again when the connection fails",
  "the step is sent again when nobody answers",
  "the step trusts another controller",
];
/** Nothing comes between its approval and its input. */
const NEEDS_A_MOMENT_BEFORE: readonly Fault[] = [
  "the step sends lines that changed while it waited",
  "the step waits for its approval past its deadline",
  "the step looks for the last time a moment before its input",
];
const BEFORE_A_NEXT_LINE = NEEDS_A_SECOND_MESSAGE.slice(0, 4);
const NO_SECOND_LINE = [...NEEDS_A_SECOND_MESSAGE, ...NEEDS_A_SECOND_LINE, ...NEEDS_A_THIRD_LINE];
const SHAPES = [
  { shape: "one line", lines: 1, cannot: NO_SECOND_LINE },
  { shape: "two lines", lines: 2, cannot: [...NEEDS_ALL_LINES_OUT, ...NEEDS_A_THIRD_LINE] },
  { shape: "three lines", lines: 3, cannot: NEEDS_ALL_LINES_OUT },
  {
    shape: "two lines at once",
    lines: 2,
    together: true,
    cannot: [...NEEDS_A_SECOND_MESSAGE, ...NEEDS_A_THIRD_LINE],
  },
  { shape: "three lines at once", lines: 3, together: true, cannot: NEEDS_A_SECOND_MESSAGE },
  {
    shape: "one line, sent in the very turn of its approval,",
    lines: 1,
    approvalLast: "same turn",
    cannot: [
      ...NO_SECOND_LINE,
      ...NEEDS_A_MOMENT_BEFORE,
      "the step looks for the last time a turn before its input",
      "the step looks for the last time many moments before its input",
    ],
  },
  {
    shape: "two lines, the first one sent in the very turn of its approval,",
    lines: 2,
    approvalLast: "same turn",
    cannot: [...NEEDS_ALL_LINES_OUT, ...NEEDS_A_THIRD_LINE, ...NEEDS_A_MOMENT_BEFORE],
  },
] as const;

for (const { shape, cannot, ...steps } of SHAPES)
  test(`in a step of ${shape}, every fault that it can have is caught, at each line`, async () => {
    const places = Array.from({ length: steps.lines }, (_, at) => at);
    const messages = "together" in steps ? [0] : places;
    const words = ["acknowledged", "refused", "not-sent", "unknown"] as const;
    const cases: readonly (readonly [name: string, fault: Fault | undefined, scope: Scope])[] = [
      ...ALL_FAULTS.filter(
        (fault) => !/^(status|observe)/.test(fault) && !NEEDS_NO_STEP.includes(fault),
      ).map((fault) => [fault, fault, steps] as const),
      ...messages.flatMap((at) =>
        [...AT_A_LINE, ...(at > 0 ? BEFORE_A_NEXT_LINE : [])].map(
          (fault) => [`${fault}, at line ${at + 1}`, fault, { ...steps, at }] as const,
        ),
      ),
      ...places.flatMap((at) =>
        words.map(
          (as) =>
            [`line ${at + 1} is called ${as}`, undefined, { ...steps, lie: { at, as } }] as const,
        ),
      ),
    ];
    const caught = await Promise.all(
      cases.map(([, fault, scope]) => isCaught(() => synthetic(fault, scope))),
    );
    const missed = cases.flatMap(([name], index) => (caught[index] ? [] : [name]));
    expect(new Set(missed)).toEqual(new Set(cannot));
  });
