// One recorder per run. Only the scorer knows the expected answer.
// It can compare a proposal and record elapsed time. It cannot execute anything.
export function createRecorder(limitMs, clock = () => performance.now()) {
  if (!Number.isFinite(limitMs) || limitMs <= 0) throw new Error("Invalid deadline");
  const deadline = clock() + limitMs;
  const latencies = [];
  let current;
  let stopped = false;

  return {
    latencies,
    expect({ scene, revision, side }) {
      if (stopped) throw new Error("Recorder stopped");
      current = { scene, revision, side, started: clock() };
      latencies.push(null);
    },
    stop() {
      stopped = true;
    },
    record(proposal) {
      if (stopped) return "stopped";
      const now = clock();
      if (now >= deadline) return "late";
      if (
        !proposal ||
        typeof proposal !== "object" ||
        Array.isArray(proposal) ||
        !["scene", "revision", "side"].every((field) => Object.hasOwn(proposal, field)) ||
        Object.keys(proposal).length !== 3 ||
        !Number.isSafeInteger(proposal.scene) ||
        !Number.isSafeInteger(proposal.revision) ||
        !["left", "right"].includes(proposal.side)
      )
        return "invalid";
      if (!current || proposal.scene !== current.scene || proposal.revision !== current.revision) {
        return "stale";
      }
      if (proposal.side !== current.side) return "incorrect";
      if (latencies.at(-1) !== null) return "duplicate";
      latencies[latencies.length - 1] = Math.round((now - current.started) * 10) / 10;
      return "accepted";
    },
  };
}
