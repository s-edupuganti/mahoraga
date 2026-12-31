import { expect, test } from "@playwright/test";
import { ScreenStarts } from "../../electron/freefall/screen-starts";

const report = (...servers: readonly string[]) =>
  ["MCP servers need attention:", ...servers.map((line) => `  ${line}`), "Run /mcp to fix."].join(
    "\n",
  );
const FAILED = "freefall: failed: MCP connection closed";

test("only a report that was expected in that chat is taken, and only once", () => {
  const reports = new ScreenStarts();
  expect(reports.takes("one", report(FAILED))).toBe(false);
  reports.expect("one");
  expect(reports.takes("two", report(FAILED))).toBe(false);
  expect(reports.takes("one", report(FAILED))).toBe(true);
  expect(reports.takes("one", report(FAILED))).toBe(false);
  reports.expect("one");
  reports.expect("one");
  reports.cancel("one");
  expect(reports.takes("one", report(FAILED))).toBe(true);
  expect(reports.takes("one", report(FAILED))).toBe(false);
  reports.expect("one");
  reports.close("one");
  expect(reports.takes("one", report(FAILED))).toBe(false);
});

test("a report that says anything else stays, also when one is expected", () => {
  const reports = new ScreenStarts();
  reports.expect("one");
  for (const notice of [
    report(FAILED, "docs: failed: no such file"),
    report("docs: needs sign-in", FAILED),
    report("config: mcp.json is not valid JSON", FAILED),
    report("docs: failed: freefall: failed"),
    report("freefall: needs sign-in"),
    report("my-freefall: failed: gone"),
    `${report(FAILED)}\nAnd more.`,
    "MCP failed to load: gone",
  ]) {
    expect(reports.takes("one", notice)).toBe(false);
  }
  expect(reports.takes("one", report(FAILED))).toBe(true);
});

test("a message waits only in a chat that is open, and for that chat's own tools", () => {
  const starts = new ScreenStarts();
  const asked: string[] = [];
  const { signal } = new AbortController();
  const wait = Promise.resolve();
  starts.open("one", (stopped) => {
    asked.push(stopped === signal ? "one" : "another signal");
    return wait;
  });
  expect(starts.wait("two", signal)).toBeUndefined();
  expect(asked).toEqual([]);
  expect(starts.wait("one", signal)).toBe(wait);
  expect(asked).toEqual(["one"]);
  starts.close("one");
  expect(starts.wait("one", signal)).toBeUndefined();
});
