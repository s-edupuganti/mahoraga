import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { oursIn } from "./pi-queue.js";

/**
 * Compatibility boundary for how Pi 1.12 starts a turn.
 *
 * A session streams from the moment that Pi prepares a turn. Pi does not tell whose turn that is, and
 * until the turn begins it holds in memory only what extensions show meanwhile.
 */
interface PiStart {
  readonly _promptPreflightCount?: number;
  readonly _pendingCustomMessages?: readonly object[];
}

/**
 * Whether Pi prepares a turn, no other prompt is on its way to it, and it holds nothing of anybody
 * else that it would save once that turn is over. A Pi that does not tell counts as no.
 *
 * What an extension puts aside for the next turn (`deliverAs: "nextTurn"`) does not count. Pi keeps
 * that in memory alone, also in a thread that does nothing, and waiting here would not save it.
 */
export function onlyPreparesTurn(session: AgentSession): boolean {
  const { _promptPreflightCount, _pendingCustomMessages } = session as unknown as PiStart;
  return (
    session.isStreaming &&
    _promptPreflightCount === 0 &&
    _pendingCustomMessages?.length === 0 &&
    session.agent.peekQueuedMessages().every((message) => oursIn(message) !== undefined)
  );
}
