import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { nestedCallsOf } from "./session-supervisor-utils.js";

type ResultMessage = Extract<AgentSession["messages"][number], { role: "toolResult" }>;
type StartEvent = Extract<AgentSessionEvent, { type: "tool_execution_start" }>;
type EndEvent = Extract<AgentSessionEvent, { type: "tool_execution_end" }>;

export interface StepEnd extends Pick<EndEvent, "toolCallId" | "isError" | "result"> {
  readonly runId: string | undefined;
  readonly timestamp: string;
}

type End = EndEvent & { readonly timestamp: string };

interface Step {
  readonly toolCallId: string;
  readonly parentToolCallId: string | undefined;
  /** The step around it, if that was running when this one began. */
  readonly parent: Step | undefined;
  readonly depth: number;
  readonly runId: string | undefined;
  /** Of a step that the model asked for. */
  message?: ResultMessage;
  /** Set while the end waits to be told. */
  end?: End;
}

const outermost = (step: Step): Step => (step.parent ? outermost(step.parent) : step);
const isInside = ({ parent }: Step, outer: Step): boolean =>
  parent !== undefined && (parent === outer || isInside(parent, outer));

/** What Pi says of each step that was stopped before it began, and some tools of one that ran. */
const ABORTED = "Operation aborted";

/** Pi times each step that it begins. */
const neverBegan = ({ isError, durationMs }: EndEvent) => isError && durationMs === undefined;

/** A tool can also give up a step of its own, without a Stop. A no has its own words. */
function wasGivenUp(end: EndEvent): boolean {
  const { content } = (end.result ?? {}) as { readonly content?: readonly { text?: unknown }[] };
  return neverBegan(end) && content?.length === 1 && content[0]?.text === ABORTED;
}

/**
 * When to tell how a step ended, and how. Pi puts its own words over the reason an extension gave
 * for not letting a step run, and the extension can only put that into the message that is saved:
 * that of the step, or of the outermost one around it. So such an end waits for that message. A step
 * with one that waits inside, at any depth, waits too: the message can change what it repeats of it,
 * and it ends after it. One that still runs when a step around it is told can only be told later: as
 * soon as it ends, if that message has come.
 *
 * A step is in the list from its start until its end is told, and is found there by its own ID and
 * that of the step around it: a model can give a step the ID that Pi gives to one inside another.
 */
export class StepEnds {
  private readonly untold: Step[] = [];
  /** Those the model asked for whose message can still come. */
  private outer: Step[] = [];

  start({ toolCallId, parentToolCallId }: StartEvent, runId: string | undefined): void {
    // If two have its ID, the first is the one the model asked for: those begin before any inside.
    const parent =
      parentToolCallId === undefined
        ? undefined
        : this.untold.find((step) => step.toolCallId === parentToolCallId && !step.end);
    const depth = parent ? parent.depth + 1 : 0;
    const step: Step = { toolCallId, parentToolCallId, parent, depth, runId };
    this.untold.push(step);
    if (parentToolCallId === undefined) this.outer.push(step);
  }

  /** The ends to tell now: this one, or none. */
  end(
    event: EndEvent,
    timestamp: string,
    signal: AbortSignal | undefined,
    runId: string | undefined,
  ): readonly StepEnd[] {
    const step = this.untold.find(
      ({ toolCallId, parentToolCallId, end }) =>
        toolCallId === event.toolCallId && parentToolCallId === event.parentToolCallId && !end,
    );
    if (!step) return [{ ...event, timestamp, runId }];
    step.end = { ...event, timestamp };
    const waits =
      this.outer.includes(outermost(step)) &&
      (this.untold.some((other) => other.end && isInside(other, step)) ||
        (step.parent ? wasGivenUp(event) : neverBegan(event) && signal?.aborted));
    return waits ? [] : this.tell([step]);
  }

  /** The ends that waited for this message. */
  message(message: ResultMessage): readonly StepEnd[] {
    // Pi sends them in the order of the steps, each after the end of its step.
    const step = this.outer.find(({ toolCallId }) => toolCallId === message.toolCallId);
    if (!step) return [];
    step.message = message;
    this.outer = this.outer.filter((other) => other !== step);
    return this.tell(this.untold.filter((inner) => inner.end && outermost(inner) === step));
  }

  /** The run is over, so no message comes any more. */
  over(): readonly StepEnd[] {
    this.outer = [];
    return this.tell(this.untold.filter(({ end }) => end));
  }

  /** Inner steps first. */
  private tell(steps: readonly Step[]): readonly StepEnd[] {
    return [...steps]
      .sort((one, other) => other.depth - one.depth)
      .flatMap((step) => {
        this.untold.splice(this.untold.indexOf(step), 1);
        return step.end ? [asSaved(step, step.end)] : [];
      });
  }
}

function asSaved({ runId, toolCallId, parent, ...step }: Step, end: End): StepEnd {
  const message = parent ? outermost(parent).message : step.message;
  if (!message) return { ...end, runId };
  if (!parent) return { ...end, runId, isError: message.isError, result: message };
  const kept = wasGivenUp(end)
    ? nestedCallsOf(message, message.toolCallId).find(({ id }) => id === toolCallId)?.keptOutput
    : undefined;
  return kept
    ? { ...end, runId, result: { ...(end.result as object), ...kept } }
    : { ...end, runId };
}
