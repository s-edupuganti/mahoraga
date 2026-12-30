import type { ScreenCompanionState } from "./mahoraga";
import type { ScreenMode } from "./screen-tools";
import type { ScreenSetupMode } from "./setup";

/** Main-process only. Pin a new immutable object per Pi call. Retire it on Stop,
 * supersession, mode change, or replacement of the controller or target.
 * An old call cannot become current again, even on the same port. */
export interface ScreenBinding {
  readonly driverId: string;
  readonly revision: number;
  readonly route: "raw" | "direct" | "delegated";
  readonly threadId: string;
  readonly requestId: string;
  readonly callId: string;
  readonly target: {
    /** Required by the current socket adapter, absent on a portless driver. */
    readonly port?: number;
    readonly build: string;
    readonly session: string;
    readonly generation: number;
    readonly mode: ScreenMode;
    readonly maxAgeMs: number;
  };
}

export interface ScreenStep {
  readonly binding: ScreenBinding;
  readonly lines: readonly [string, ...string[]];
  /** Absolute caller monotonic deadline, including observation time. */
  readonly deadlineMs: number;
  /** Opaque references when a step requires a particular target or observation. */
  readonly targetRef?: string;
  readonly observationRef?: string;
}

export type ScreenCaptureEvidence =
  | { readonly freshness: "unknown" }
  | {
      readonly freshness: "cached" | "newer" | "post-command";
      readonly frameId: string;
      /** Controller monotonic clock. Compare only with postedAtMs from that clock. */
      readonly capturedAtMs: number;
    };

export interface ScreenStopReceipt {
  readonly binding: ScreenBinding;
  readonly state: "requested" | "unknown" | "released";
}

/** No typed text, images, raw controller replies or user paths in receipts.
 * Acknowledgement, newer pixels and physical release are independent facts. */
export interface ScreenStepReceipt {
  readonly binding: ScreenBinding;
  readonly dispatch: "not-sent" | "partial" | "sent" | "unknown";
  /** Controller monotonic clock. Omit when the posting time is unknown. */
  readonly postedAtMs?: number;
  readonly lines: readonly ("acknowledged" | "refused" | "not-sent" | "unknown")[];
  readonly lastCompletedIndex: number | null;
  readonly capture: ScreenCaptureEvidence;
  readonly effect: "verified" | "mismatch" | "unverified";
  readonly stop?: ScreenStopReceipt;
  readonly reason?:
    "cancelled" | "stale" | "timeout" | "lost-ack" | "denied" | "unsupported" | "unknown";
}

/** The current adapter owns its MCP launch configuration. Other drivers
 * should not need a dummy subprocess to report readiness. */
export type ScreenDriverState =
  Exclude<ScreenCompanionState, { readonly status: "ready" }> | { readonly status: "ready" };

/** Cached lifecycle never authorizes a step. Keep transient observation
 * payloads out of durable receipts. Aborted status and observe calls reject
 * with the signal reason and discard any late reply. */
export interface ScreenDriver<Observation> {
  state(): ScreenDriverState;
  subscribe(listener: (state: ScreenDriverState) => void): () => void;
  readonly routes: ReadonlySet<ScreenBinding["route"]>;
  status(
    binding: ScreenBinding,
    signal: AbortSignal,
  ): Promise<{ readonly binding: ScreenBinding; readonly decision: ScreenStatusDecision }>;
  /** Empty screen_do is read-only. */
  observe(
    binding: ScreenBinding,
    signal: AbortSignal,
  ): Promise<{
    readonly binding: ScreenBinding;
    readonly capture: ScreenCaptureEvidence;
    readonly observation?: Observation;
  }>;
  /** Recheck policy and binding after approval and immediately before input.
   * Dispatch once through Pi's hooks. Abort before dispatch rejects with the
   * signal reason. Once dispatch may have begun, always resolve with a receipt,
   * including on abort, timeout or lost acknowledgement. Preserve known line
   * outcomes and mark uncertain ones unknown. Never replay uncertain input. */
  actAndObserve(
    step: ScreenStep,
    signal: AbortSignal,
  ): Promise<{ readonly receipt: ScreenStepReceipt; readonly observation?: Observation }>;
  /** Invalidate pending input first. Independent of the aborted step signal.
   * deadlineMs is an absolute deadline on the caller's monotonic clock.
   * Only verified key and pointer release may produce "released". */
  stopInput(
    binding: ScreenBinding,
    reason: "stop" | "cancelled" | "superseded" | "disconnected",
    deadlineMs: number,
  ): Promise<ScreenStopReceipt>;
}

