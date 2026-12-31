import { expect, test } from "@playwright/test";
import type { LostScreen } from "../../contracts/ipc";
import type { ScreenCompanionState } from "../../contracts/mahoraga";
import { createLostScreen } from "../../electron/application/lost-screen";

const READY = { status: "ready", mcp: { command: "/secret", args: [] } } as const;
const FAILED = { status: "failed", message: "Freefall did not open." } as const;

function setUp() {
  let tell = (_: ScreenCompanionState) => {};
  const told: (LostScreen | null)[] = [];
  const screen = createLostScreen(
    {
      state: () => ({ status: "stopped" }),
      subscribe: (listener) => {
        tell = listener;
        return () => {};
      },
    },
    (lost) => told.push(lost),
  );
  return { screen, told, becomes: (state: ScreenCompanionState) => tell(state) };
}

test("a Freefall that was never ready is not called closed", () => {
  const { screen, told, becomes } = setUp();
  expect(screen.current()).toBeNull();
  becomes({ status: "not-installed" });
  becomes({ status: "stopped" });
  expect(screen.current()).toBeNull();
  expect(told).toEqual([]);
  becomes(FAILED);
  expect(told).toEqual([{ status: "failed", since: expect.any(String) }]);
});

test("one loss keeps its time until the screen is back, and the next gets its own", async () => {
  const { screen, told, becomes } = setUp();
  becomes(READY);
  becomes({ status: "stopped" });
  const first = screen.current()?.since;
  await new Promise((resolve) => setTimeout(resolve, 5));
  becomes({ status: "starting" });
  becomes(FAILED);
  becomes({ ...FAILED, message: "Another reason." });
  becomes(READY);
  expect(told).toEqual([
    { status: "stopped", since: first },
    { status: "starting", since: first },
    { status: "failed", since: first },
    null,
  ]);
  becomes({ status: "needs-permission", missing: ["accessibility"] });
  expect(screen.current()).toMatchObject({ status: "needs-permission" });
  expect(screen.current()!.since > first!).toBe(true);
});

test("a Freefall whose permissions are not known is not said to wait for one", () => {
  const { screen, told, becomes } = setUp();
  becomes({ status: "needs-permission", missing: [] });
  becomes({ status: "needs-permission", missing: ["accessibility"] });
  becomes({ status: "needs-permission", missing: [] });
  // One loss, whatever is known about it.
  const { since } = screen.current()!;
  expect(told).toEqual([
    { status: "unproven", since },
    { status: "needs-permission", since },
    { status: "unproven", since },
  ]);
});
