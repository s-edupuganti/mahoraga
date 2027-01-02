import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  modelFailureSentence,
  type ModelFailure,
  type ModelFailureReason,
  type SessionErrorInfo,
  type SessionTranscriptFailure,
} from "@pi-gui/session-driver";

/** Node's words for a file, and this app's own for a thread that cannot be saved. */
const OWN_ERROR = /^E[A-Z]+: |\bthis chat\b/;

/**
 * The status of the answer. Providers' libraries put it first, as in `401: …`, `401 …` or
 * `OpenAI API error (401): …`. Google and OpenRouter have it only inside what they sent.
 */
function statusIn(said: string): number | undefined {
  const status =
    /^(?:HTTP |[\w .-]{1,60} \()?([45]\d\d)(?:\)|:|\s|$)/.exec(said) ??
    /"(?:code|status)"\s*:\s*"?([45]\d\d)\b/.exec(said);
  return status ? Number(status[1]) : undefined;
}

/**
 * From what came back to what it means, the first that fits. What an account has used up comes as
 * 400, 402, 403 or 429, and a refused key as 400, 401 or 403, so words that leave no doubt count
 * before the status.
 */
const REASONS: readonly (readonly [ModelFailureReason, RegExp, ...number[]])[] = [
  ["noKey", /^No API key|^Provider is not configured/],
  [
    "noCredit",
    /insufficient[_ ](?:quota|balance|credits?|funds)|credit[_ ]balance|spend(?:ing)?[_ ]limit|(?:out of|no) (?:budget|credits)|billing_error|requires more credits|prepay(?:ment)? credits/i,
    402,
  ],
  [
    "limitReached",
    /usage[_ ]limit|UsageLimitError|RESOURCE_EXHAUSTED|current quota|[Qq]uota exceeded|usage_not_included/,
  ],
  [
    "tooLarge",
    /(?<!took )too (?:long|large)|context[_ ](?:length|window|size)|maximum (?:allowed )?(?:input|prompt|context) length|token count.*exceeds|exceeds max length|exceed(?:s|ed) (?:the limit of \d|model token limit)|reduce the length|too many tokens(?!.*(?:wait|per))|decoded body exceeds \d+ bytes|token limit exceeded|range of input length/i,
    413,
  ],
  [
    "tooManyRequests",
    /rate.?limit|too many requests|too many tokens|throttling|slow_down|ResourceExhausted/i,
    429,
  ],
  ["serverFailed", /overloaded|server_busy|high demand|at capacity|busy|temporarily unavailable/i],
  // Anthropic, to an account that keeps no data.
  ["needsRetention", /must have data retention enabled/],
  [
    "modelMissing",
    /model_not_found|no endpoints found|not_found_error.*"model: |\bmodels?\b.{0,120}\b(?:does not exist|not (?:be )?(?:found|exist|available|supported)|decommissioned|no longer available)|(?:unknown|invalid) model\b/i,
  ],
  [
    "signInFailed",
    /^Authentication failed for "|OAuth refresh(?! failed.*(?:fetch failed|ENOTFOUND|ECONN|timed? ?out))|OAuth auth derivation|invalid_grant/i,
  ],
  [
    "keyRefused",
    /(?:invalid|incorrect|wrong)[_ ](?:x-)?api[_ -]?key|api[_ ]key[_ ](?:not valid|invalid|was reported|has expired)|authentication[_ ](?:error|fails|token)|unauthenticated|unauthorized|invalid authentication|UnrecognizedClientException|security token/i,
    401,
  ],
  [
    "declined",
    /content[_ ]?(?:filter|policy)|content management policy|moderation|flagged|guardrail|refused to complete|stopped with: (?:sensitive|refusal|SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|RECITATION|IMAGE_(?:SAFETY|PROHIBITED_CONTENT|RECITATION))/i,
  ],
  ["notAllowed", /permission[_ ](?:error|denied)|access ?denied|unsupported_country/i, 403],
  ["timedOut", /timeout_error|DEADLINE_EXCEEDED/, 408, 504, 524],
  [
    "serverFailed",
    /(?:server|internal|model stream).?error|finish_reason: network_error|api_error|service.?(?:is.?)?unavailable|provider.?returned.?(?:an.?)?error|unable to forward upstream|upstream.?request.?failed/i,
  ],
];

/** How a connection fails. Inside an answer that did arrive the same words mean something else. */
const ON_THE_WAY: typeof REASONS = [
  // Nothing had come yet, whatever Pi adds to it, as in `Connection error.: other side closed`.
  ["notReached", /^Connection error|fetch failed/i],
  [
    "brokeOff",
    /terminated|ended (?:before|without)|stream (?:closed|ended|was interrupted|disconnected)|hang up|side closed|ECONNRESET|EPIPE|connection.?(?:was )?(?:lost|reset|closed)|websocket (?:closed|error|stream closed)|reset before headers|http\/?2|incomplete json|stream_read_error|canceled/i,
  ],
  [
    "notReached",
    /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENETDOWN|getaddrinfo|connection refused|network.?error|request to \S+ failed|certificate/i,
  ],
  ["timedOut", /time(?:d )?-?out/i],
];

const DECLINED = /refusal|content_filter|sensitive/;

