// A clock change need not come with a resume event. Check it without waking the store.
const CLOCK_CHECK_MS = 60_000;

/** One wall-clock deadline. Relative timers alone can miss time spent asleep. */
export function scheduleTaskWake(
  at: string,
  power: NodeJS.EventEmitter | undefined,
  fire: () => void,
) {
  const due = Date.parse(at);
  let timer = arm();
  power?.on("resume", check);

  function arm() {
    const remaining = Math.max(0, due - Date.now());
    const timeout = setTimeout(check, Math.min(remaining, CLOCK_CHECK_MS));
    timeout.unref?.();
    return timeout;
  }

  function cancel() {
    clearTimeout(timer);
    power?.removeListener("resume", check);
  }

  function check() {
    if (Date.now() < due) {
      clearTimeout(timer);
      timer = arm();
      return;
    }
    cancel();
    fire();
  }

  return { at, cancel };
}
