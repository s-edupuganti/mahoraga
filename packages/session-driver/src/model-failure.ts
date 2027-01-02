/**
 * Why a model gave no answer, as far as what came back tells. The sentence is what a person reads;
 * the app's own copy has the same in every language it speaks.
 */
export const MODEL_FAILURE_WORDS = {
  noKey: "{provider} has no key or sign-in here yet. Add one in Providers.",
  keyRefused: "{provider} did not accept your key or sign-in. Check it in Providers.",
  signInFailed: "{provider} could not renew your sign-in. Sign in again in Providers.",
  notAllowed: "{provider} did not allow this request. Check your account there.",
  noCredit: "{provider} says your credit or spending limit is used up. Check your account there.",
  limitReached:
    "{provider} says you have reached your usage limit for now. Wait until it resets, or choose another model.",
  tooManyRequests: "{provider} got too many requests in a short time and needs a moment.",
  serverFailed: "{provider} has a problem right now and could not answer.",
  notReached: "{provider} could not be reached. Check your internet connection.",
  timedOut: "{provider} did not answer in time.",
  brokeOff: "{provider} was cut off before the answer was complete.",
  modelMissing: "{provider} says your account cannot use this model. Choose another one.",
  needsRetention:
    "{provider} offers this model only where it may keep data for 30 days, and your organization or workspace has that turned off. Choose another one.",
  tooLarge:
    "{provider} says this thread is too large for the model. Start a new one, or choose another model.",
  declined: "{provider} declined to answer this message. Say it in other words.",
  unknown: "No answer came, for a reason that Mahoraga does not recognize.",
} as const;

export type ModelFailureReason = keyof typeof MODEL_FAILURE_WORDS;

export interface ModelFailure {
  readonly reason: ModelFailureReason;
  /** The provider's ID. A person knows it by its name. */
  readonly provider: string;
}

export function isModelFailureReason(value: unknown): value is ModelFailureReason {
  return typeof value === "string" && Object.hasOwn(MODEL_FAILURE_WORDS, value);
}

export function modelFailureSentence(reason: ModelFailureReason, providerName: string): string {
  return MODEL_FAILURE_WORDS[reason].replace("{provider}", () => providerName);
}
