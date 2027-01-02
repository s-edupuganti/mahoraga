import { createContext, useContext, useState, type ReactNode } from "react";
import {
  isModelFailureReason,
  MODEL_FAILURE_WORDS,
  type ModelFailureReason,
} from "@pi-gui/session-driver";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import type { TimelineActivity, TimelineTranscriptItem } from "../../../contracts/timeline-types";
import { useTranslation, type Translate } from "../../i18n";
import { findRefusedModel, refusedSentence, type RefusedModel } from "./model-refused-notice";

/** The account cannot use the model, so the row offers another one. */
export const MODEL_REFUSED: ReadonlySet<ModelFailureReason> = new Set([
  "modelMissing",
  "needsRetention",
]);

const KEY_REASONS: ReadonlySet<ModelFailureReason> = new Set([
  "noKey",
  "keyRefused",
  "signInFailed",
]);

/** The turn that ended without an answer, as the last thing in the thread. */
export interface FailedTurn {
  readonly rowId: string;
  readonly reason: ModelFailureReason;
  /** The agent did a step for the message before, so sending it again could have that done twice. */
  readonly stepsDone: boolean;
}

/** Why no answer came, if the row tells that. */
export function failureReason({ detail }: TimelineActivity): ModelFailureReason | undefined {
  return isModelFailureReason(detail) ? detail : undefined;
}

export function failedTurn(transcript: readonly TimelineTranscriptItem[]): FailedTurn | undefined {
  let failure: Omit<FailedTurn, "stepsDone"> | undefined;
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const item = transcript[index]!;
    if (item.kind === "message" && item.role === "user")
      return failure && { ...failure, stepsDone: false };
    if (item.kind === "tool") return failure && { ...failure, stepsDone: true };
    if (failure) continue;
    if (item.kind === "message") return undefined;
    const reason = item.kind === "activity" ? failureReason(item) : undefined;
    if (reason) failure = { rowId: item.id, reason };
  }
  return failure && { ...failure, stepsDone: true };
}

interface FailureHelp {
  readonly turn: FailedTurn | undefined;
  readonly nameOf: (providerId: string) => string;
  /** The chosen model is the one that was refused. */
  readonly refused: RefusedModel | undefined;
  /** With the ID of the failure's row, the message that got it is sent again as well. */
  readonly onSetModel: (provider: string, modelId: string, failureId?: string) => void;
  readonly onSendAgain: (() => void) | undefined;
  readonly onOpenProviders: () => void;
}

const FailureHelpContext = createContext<FailureHelp | undefined>(undefined);

/** The thread, in which the row about a missing answer has what a person can do about it. */
export function ModelFailureHelp({
  className,
  turn,
  runtime,
  provider,
  modelId,
  onSetModel,
  onOpenProviders,
  children,
}: {
  readonly className: string;
  readonly turn: FailedTurn | undefined;
  readonly runtime: RuntimeSnapshot | undefined;
  readonly provider: string | undefined;
  readonly modelId: string | undefined;
  readonly onSetModel: FailureHelp["onSetModel"];
  readonly onOpenProviders: () => void;
  readonly children: ReactNode;
}) {
  const canSendAgain = turn && !turn.stepsDone && provider && modelId;
  return (
    <FailureHelpContext.Provider
      value={{
        turn,
        nameOf: (id) => runtime?.providers.find((each) => each.id === id)?.name ?? id,
        refused:
          turn && MODEL_REFUSED.has(turn.reason)
            ? findRefusedModel(runtime, provider, modelId)
            : undefined,
        onSetModel,
        onSendAgain: canSendAgain ? () => onSetModel(provider, modelId, turn.rowId) : undefined,
        onOpenProviders,
      }}
    >
      <div className={className}>{children}</div>
    </FailureHelpContext.Provider>
  );
}

export function ModelFailureRow({
  item,
  reason,
}: {
  readonly item: TimelineActivity;
  readonly reason: ModelFailureReason;
}) {
  const { t } = useTranslation();
  const help = useContext(FailureHelpContext);
  const [open, setOpen] = useState(false);
  const provider = item.metadata ?? "";
  const words = t(`modelFailure.${reason}`, { provider: help?.nameOf(provider) ?? provider });
  if (item.tone !== "error") {
    return (
      <p className="model-failure" data-testid="model-retrying" role="status">
        {words} {t("modelFailure.retrying")}
      </p>
    );
  }

  const last = help?.turn?.rowId === item.id ? help : undefined;
  const replacement = last?.refused?.replacement;
  return (
    <div className="model-failure" data-reason={reason} data-testid="model-failure">
      <p role={last ? "status" : undefined}>
        {last?.refused && reason === "modelMissing" ? refusedSentence(t, last.refused) : words}
        {last?.turn?.stepsDone ? ` ${t("modelFailure.stepsDone")}` : null}
      </p>
      <div className="model-failure__actions">
        {last && KEY_REASONS.has(reason) ? (
          <button className="button button--secondary" type="button" onClick={last.onOpenProviders}>
            {t("modelFailure.openProviders")}
          </button>
        ) : null}
        {last && replacement ? (
          <button
            className="button button--secondary"
            type="button"
            onClick={() =>
              last.onSetModel(
                replacement.providerId,
                replacement.modelId,
                last.onSendAgain ? item.id : undefined,
              )
            }
          >
            {t(last.onSendAgain ? "modelRefused.switchAndResend" : "modelRefused.switch", {
              model: replacement.label,
            })}
          </button>
        ) : null}
        {last?.onSendAgain && !last.refused ? (
          <button className="button button--secondary" type="button" onClick={last.onSendAgain}>
            {t("modelFailure.sendAgain")}
          </button>
        ) : null}
        <button
          aria-expanded={open}
          className="model-failure__toggle"
          type="button"
          onClick={() => setOpen(!open)}
        >
          {t("modelFailure.details")}
        </button>
      </div>
      {open ? <pre className="model-failure__details">{item.label}</pre> : null}
    </div>
  );
}

/** The driver's English sentence about a message that is in the box again, in the app's language. */
export function sentenceInBox(t: Translate, error: string): string {
  for (const reason of KEY_REASONS) {
    const [before = "", after = ""] = MODEL_FAILURE_WORDS[reason].split("{provider}");
    if (error.startsWith(before) && error.endsWith(after))
      return t(`modelFailure.${reason}`, {
        provider: error.slice(before.length, error.length - after.length),
      });
  }
  return error;
}
