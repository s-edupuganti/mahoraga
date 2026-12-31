import { expect, test } from "@playwright/test";
import { BACK, SCREEN_ROUTES, screenDriverChecks } from "../helpers/screen-driver-conformance";
import {
  ALL_FAULTS,
  failures,
  FAULTS,
  synthetic,
  type Fault,
} from "../helpers/synthetic-screen-driver";

/** These are about what one method does to another. */
const NEEDS_BOTH: ReadonlySet<Fault> = new Set<Fault>([
  "status answers a call that was stopped",
  "observe answers a call that was stopped",
  "the stop waits for the step's answer",
  "the stop's receipt waits for the step's answer",
  "the stop follows the step's abort",
  "the stop takes twice its time while a step is out",
  "the stop retires its call a moment late",
  "the stop waits for an open read",
  "the stop without time left holds nothing back",
]);
const METHOD_OF: readonly (readonly [name: RegExp, method: string])[] = [
  [/^status/, "status"],
  [/^observe/, "observe"],
  [/^(the step|the end of its call)/, "actAndObserve"],
  [/^(the (second )?stop|only the reason stop)/, "stopInput"],
];

/** The first test that needs a group runs all of it, side by side: the checks mostly wait for their
 * turn, and each run has its own driver. */
const GROUP = 12;
const groups = new Map<number, ReturnType<typeof tryFaults>>();
async function tryFaults(faults: readonly Fault[]) {
  const tried = faults.map(async (fault) => {
    const create = () => synthetic(fault);
    const { said, failed } = await failures(create, "direct");
    // The other routes only repeat what failed. A correct driver runs every check on them.
    const elsewhere = await Promise.all(
      SCREEN_ROUTES.slice(1).map((route) => failures(create, route, failed)),
    );
    return [fault, { said, failed, elsewhere }] as const;
  });
  return new Map(await Promise.all(tried));
}
function tryFault(fault: Fault) {
  const at = ALL_FAULTS.indexOf(fault);
  const first = at - (at % GROUP);
  const group = groups.get(first) ?? tryFaults(ALL_FAULTS.slice(first, first + GROUP));
  groups.set(first, group);
  return group.then((said) => said.get(fault)!);
}

for (const fault of ALL_FAULTS)
  test(`it is caught when ${fault}`, async () => {
    const { said, failed, elsewhere } = await tryFault(fault);
    expect(said, "direct").toEqual(FAULTS[fault]);
    for (const other of elsewhere) expect(other.said, "delegated and raw").toEqual(said);

    const method = METHOD_OF.find(([name]) => name.test(fault))?.[1];
    if (method && !NEEDS_BOTH.has(fault))
      expect(
        failed.map(({ uses }) => uses.join()),
        "a driver with only this method is caught too",
      ).toContain(method);
  });

test("a fault on one route alone is caught there, and only there", async () => {
  for (const fault of [
    "the step is sent again when the connection fails",
    "the stop takes an acknowledgement for a release",
  ] as const)
    for (const faulty of SCREEN_ROUTES)
      for (const route of SCREEN_ROUTES)
        expect(
          (await failures(() => synthetic(fault, { route: faulty }), route)).said,
          `${fault} on ${faulty}, checked on ${route}`,
        ).toEqual(route === faulty ? FAULTS[fault] : {});
});

test("every check catches at least one of these faults", () => {
  const caught = new Set(Object.values(FAULTS).flatMap((checks) => Object.keys(checks)));
  expect(caught).toEqual(new Set([BACK, ...screenDriverChecks.map(({ name }) => name)]));
});
