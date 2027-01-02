import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { SessionQueuedMessage } from "@pi-gui/session-driver";
import { injectFileAttachmentPreamble } from "../session-supervisor-utils.js";

/**
 * Compatibility boundary for the queue of Pi 1.4.
 *
 * Pi lists what is in its queue only by its text, which can differ from what was put there, and
 * goes on listing a message that it took out, until it starts it. A summary can be made in
 * between, which takes long. So here the messages themselves are followed.
 */
interface PiQueues {
  readonly steeringQueue?: { readonly messages: readonly object[] };
  readonly followUpQueue?: { readonly messages: readonly object[] };
}

/** What stands in Pi for a message of ours, and which one that was. */
const inPi = new WeakMap<SessionQueuedMessage, object>();
const ours = new WeakMap<object, SessionQueuedMessage>();

/**
 * Puts a message at the end of Pi's queue. The caller does so one message at a time. An extension can
 * take long before Pi has it, so `maySend` is asked again in the moment in which it would.
 */
export async function queueInPi(
  session: AgentSession,
  message: SessionQueuedMessage,
  maySend: () => boolean,
): Promise<void> {
  const { agent } = session;
  const { mode, attachments } = message;
  const images = attachments?.flatMap((attachment) =>
    attachment.kind === "image"
      ? [{ type: "image" as const, data: attachment.data, mimeType: attachment.mimeType }]
      : [],
  );
  inPi.delete(message);
  const add = agent[mode];
  agent[mode] = (queued) => {
    if (!maySend()) return;
    inPi.set(message, queued);
    ours.set(queued, message);
    add.call(agent, queued);
  };
  try {
    await session[mode](injectFileAttachmentPreamble(message.text, attachments), images);
  } finally {
    agent[mode] = add;
  }
}

/** Pi took it out of its queue already, and starts it in a moment. */
export function isLeavingPi(session: AgentSession, message: SessionQueuedMessage): boolean {
  const queued = inPi.get(message);
  if (!queued || !session.isStreaming) return false;
  const { steeringQueue, followUpQueue } = session.agent as unknown as PiQueues;
  return ![steeringQueue, followUpQueue].some((queue) => queue?.messages.includes(queued));
}

/** The message of ours that one of Pi's messages stands for, if any. */
export function oursIn(message: object): SessionQueuedMessage | undefined {
  return ours.get(message);
}

/** For one that starts a turn of its own, for which Pi makes its message only then. */
export function standsFor(message: object, own: SessionQueuedMessage): void {
  ours.set(message, own);
}
