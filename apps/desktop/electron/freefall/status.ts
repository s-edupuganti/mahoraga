import { randomUUID } from "node:crypto";
import {
  checkDriveStatus,
  type ScreenBinding,
  type ScreenDriver,
  type ScreenStatusEvidence,
} from "../../contracts/screen-driver";

interface StatusSource {
  current(): { readonly binding?: ScreenBinding; readonly unresolvedAction?: unknown };
  /** One pinned exchange, including connection and decoding. No port discovery. */
  request(
    port: number,
    request: ScreenStatusEvidence["request"],
    signal: AbortSignal,
  ): Promise<Pick<ScreenStatusEvidence, "port" | "reply">>;
  now?: () => number;
}

/** Dormant until the controller and owner of per-call bindings are wired together.
 * A successful status only advances to Mahoraga's existing permission checks. */
export function createDriveStatus(source: StatusSource): ScreenDriver<unknown>["status"] {
  const now = source.now ?? (() => performance.now());
  return async (binding, signal) => {
    signal.throwIfAborted();
    const before = source.current();
    if (before.unresolvedAction !== undefined) return { binding, decision: "unverified" };
    if (before.binding !== binding) return { binding, decision: "stale" };
    const { target } = binding;
    const { port, maxAgeMs } = target;
    if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535)
      return { binding, decision: "wrong_port" };
    if (
      !Object.isFrozen(binding) ||
      !Object.isFrozen(target) ||
      target.mode !== "drive" ||
      !Number.isSafeInteger(maxAgeMs) ||
      maxAgeMs < 0
    )
      return { binding, decision: "unknown" };

    const request = Object.freeze({ op: "status", probe: randomUUID() });
    const start = now();
    if (!Number.isFinite(start) || start < 0) return { binding, decision: "unknown" };
    signal.throwIfAborted();
    // Do not rely on transport respecting cancellation. Use the same hard
    // ceiling as the companion even if a caller supplies a larger freshness budget.
    const limit = Math.min(5_000, maxAgeMs);
    const controller = new AbortController();
    const cancel = () => controller.abort(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    const deadline = setTimeout(() => controller.abort(), limit);
    let answer: Awaited<ReturnType<StatusSource["request"]>> | undefined;
    try {
      const interrupted = new Promise<undefined>((resolve) =>
        controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }),
      );
      answer = await Promise.race([interrupted, source.request(port, request, controller.signal)]);
    } catch {
      // Transport diagnostics may include local paths. Keep them out of receipts.
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener("abort", cancel);
    }
    signal.throwIfAborted();
    const after = source.current();
    const elapsed = now() - start;
    signal.throwIfAborted();
    if (after.unresolvedAction !== undefined) return { binding, decision: "unverified" };
    if (after.binding !== binding) return { binding, decision: "stale" };
    if (!Number.isFinite(elapsed) || elapsed < 0) return { binding, decision: "unknown" };
    if (controller.signal.aborted || elapsed > limit) return { binding, decision: "stale" };
    if (!answer) return { binding, decision: "disconnected" };
    const decision = checkDriveStatus(
      { binding, request, port: answer.port, reply: answer.reply, elapsedMs: Math.ceil(elapsed) },
      after.binding,
    );
    return { binding, decision };
  };
}