/** Setup owns this handle. Never expose it as a Pi tool or automatically reopen. */
export interface ScreenUserControls {
  setMode(choice: ScreenSetupMode): Promise<void>;
  reopen(): Promise<void>;
}

export type ScreenStatusDecision =
  | "check_permission"
  | "unverified"
  | "wrong_port"
  | "disconnected"
  | "offline"
  | "legacy"
  | "unauthorized"
  | "unsupported"
  | "wrong_session"
  | "stale"
  | "denied"
  | "held"
  | "waiting"
  | "wrong_mode"
  | "unknown";

export interface ScreenStatusEvidence {
  readonly binding: ScreenBinding;
  readonly request: { readonly op: "status"; readonly probe: string };
  readonly port: number;
  /** Entire round trip on the caller's monotonic clock, in nonnegative whole
   * milliseconds. Round a fractional duration up with Math.ceil. */
  readonly elapsedMs: number;
  readonly reply: unknown;
  readonly unresolvedAction?: unknown;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function duration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** One image-free Drive probe. An adapter supplies the pinned binding, actual
 * responding port and full caller-side elapsed time. Never grants permission. */
export function checkDriveStatus(
  { binding, request, port, elapsedMs, reply, unresolvedAction }: ScreenStatusEvidence,
  current: ScreenBinding | undefined,
): ScreenStatusDecision {
  if (unresolvedAction !== undefined) return "unverified";
  if (!current || current !== binding) return "stale";
  const { target } = binding;
  if (request?.op !== "status" || target?.mode !== "drive") return "unknown";
  const ids = [
    binding.driverId,
    binding.threadId,
    binding.requestId,
    binding.callId,
    request.probe,
    target.session,
    target.build,
  ];
  if (!ids.every((id) => typeof id === "string" && id.trim())) return "unknown";
  if (
    !Number.isSafeInteger(binding.revision) ||
    binding.revision < 1 ||
    !Number.isSafeInteger(target.generation) ||
    target.generation < 1
  )
    return "unknown";
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port !== target.port)
    return "wrong_port";
  if (reply === null) return "disconnected";
  if (!record(reply) || Object.keys(reply).length !== 1) return "unknown";
  if (reply.offline === true) return "offline";
  if (reply.error === "unknown operation") return "legacy";
  if (reply.error === "unauthorized") return "unauthorized";
  if (!Object.hasOwn(reply, "value")) return "unknown";
  const value = reply.value;
  if (
    !record(value) ||
    value.protocol !== 1 ||
    !Array.isArray(value.capabilities) ||
    value.capabilities.length !== 1 ||
    value.capabilities[0] !== "status"
  )
    return "unsupported";
  if (value.session !== target.session) return "wrong_session";
  if (value.generation !== target.generation || value.probe !== request.probe) return "stale";
  if (value.build !== target.build) return "unknown";
  if (value.mode !== target.mode) return value.mode ? "wrong_mode" : "unknown";
  if (!duration(elapsedMs) || !duration(target.maxAgeMs)) return "unknown";
  if (elapsedMs > target.maxAgeMs) return "stale";
  // A current controller can explain why it cannot produce a fresh frame.
  if (value.blockedReason === "permission_denied") return "denied";
  if (value.blockedReason === "held") return "held";
  // Both a pending prompt and readiness still need a current frame.
  const { frameAgeMs } = value;
  if (!duration(frameAgeMs)) return "unknown";
  if (frameAgeMs + elapsedMs > target.maxAgeMs) return "stale";
  if (value.pendingConfirmation === true) return "waiting";
  // Reject extra fields as well as omissions. A new protocol must be reviewed.
  const expected = {
    protocol: 1,
    capabilities: value.capabilities,
    probe: request.probe,
    build: target.build,
    session: target.session,
    generation: target.generation,
    mode: target.mode,
    inputReady: true,
    takeoverReady: true,
    capture: "running",
    frameAgeMs,
    activeJob: null,
    pendingConfirmation: false,
    blockedReason: null,
  };
  return Object.keys(value).length === Object.keys(expected).length &&
    Object.entries(expected).every(
      ([key, wanted]) => Object.hasOwn(value, key) && value[key] === wanted,
    )
    ? "check_permission"
    : "unknown";
}
