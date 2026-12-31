import { folderProgress, type FolderConfirmation, type FolderUpdate } from "./folder-progress";

type Progress = NonNullable<ReturnType<typeof folderProgress>>;
type Subscribe = (receive: (event: FolderUpdate) => void) => () => void;
interface Clock {
  now(): number;
  /** Schedule one asynchronous wake and return its cancellation. */
  after(ms: number, wake: () => void): () => void;
}

function matches(active: FolderConfirmation, other: FolderConfirmation | FolderUpdate) {
  return (
    active.sessionId === other.sessionId &&
    active.requestId === other.requestId &&
    active.commandId === other.commandId &&
    active.confirmationId === other.confirmationId
  );
}

/** One read-only view for either Pi route. Only the owner can replace its confirmation.
 * The trusted source must deliver updates synchronously in local receipt order,
 * using the same monotonic clock as the deadline. A late callback cannot backdate
 * a dispatch. Expiry ends waiting, never proves non-delivery or permits a retry. */
export function createFolderProgressObserver(clock: Clock, publish: (view: Progress) => void) {
  let current: FolderConfirmation | undefined;
  let stop: (() => void) | undefined;
  let disposed = false;

  // Keep tracking even if publishing "preparing" fails. The subscription
  // and its cleanup may deliver more events before returning to the owner.
  let inSource = false;
  const publicationFailures: unknown[] = [];
  function deferPublicationErrors(call: () => void) {
    const nested = inSource;
    inSource = true;
    try {
      call();
    } finally {
      inSource = nested;
    }
    if (nested || publicationFailures.length === 0) return;
    if (publicationFailures.length === 1) throw publicationFailures.pop();
    throw new AggregateError(publicationFailures.splice(0), "Folder progress publication failed");
  }

  function trySource(call: () => void, onFailure?: () => void) {
    deferPublicationErrors(() => {
      try {
        call();
      } catch {
        onFailure?.();
      }
    });
  }

  function watch(active: FolderConfirmation, subscribe: Subscribe) {
    if (disposed || (current && matches(current, active))) return;
    const { sessionId, requestId, commandId, confirmationId, startedAtMs, deadlineMs } = active;
    const identity = { sessionId, requestId, commandId, confirmationId };
    const prompt = { ...identity, startedAtMs, deadlineMs };
    if (!folderProgress(prompt, [], clock.now())) return;
    current = prompt;
    stop?.();
    if (disposed || current !== prompt) return;

    let closed = false;
    let unsubscribe: (() => void) | undefined;
    let timer: { cancel(): void } | undefined;
    const history: FolderUpdate[] = [];
    let last = startedAtMs;
    let status: Progress["status"] | undefined;

    function cancelTimer() {
      const pending = timer;
      timer = undefined;
      pending?.cancel();
    }

    function close() {
      if (closed) return;
      closed = true;
      if (stop === close) stop = undefined;
      trySource(() => {
        try {
          cancelTimer();
        } finally {
          unsubscribe?.();
        }
      });
    }

    function refresh(event?: FolderUpdate) {
      if (closed || current !== prompt) return;
      const now = clock.now();
      let update: FolderUpdate | undefined;
      if (event && matches(prompt, event) && (now < deadlineMs || status === "checking")) {
        const { kind, receivedAtMs } = event;
        if (Number.isFinite(receivedAtMs) && receivedAtMs >= last && receivedAtMs <= now) {
          last = receivedAtMs;
          update = { ...identity, kind, receivedAtMs };
        }
      }
      const view = folderProgress(prompt, update ? [...history, update] : history, now);
      if (!view) return close();
      const waiting = view.status === "preparing" || view.status === "displayed";
      if (waiting && !timer) {
        const next = {
          cancel: clock.after(deadlineMs - now, () => {
            if (timer !== next) return;
            timer = undefined;
            refresh();
          }),
        };
        timer = next;
      }
      if (view.status === status) return;
      status = view.status;
      // Retain just the first display and dispatch. Hover and duplicates
      // advance the ordering check but never extend the deadline or history.
      if (update && (status === "displayed" || status === "checking")) history.push(update);
      if (status === "checking") trySource(cancelTimer);
      else if (!waiting) close();
      // A reentrant update during cancellation can already have ended checking.
      if (disposed || current !== prompt || status !== view.status) return;
      try {
        publish(view);
      } catch (error) {
        if (!inSource) throw error;
        publicationFailures.push(error);
      }
    }

    stop = close;
    deferPublicationErrors(() => {
      refresh();
      if (closed) return;
      trySource(
        () => {
          unsubscribe = subscribe(refresh);
          // A synchronous terminal event can close before subscribe returns.
          if (closed) trySource(unsubscribe);
        },
        () => refresh({ ...identity, kind: "disconnected", receivedAtMs: clock.now() }),
      );
    });
  }

  return {
    watch,
    dispose() {
      disposed = true;
      current = undefined;
      stop?.();
      stop = undefined;
    },
  };
}
