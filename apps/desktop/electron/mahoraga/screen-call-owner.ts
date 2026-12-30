import type { ScreenBinding } from "../../contracts/screen-driver";

type Identity = Omit<ScreenBinding, "revision">;
type Reason =
  "stop" | "disconnected" | "replaced" | "mode-changed" | "target-changed" | "superseded";

function pin(identity: Identity, revision: number): ScreenBinding | undefined {
  const { driverId, route, threadId, requestId, callId, target } = identity;
  if (!target || !Number.isSafeInteger(revision)) return;
  const { port, build, session, generation, mode, maxAgeMs } = target;
  if (
    ![driverId, threadId, requestId, callId, build, session].every(
      (id) => typeof id === "string" && id.trim(),
    ) ||
    !["raw", "direct", "delegated"].includes(route) ||
    !["dry-run", "guide", "background", "drive"].includes(mode) ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !Number.isSafeInteger(maxAgeMs) ||
    maxAgeMs < 0 ||
    (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
  )
    return;
  return Object.freeze({
    driverId,
    revision,
    route,
    threadId,
    requestId,
    callId,
    target: Object.freeze({
      ...(port === undefined ? {} : { port }),
      build,
      session,
      generation,
      mode,
      maxAgeMs,
    }),
  });
}

/** One owner for the screen across Pi routes. The caller supplies fresh, independent
 * identities and reports lifecycle changes. This never grants input or proves release. */
export function createScreenCallOwner() {
  let revision = 0;
  let active: { binding: ScreenBinding; controller: AbortController } | undefined;
  let pendingRevision: number | undefined;

  function invalidate(reason: Reason | "finished") {
    const old = active;
    active = undefined;
    revision++;
    old?.controller.abort(reason);
  }

  function begin(identity: Identity) {
    const next = revision + 1;
    invalidate("superseded");
    // Both the abort callbacks and the new identity source can synchronously
    // begin another call or Stop. Neither change can be undone by this begin.
    if (revision !== next) return;
    let binding: ScreenBinding | undefined;
    try {
      binding = pin(identity, next);
    } catch {
      return;
    }
    if (!binding || revision !== next) return;
    const controller = new AbortController();
    active = { binding, controller };
    return { binding, signal: controller.signal };
  }

  function current() {
    return {
      binding: active?.binding,
      unresolvedAction: pendingRevision !== undefined ? true : undefined,
    };
  }

  /** Mark a possible dispatch before attempting input, after the ordinary policy checks. */
  function beginInput(binding: ScreenBinding) {
    if (!active || active.binding !== binding || pendingRevision !== undefined) return false;
    pendingRevision = binding.revision;
    return true;
  }

  /** Supply an outcome only on independent proof. An acknowledgement, Stop,
   * or a later healthy probe cannot settle an uncertain action. */
  function finish(binding: ScreenBinding, outcome?: "not-sent" | "effect-verified") {
    if (!active || active.binding !== binding) return;
    if (
      pendingRevision === binding.revision &&
      (outcome === "not-sent" || outcome === "effect-verified")
    )
      pendingRevision = undefined;
    invalidate("finished");
  }

  // retire is for owner-wide lifecycle changes. Per-call callbacks use finish.
  return { begin, current, retire: (reason: Reason) => invalidate(reason), beginInput, finish };
}
