import type {
  ScreenBinding,
  ScreenCaptureEvidence,
  ScreenDriver,
  ScreenStep,
  ScreenStepReceipt,
} from "../../contracts/screen-driver";
import type { createScreenCallOwner } from "./screen-call-owner";

type Owner = ReturnType<typeof createScreenCallOwner>;
type Line = ScreenStepReceipt["lines"][number];
type Reason = ScreenStepReceipt["reason"];
interface Hooks {
  now(): number;
  /** Check live policy and any required target and observation references synchronously. */
  allowed(step: ScreenStep): boolean;
  approve(step: ScreenStep, signal: AbortSignal): Promise<boolean>;
  /** One immediate Pi dispatch. Report normalized, ordered evidence as it arrives. */
  dispatch(
    step: ScreenStep,
    signal: AbortSignal,
    report: (binding: ScreenBinding, index: number, outcome: Line) => void,
  ): Promise<Pick<ScreenStepReceipt, "binding" | "capture">>;
}

// No post-command claim without an independently bound posting time. Only
// opaque frame tokens may be copied out of the transient hook result.
function readCapture(value: ScreenCaptureEvidence): ScreenCaptureEvidence | undefined {
  const { freshness } = value;
  if (freshness === "unknown") return { freshness };
  if (freshness !== "newer" && freshness !== "cached") return;
  const { frameId, capturedAtMs } = value;
  if (
    typeof frameId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(frameId) ||
    !Number.isFinite(capturedAtMs) ||
    capturedAtMs < 0
  )
    return;
  return { freshness, frameId, capturedAtMs };
}

// A binding is one call, even across wrappers. Reserve it before the input
// getter can reenter, but never spend it on someone else's step.
const attempted = new WeakSet<ScreenBinding>();
function claim(binding: ScreenBinding, input: ScreenStep) {
  if (attempted.has(binding)) return false;
  attempted.add(binding);
  let matches = false;
  try {
    matches = input.binding === binding;
    return matches;
  } finally {
    if (!matches) attempted.delete(binding);
  }
}

/** Dormant. The owner holds any possible dispatch until independent resolution.
 * Even a fully acknowledged batch and newer picture cannot settle its effect. */
