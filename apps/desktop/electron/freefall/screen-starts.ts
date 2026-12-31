import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";

/** Pi's whole report when nothing but a server of this name is in it. */
const REPORT = new RegExp(
  `^MCP servers need attention:\\n {2}${SCREEN_MCP_SERVER_NAME}: failed: .*\\nRun /mcp to fix\\.$`,
);

type Wait = (stopped: AbortSignal) => Promise<void> | undefined;

/**
 * What the app has to know about the starts of the screen tools in each chat.
 *
 * Pi tells the person about every start that fails, and to run a command. The screen extension starts
 * its own server again, or tells the person itself, so that report is not for them. Another server can
 * have the same name, as in the person's own mcp.json, so a report is taken only for a start that the
 * extension expected one for, and only once.
 */
export class ScreenStarts {
  private readonly expected = new Map<string, number>();
  private readonly waits = new Map<string, Wait>();

  open(sessionId: string, wait: Wait): void {
    this.waits.set(sessionId, wait);
  }

  close(sessionId: string): void {
    this.waits.delete(sessionId);
    this.expected.delete(sessionId);
  }

  /** What a new message waits for before it goes to Pi, if anything. */
  wait(sessionId: string, stopped: AbortSignal): Promise<void> | undefined {
    return this.waits.get(sessionId)?.(stopped);
  }

  /** A start of the extension's own has begun in this session, and may fail. */
  expect(sessionId: string): void {
    this.expected.set(sessionId, (this.expected.get(sessionId) ?? 0) + 1);
  }

  /** That start did not fail, so no report comes. */
  cancel(sessionId: string): void {
    const left = (this.expected.get(sessionId) ?? 0) - 1;
    if (left > 0) this.expected.set(sessionId, left);
    else this.expected.delete(sessionId);
  }

  /** Whether the extension looks after what this notice says. */
  takes(sessionId: string, notice: string): boolean {
    if (!this.expected.has(sessionId) || !REPORT.test(notice)) return false;
    this.cancel(sessionId);
    return true;
  }
}
