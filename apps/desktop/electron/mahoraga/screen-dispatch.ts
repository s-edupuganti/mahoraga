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
  /** Per-call, one-way invalidation. The owner must synchronously abort this
   * signal on any policy, observation or target revocation, even a transient
   * one. An unrevoked signal is never sufficient to authorize dispatch. */
  readonly revoked: AbortSignal;
  now(): number;
  /** Read live policy and required references synchronously, without waiting or changing state. */
  allowed(step: ScreenStep): boolean;
  approve(step: ScreenStep, signal: AbortSignal): Promise<boolean>;
  /** One immediate Pi dispatch. Finish readiness work in approve before returning true.
   * Report normalized, ordered evidence as it arrives. */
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
  // A throwing getter cannot prove the step belongs to a different call.
  if (input.binding === binding) return true;
  attempted.delete(binding);
  return false;
}

/** Dormant. The owner holds any possible dispatch until independent resolution.
 * Even a fully acknowledged batch and newer picture cannot settle its effect. */
export function createScreenDispatch(
  owner: Owner,
  { binding, signal: lifetime }: NonNullable<ReturnType<Owner["begin"]>>,
  { now, allowed, approve, dispatch, revoked }: Hooks,
): ScreenDriver<never>["actAndObserve"] {
  return async (input, signal) => {
    let deadlineMs: number;
    let known: Line[] = [];
    const timeout = new AbortController();
    const until = AbortSignal.any([signal, lifetime, timeout.signal, revoked]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let interrupt!: () => void;
    const interrupted = new Promise<undefined>((resolve) => {
      interrupt = () => resolve(undefined);
    });
    let conflict = false;
    let foreign = false;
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
    const retired = (): Reason => {
      const current = owner.current();
      if (signal.aborted || (lifetime.aborted && lifetime.reason === "stop")) return "cancelled";
      if (lifetime.aborted || current.binding !== binding) return "stale";
      if (!sent && current.unresolvedAction !== undefined) return "unknown";
      if (timeout.signal.aborted) return "timeout";
      if (until.aborted) return "stale";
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
      const changed = retired();
      if (changed) return changed;
      if (
        !Number.isFinite(clock) ||
        clock < previous ||
        !Number.isFinite(deadlineMs) ||
        clock >= deadlineMs
      ) {
        return failClock("timeout");
      }
      previous = clock;
    };
    const allAcknowledged = () => known.every((x) => x === "acknowledged");
    const finish = (
      reason?: Reason,
      capture: ScreenCaptureEvidence = { freshness: "unknown" },
      confirmedUnsent = false,
    ) => {
      if (!sent) signal.throwIfAborted();
      const last = known.lastIndexOf("acknowledged");
      const complete = allAcknowledged();
      const receipt: ScreenStepReceipt = {
        binding,
        dispatch:
          !sent || confirmedUnsent
            ? "not-sent"
            : last < 0 || ((conflict || foreign) && complete)
              ? "unknown"
              : complete
                ? "sent"
                : "partial",
        lines: sent ? known.slice() : known.map(() => "not-sent"),
        lastCompletedIndex: last < 0 ? null : last,
        capture,
        effect: "unverified",
        ...(reason ? { reason } : {}),
      };
      return { receipt };
    };

    try {
      if (owner.current().binding !== binding || !claim(binding, input))
        return finish(lifetime.reason === "stop" ? "cancelled" : "stale");
      // Cancellation spends the matching attempt even before approval. Never
      // inspect its payload, and let finish preserve the reason on rejected claims.
      signal.throwIfAborted();
      const lines = Object.freeze([...input.lines] as const);
      known = lines.map(() => "unknown");
      deadlineMs = input.deadlineMs;
      const step = Object.freeze({
        binding,
        lines,
        deadlineMs,
        targetRef: input.targetRef,
        observationRef: input.observationRef,
      });
      const first = invalid();
      if (first) return finish(first);
      if (
        binding.target.mode !== "drive" ||
        binding.route === "raw" ||
        !lines.length ||
        lines.some((line) => typeof line !== "string" || !line.trim())
      )
        return finish("unsupported");
      // Even a denial or a failed policy read can outlive the call or its deadline.
      const checkPolicy = (): Reason => {
        let failure: Reason;
        try {
          if (allowed(step) !== true) failure = "denied";
        } catch {
          failure = "unknown";
        }
        return invalid() ?? failure;
      };
      const before = checkPolicy();
      if (before) return finish(before);
      until.addEventListener("abort", interrupt, { once: true });
      timer = setTimeout(
        () => timeout.abort(),
        Math.min(2_147_483_647, Math.ceil(deadlineMs - previous)),
      );
      const approved = await Promise.race([approve(step, until), interrupted]);
      const after = invalid();
      if (after) return finish(after);
      if (approved !== true) return finish("denied");
      const afterApproval = checkPolicy();
      if (afterApproval) return finish(afterApproval);

      let next = 0;
      const report: Parameters<Hooks["dispatch"]>[2] = (source, index, outcome) => {
        if (closed || invalid()) return;
        // A different binding invalidates the aggregate, but cannot advance
        // or erase the ordered evidence for this binding.
        if (source !== binding) {
          foreign = true;
          return;
        }
        if (
          index !== next ||
          index >= known.length ||
          !["acknowledged", "refused", "not-sent", "unknown"].includes(outcome)
        ) {
          // After a duplicate, even the previously claimed completion of that
          // line is no longer reliable. Keep only the uncontradicted prefix.
          if (Number.isInteger(index) && index >= 0 && index < next) known.fill("unknown", index);
          conflict = true;
          return;
        }
        if (!conflict) known[next++] = outcome;
      };
      // No injected callbacks between the final lifecycle check and reservation.
      const changed = checkPolicy();
      if (changed || !owner.beginInput(binding)) return finish(changed ?? "stale");
      sent = true;
      const end = await Promise.race([dispatch(step, until, report), interrupted]);
      const received = end?.binding === binding;
      if (end && !received) foreign = true;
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
      if (!received || conflict || foreign) return finish("lost-ack");
      if (known.includes("unknown")) return finish("lost-ack", capture);
      const confirmedUnsent = known.every((x) => x === "not-sent");
      const outcome = known.includes("refused") ? "denied" : capture ? undefined : "unknown";
      return finish(outcome, capture, confirmedUnsent);
    } catch {
      // Approval can reject after the deadline but before the timer runs.
      // Earlier setup failures may have no usable deadline to check.
      if (!sent) return finish((timer === undefined ? retired() : invalid()) ?? "unknown");
      const reason = invalid();
      const lost = conflict || foreign || !allAcknowledged();
      return finish(reason ?? (lost ? "lost-ack" : "unknown"));
    } finally {
      closed = true;
      clearTimeout(timer);
      until.removeEventListener("abort", interrupt);
    }
  };
}