export function createScreenDispatch(
  owner: Owner,
  { binding, signal: lifetime }: NonNullable<ReturnType<Owner["begin"]>>,
  { now, allowed, approve, dispatch }: Hooks,
): ScreenDriver<never>["actAndObserve"] {
  return async (input, signal) => {
    signal.throwIfAborted();
    const claimed = owner.current().binding === binding && claim(binding, input);
    const step = Object.freeze({
      binding,
      lines: Object.freeze([...input.lines] as const),
      deadlineMs: input.deadlineMs,
      targetRef: input.targetRef,
      observationRef: input.observationRef,
    });
    const { deadlineMs, lines } = step;
    const known: Line[] = lines.map(() => "unknown");
    const timeout = new AbortController();
    const until = AbortSignal.any([signal, lifetime, timeout.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let interrupt!: () => void;
    const interrupted = new Promise<undefined>((resolve) => {
      interrupt = () => resolve(undefined);
    });
    let conflict = false;
    let sent = false;
    let closed = false;
    let previous = 0;
    let clockFailure: "timeout" | "unknown" | undefined;

    const failClock = (reason: "timeout" | "unknown") => {
      clockFailure ??= reason;
      // Abort invokes listeners synchronously. Reentrant reports must see the failure.
      timeout.abort();
      return clockFailure;
    };
    const invalid = (): Reason => {
      if (clockFailure) return clockFailure;
      let clock: number;
      try {
        clock = now();
      } catch {
        return failClock("unknown");
      }
      // A report can reenter during now(). Never forget its first clock failure.
      if (clockFailure) return clockFailure;
      const current = owner.current();
      if (signal.aborted || (lifetime.aborted && lifetime.reason === "stop")) return "cancelled";
      if (
        lifetime.aborted ||
        current.binding !== binding ||
        (!sent && current.unresolvedAction !== undefined)
      )
        return "stale";
      if (
        timeout.signal.aborted ||
        !Number.isFinite(clock) ||
        clock < previous ||
        !Number.isFinite(deadlineMs) ||
        clock >= deadlineMs
      ) {
        return failClock("timeout");
      }
      previous = clock;
    };
    const finish = (
      reason?: Reason,
      capture: ScreenCaptureEvidence = { freshness: "unknown" },
      confirmedUnsent = false,
    ) => {
      if (!sent) signal.throwIfAborted();
      const last = known.lastIndexOf("acknowledged");
      const receipt: ScreenStepReceipt = {
        binding,
        dispatch:
          !sent || confirmedUnsent
            ? "not-sent"
            : last < 0
              ? "unknown"
              : !conflict && known.every((x) => x === "acknowledged")
                ? "sent"
                : "partial",
        lines: sent ? known.slice() : lines.map(() => "not-sent"),
        lastCompletedIndex: last < 0 ? null : last,
        capture,
        effect: "unverified",
        ...(reason ? { reason } : {}),
      };
      return { receipt };
    };

    try {
      if (!claimed) return finish(lifetime.reason === "stop" ? "cancelled" : "stale");
      const first = invalid();
      if (first) return finish(first);
      if (
        binding.target.mode !== "drive" ||
        binding.route === "raw" ||
        !lines.length ||
        lines.some((line) => typeof line !== "string" || !line.trim())
      )
        return finish("unsupported");
      if (allowed(step) !== true) return finish("denied");
      const before = invalid();
      if (before) return finish(before);
      until.addEventListener("abort", interrupt, { once: true });
      timer = setTimeout(
        () => timeout.abort(),
        Math.min(2_147_483_647, Math.ceil(deadlineMs - previous)),
      );
      const approved = await Promise.race([approve(step, until), interrupted]);
      const after = invalid();
      if (after) return finish(after);
      if (approved !== true || allowed(step) !== true) return finish("denied");

      let next = 0;
      const report: Parameters<Hooks["dispatch"]>[2] = (source, index, outcome) => {
        if (closed || invalid()) return;
        if (
          source !== binding ||
          index !== next ||
          index >= known.length ||
          !["acknowledged", "refused", "not-sent", "unknown"].includes(outcome)
        ) {
          // After a duplicate, even the previously claimed completion of that
          // line is no longer reliable. Keep only the uncontradicted prefix.
          if (source === binding && Number.isInteger(index) && index >= 0 && index < next)
            known.fill("unknown", index);
          conflict = true;
          return;
        }
        if (!conflict) known[next++] = outcome;
      };
      // No asynchronous gap or external callback between reservation and dispatch.
      const late = invalid();
      if (late || !owner.beginInput(binding)) return finish(late ?? "stale");
      sent = true;
      const end = await Promise.race([dispatch(step, until, report), interrupted]);
      const received = end?.binding === binding;
      let capture: ScreenCaptureEvidence | undefined;
      try {
        if (received && !clockFailure) capture = readCapture(end.capture);
      } catch {
        // An unreadable picture does not invalidate matching line evidence.
        capture = undefined;
      }
      // Reading the final evidence can itself cross the deadline or retire the call.
      const reason = invalid();
      if (reason) return finish(reason);
      if (!received || conflict) return finish("lost-ack");
      if (known.includes("unknown")) return finish("lost-ack", capture);
      const confirmedUnsent = known.every((x) => x === "not-sent");
      const outcome = known.includes("refused") ? "denied" : capture ? undefined : "unknown";
      return finish(outcome, capture, confirmedUnsent);
    } catch {
      return finish(invalid() ?? (sent ? "lost-ack" : "unknown"));
    } finally {
      closed = true;
      clearTimeout(timer);
      until.removeEventListener("abort", interrupt);
    }
  };
}
