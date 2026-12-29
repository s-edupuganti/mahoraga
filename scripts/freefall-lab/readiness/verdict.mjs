import { isDeepStrictEqual } from "node:util";

// A test oracle for the proposed Drive probe. No status result authorizes input.
export function verdict({ target, request, port, elapsedMs, reply, unresolvedAction }) {
  if (unresolvedAction !== undefined) return "unverified";
  if (request?.op !== "status" || target?.mode !== "drive") return "unknown";
  const ids = [request.probe, target.session, target.build];
  if (!ids.every((id) => typeof id === "string" && id.trim())) return "unknown";
  if (!Number.isSafeInteger(target.generation) || target.generation < 1) return "unknown";
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port !== target.port)
    return "wrong_port";
  if (reply === null) return "disconnected";
  if (!reply || Object.keys(reply).length !== 1) return "unknown";
  if (reply.offline === true) return "offline";
  if (reply.error === "unknown operation") return "legacy";
  if (reply.error === "unauthorized") return "unauthorized";
  const { protocol, capabilities, frameAgeMs, ...status } = reply.value ?? {};
  if (protocol !== 1 || !isDeepStrictEqual(capabilities, ["status"])) return "unsupported";
  if (status.session !== target.session) return "wrong_session";
  if (status.generation !== target.generation || status.probe !== request.probe) return "stale";
  if (status.blockedReason === "permission_denied") return "denied";
  if (status.blockedReason === "held") return "held";
  if (status.pendingConfirmation === true) return "waiting";
  if (status.mode && status.mode !== target.mode) return "wrong_mode";

  // Bound the whole round trip on the caller's clock. No clock synchronization needed.
  const ages = [elapsedMs, frameAgeMs, target.maxAgeMs];
  if (!ages.every((n) => Number.isSafeInteger(n) && n >= 0)) return "unknown";
  if (elapsedMs + frameAgeMs > target.maxAgeMs) return "stale";
  return isDeepStrictEqual(status, {
    probe: request.probe,
    build: target.build,
    session: target.session,
    generation: target.generation,
    mode: target.mode,
    inputReady: true,
    takeoverReady: true,
    capture: "running",
    activeJob: null,
    pendingConfirmation: false,
    blockedReason: null,
  })
    ? "check_permission"
    : "unknown";
}