/** Why there is no answer. `stop` is the provider's own word for how its reply ended. */
export function modelFailureReason(said: string, stop?: string): ModelFailureReason {
  if (stop && DECLINED.test(stop)) return "declined";
  const status = statusIn(said);
  const fits = ([, words, ...statuses]: (typeof REASONS)[number]) =>
    words.test(said) || (status !== undefined && statuses.includes(status));
  const found = REASONS.find(fits) ?? (status === undefined ? ON_THE_WAY.find(fits) : undefined);
  return found?.[0] ?? (status !== undefined && status >= 500 ? "serverFailed" : "unknown");
}

const HIDDEN = "•••";

/** How the names of what opens an account end: `api_key`, `refreshToken`, `client-secret`. */
const SECRET_NAME =
  "(?:key|token|secret|password|passwd|passphrase|authorization|credentials?|cookie|signature|jwt)(?: provided)?";
/** What is between the name and its value, also in JSON that is text in other JSON. */
const IS = String.raw`\\*["')]*\s*(?:[:=]|%3[AD])\s*`;

/** A value in quotes is hidden up to the same quotes, or to the end if those were cut off. */
const QUOTED_SECRET = new RegExp(
  String.raw`(${SECRET_NAME}${IS})(\\*["'])(?:(?!\2)(?:\\[\s\S]?|[^\\]))+(?:\2|$)`,
  "gi",
);
const LISTED_SECRETS = new RegExp(String.raw`(${SECRET_NAME}${IS})\[[^\]]*(?:\]|$)`, "gi");
const COOKIES = new RegExp(String.raw`(cookie${IS})(?!\s*[\\"'[])[^\r\n"]+`, "gi");
const PLAIN_SECRET = new RegExp(
  String.raw`(${SECRET_NAME}${IS})(?![\\"'[])((?:basic|bearer|digest|token|apikey)\s+)?[^\s"',;&}]{3,}[^\s"',;&}.]`,
  "gi",
);

/** What came back can repeat the key, in full or in part. */
export function withoutKeys(said: string): string {
  return (
    said
      .replace(/(\/\/)[^/\s@"]+@/g, `$1${HIDDEN}@`)
      .replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]*)?/g, HIDDEN)
      .replace(
        /\b(?:sk|pk|rk|gsk|xai|nvapi|csk|hf|fw|tgp|pplx|gh[a-z]|github_pat|glpat|xox[a-z])[-_][\w*.-]{3,}[\w*-]/g,
        HIDDEN,
      )
      .replace(/\b(?:AIza|ya29\.|AKIA|ASIA)[\w-]{8,}/g, HIDDEN)
      .replace(/(\bbearer\s+)[^\s"',;}]+/gi, `$1${HIDDEN}`)
      // `"apiKey":"…"`, `"x-api-key":["…"]`, `Your api key: …`, `?key=…`, `Key Hash (Token) = …`.
      .replace(QUOTED_SECRET, `$1$2${HIDDEN}$2`)
      .replace(LISTED_SECRETS, `$1[${HIDDEN}]`)
      .replace(COOKIES, `$1${HIDDEN}`)
      .replace(PLAIN_SECRET, `$1${HIDDEN}`)
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const textIn = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Tells a failed reply's error as one of its model, unless it is this app's own. */
export function describeModelFailure(error: SessionErrorInfo, reply: unknown): SessionErrorInfo {
  const provider = isRecord(reply) ? textIn(reply.provider) : undefined;
  if (!isRecord(reply) || provider === undefined) return error;
  if (error.code !== "ERROR") return error;
  const message = withoutKeys(error.message);
  // A provider can use the same words, so this is told without keys as well.
  if (OWN_ERROR.test(error.message)) return { ...error, message };
  return {
    ...error,
    message,
    modelFailure: {
      reason: modelFailureReason(error.message, textIn(reply.rawStopReason)),
      provider,
    },
  };
}

/** What a failure is called in the transcript. Part of an answer has the reply's own ID. */
export const failureId = (replyId: string) => `failure:${replyId}`;

/** The same for a reply in the thread's file. */
export function failureInThread(
  reply: Readonly<Record<string, unknown>>,
  createdAt: string,
): SessionTranscriptFailure | undefined {
  const [id, said] = [textIn(reply.id), textIn(reply.errorMessage)?.trim() || "Run failed"];
  if (id === undefined || reply.stopReason !== "error") return undefined;
  const { message, modelFailure } = describeModelFailure({ message: said, code: "ERROR" }, reply);
  return (
    modelFailure && { kind: "failure", id: failureId(id), createdAt, message, ...modelFailure }
  );
}

/** Pi's own words for a message that it did not begin with, which are about its terminal. */
const NOT_BEGUN: readonly (readonly [ModelFailureReason, RegExp])[] = [
  ["noKey", /^No API key found for (\S+?)\.(?:\s|$)/],
  ["signInFailed", /^Authentication failed for "([^"]+)"/],
];

export class NoAccessError extends Error {
  constructor(
    readonly failure: ModelFailure,
    providerName: string,
    cause: unknown,
  ) {
    super(modelFailureSentence(failure.reason, providerName), { cause });
  }
}

/** Says in plain words that a message was not sent for want of a key or a sign-in. */
export function plainSendError(
  error: unknown,
  providers: Pick<ModelRuntime, "getProvider">,
): unknown {
  const said = error instanceof Error ? error.message : "";
  for (const [reason, words] of NOT_BEGUN) {
    const provider = words.exec(said)?.[1];
    if (provider === undefined) continue;
    const name = providers.getProvider(provider)?.name ?? provider;
    return new NoAccessError({ reason, provider }, name, error);
  }
  return error;
}
