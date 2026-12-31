#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SHA_PATTERN = /^[0-9a-f]{40,64}$/i;
const EXPECTED_CHECK_RUN_NAME = "check";
const EXPECTED_CHECK_APP_SLUG = "github-actions";
const EXPECTED_WORKFLOW_PATH = ".github/workflows/check.yml";
const EXPECTED_WORKFLOW_NAME = "Check";
const EXPECTED_WORKFLOW_EVENT = "pull_request";
const PULL_REQUESTS_PAGE_SIZE = 25;
const INITIAL_CONTEXTS_PAGE_SIZE = 25;
const COMMIT_CONTEXTS_PAGE_SIZE = 100;
const MATCHING_PRS_PAGE_SIZE = 10;
export const MAX_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;
export const TREE_ONLY_CONFLICT_LABEL = "(tree-level conflict)";
const MAX_DIAGNOSTIC_LENGTH = 200;
const SENSITIVE_KEY_PATTERN =
  /(?:AUTH|TOKEN|SECRET|PASS|PWD|CRED|COOKIE|API_?KEY|SIGNATURE|PRIVATE|BEARER|SESSION|HEADER)/i;
const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]{2,}$/;
const AUTH_SCHEME_VALUE_PATTERN = /^(?:Bearer|Basic|Token|Digest|OAuth|ApiKey)\s+[^\s,;)\]]+/i;
const UNAMBIGUOUS_ASSIGNMENT_FOLLOW_PATTERN = /^(?:\s*$|\s*[,;)\]]|\s+[A-Za-z_][A-Za-z0-9_-]*=)/;
const DEFAULT_GIT = { file: "git", prefixArgs: [] };
const DEFAULT_GH = { file: "gh", prefixArgs: [] };
const VALID_CHECK_STATES = new Set(["passed", "pending", "unrun", "ambiguous", "failed"]);
const VALID_MERGEABLE_STATES = new Set(["MERGEABLE", "CONFLICTING", "UNKNOWN"]);
const VALID_BASE_CONFLICT_STATES = new Set(["clean", "conflicting", "unknown"]);
const FAILED_CHECK_CONCLUSIONS = new Set([
  "FAILURE",
  "CANCELLED",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
]);

const CHECK_RUN_FIELDS = `
  __typename
  ... on CheckRun {
    databaseId
    name
    status
    conclusion
    startedAt
    completedAt
    checkSuite {
      app {
        slug
      }
      branch {
        name
      }
      matchingPullRequests(first: ${MATCHING_PRS_PAGE_SIZE}) {
        totalCount
        nodes {
          number
          headRefName
        }
      }
      workflowRun {
        databaseId
        runNumber
        runAttempt
        event
        file {
          path
        }
        workflow {
          name
        }
      }
    }
  }
`;

const OPEN_PULL_REQUESTS_QUERY = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: ${PULL_REQUESTS_PAGE_SIZE}, after: $cursor) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        number
        headRefName
        headRefOid
        baseRefName
        baseRef {
          target {
            oid
          }
        }
        mergeable
        isDraft
        createdAt
        timelineItems(last: 1, itemTypes: [READY_FOR_REVIEW_EVENT, REOPENED_EVENT]) {
          nodes {
            __typename
            ... on ReadyForReviewEvent { createdAt }
            ... on ReopenedEvent { createdAt }
          }
        }
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                contexts(last: ${INITIAL_CONTEXTS_PAGE_SIZE}) {
                  pageInfo {
                    hasPreviousPage
                    startCursor
                  }
                  nodes {
                    ${CHECK_RUN_FIELDS}
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

const COMMIT_CONTEXTS_QUERY = `
query($owner: String!, $name: String!, $oid: GitObjectID!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        oid
        statusCheckRollup {
          contexts(last: ${COMMIT_CONTEXTS_PAGE_SIZE}, before: $cursor) {
            pageInfo {
              hasPreviousPage
              startCursor
            }
            nodes {
              ${CHECK_RUN_FIELDS}
            }
          }
        }
      }
    }
  }
}
`;

function stripAnsiAndControlChars(raw) {
  const text = String(raw ?? "");
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x1b && text[i + 1] === "[") {
      i += 2;
      while (i < text.length) {
        const c = text.charCodeAt(i);
        if (c >= 0x40 && c <= 0x7e) break;
        i += 1;
      }
      continue;
    }
    out += code < 0x20 || code === 0x7f ? " " : text[i];
  }
  return out;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactUnquotedAssignments(input) {
  let out = "";
  let pos = 0;
  const assignPattern = /\b([A-Za-z_][A-Za-z0-9_-]*)=/g;
  while (pos < input.length) {
    assignPattern.lastIndex = pos;
    const match = assignPattern.exec(input);
    if (!match) {
      out += input.slice(pos);
      break;
    }
    const key = match[1];
    const start = match.index;
    const valueStart = start + match[0].length;
    const isSensitive = ENV_KEY_PATTERN.test(key) || SENSITIVE_KEY_PATTERN.test(key);
    if (!isSensitive) {
      out += input.slice(pos, valueStart);
      pos = valueStart;
      continue;
    }
    const rest = input.slice(valueStart);
    if (rest.length === 0 || /^\s/.test(rest)) {
      return null;
    }
    if (rest[0] === '"' || rest[0] === "'" || rest[0] === "`") {
      return null;
    }
    const schemeMatch = AUTH_SCHEME_VALUE_PATTERN.exec(rest);
    const tokenMatch = /^[^\s,;)\]]+/.exec(rest);
    if (!schemeMatch && !tokenMatch) {
      return null;
    }
    const valueLen = schemeMatch ? schemeMatch[0].length : tokenMatch[0].length;
    const after = rest.slice(valueLen);
    if (!UNAMBIGUOUS_ASSIGNMENT_FOLLOW_PATTERN.test(after)) {
      return null;
    }
    out += input.slice(pos, start);
    out += "<env>";
    pos = valueStart + valueLen;
  }
  return out;
}

function sanitizeDiagnosticText(raw, { cwd, env } = {}) {
  let text = stripAnsiAndControlChars(raw).replace(
    /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi,
    "$1<redacted>@",
  );
  // Redact well-formed quoted assignments (including values with spaces) before partial patterns.
  text = text.replace(
    /\b[A-Za-z_][A-Za-z0-9_-]*=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g,
    "<env>",
  );
  // Any remaining assignment opening with a quote mark is unclosed -> omit ambiguous detail.
  if (/\b[A-Za-z_][A-Za-z0-9_-]*=['"`]/.test(text)) {
    return "";
  }
  // Redact quoted local paths (including paths with spaces).
  text = text.replace(/(['"`])(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)[^'"`]+\1/g, "$1<path>$1");
  // Unbalanced double quotes or backticks indicate ambiguous quoting -> omit detail.
  if ((text.match(/"/g)?.length ?? 0) % 2 !== 0 || (text.match(/`/g)?.length ?? 0) % 2 !== 0) {
    return "";
  }
  // Redact complete known paths (sorted longest-first) before unquoted assignment and partial
  // path passes so unquoted spaced paths collapse cleanly.
  const sensitivePaths = new Set();
  if (typeof cwd === "string" && cwd.length >= 3) {
    sensitivePaths.add(cwd);
    const resolvedCwd = resolve(cwd);
    sensitivePaths.add(resolvedCwd);
    try {
      sensitivePaths.add(realpathSync(resolvedCwd));
    } catch {
      // Directory may not exist (for example synthetic unit test paths).
    }
  }
  for (const key of ["HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "GIT_DIR", "GIT_WORK_TREE"]) {
    const value = env?.[key];
    if (typeof value === "string" && value.length >= 3) {
      sensitivePaths.add(value);
    }
  }
  for (const sensitive of [...sensitivePaths].sort((a, b) => b.length - a.length)) {
    const pattern = new RegExp(`${escapeRegExp(sensitive)}(?:[\\\\/][^\\s'"\`),;:]*)?`, "g");
    text = text.replace(pattern, "<path>");
  }
  const afterAssignments = redactUnquotedAssignments(text);
  if (afterAssignments === null) {
    return "";
  }
  text = afterAssignments;
  text = text.replace(
    /\bAuthorization\s*:\s*(?:Bearer|Basic|Token|Digest|OAuth|ApiKey)\s+[^\s,;)\]]+(?=\s*$|\s*[,;)\]])/gi,
    "<redacted>",
  );
  if (/\bAuthorization\s*:/i.test(text)) {
    return "";
  }
  text = text
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "<redacted>")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, "<redacted>")
    .replace(/\bfile:\/\/[^\s'"`),;:]+/gi, "<path>")
    .replace(/(^|[\s(=:,])(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)[^\s'"`),;:]+/g, "$1<path>")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > MAX_DIAGNOSTIC_LENGTH) {
    return `${text.slice(0, MAX_DIAGNOSTIC_LENGTH - 3).trimEnd()}...`;
  }
  return text;
}

function formatMergeTreeError(error, { cwd, env } = {}) {
  const detail =
    typeof error?.status === "number"
      ? `exit ${error.status}`
      : error?.signal
        ? `signal ${error.signal}`
        : error?.code
          ? `code ${error.code}`
          : "unknown error";
  const reason = sanitizeDiagnosticText(error?.stderr, { cwd, env });
  const message = reason
    ? `git merge-tree failed (${detail}): ${reason}`
    : `git merge-tree failed (${detail})`;
  return new Error(message, { cause: error });
}

export function conflictedFiles(
  ours,
  theirs,
  cwd = process.cwd(),
  { git = DEFAULT_GIT, env = process.env, maxBuffer = MAX_COMMAND_OUTPUT_BYTES } = {},
) {
  try {
    execFileSync(
      git.file,
      [
        ...git.prefixArgs,
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        ours,
        theirs,
      ],
      {
        cwd,
        env,
        encoding: "utf8",
        maxBuffer,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return [];
  } catch (error) {
    if (error.status === 1) {
      const lines = String(error.stdout ?? "")
        .trim()
        .split("\n")
        .filter(Boolean);
      if (lines.length >= 1 && SHA_PATTERN.test(lines[0])) {
        const files = [...new Set(lines.slice(1))];
        return files.length > 0 ? files : [TREE_ONLY_CONFLICT_LABEL];
      }
    }
    throw formatMergeTreeError(error, { cwd, env });
  }
}

function parseTimestamp(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing ${label} timestamp in pull request snapshot.`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ${label} timestamp (${value}) in pull request snapshot.`);
  }
  return ms;
}

function isPositiveSafeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function extractCheckRunOrder(run) {
  const wf = run?.checkSuite?.workflowRun;
  if (
    !isPositiveSafeInteger(run?.databaseId) ||
    !isPositiveSafeInteger(wf?.databaseId) ||
    !isPositiveSafeInteger(wf?.runNumber) ||
    !isPositiveSafeInteger(wf?.runAttempt)
  ) {
    return null;
  }
  return {
    runNumber: wf.runNumber,
    workflowRunId: wf.databaseId,
    runAttempt: wf.runAttempt,
    checkRunId: run.databaseId,
  };
}

function hasConsistentRunOrdering(orderedRuns) {
  for (let i = 0; i < orderedRuns.length; i += 1) {
    const a = orderedRuns[i];
    for (let j = i + 1; j < orderedRuns.length; j += 1) {
      const b = orderedRuns[j];
      if (a.order.runNumber === b.order.runNumber) {
        if (a.order.workflowRunId !== b.order.workflowRunId) return false;
        if (
          a.order.runAttempt !== b.order.runAttempt &&
          a.order.runAttempt < b.order.runAttempt !== a.order.checkRunId < b.order.checkRunId
        ) {
          return false;
        }
      } else {
        if (a.order.workflowRunId === b.order.workflowRunId) return false;
        const newerRunNumber = a.order.runNumber < b.order.runNumber;
        if (newerRunNumber !== a.order.workflowRunId < b.order.workflowRunId) {
          return false;
        }
      }
      if (a.order.checkRunId === b.order.checkRunId) {
        if (
          a.order.workflowRunId !== b.order.workflowRunId ||
          a.order.runAttempt !== b.order.runAttempt ||
          a.run.status !== b.run.status ||
          a.run.conclusion !== b.run.conclusion
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

function isNewerRunOrder(candidate, current) {
  if (candidate.runNumber !== current.runNumber) return candidate.runNumber > current.runNumber;
  if (candidate.runAttempt !== current.runAttempt) return candidate.runAttempt > current.runAttempt;
  return candidate.checkRunId > current.checkRunId;
}

function classifyCheckRunIdentity(run) {
  const suite = run?.checkSuite;
  const appSlug = suite?.app?.slug;
  if (typeof appSlug !== "string" || appSlug.length === 0) return "ambiguous";
  if (appSlug !== EXPECTED_CHECK_APP_SLUG) return "unrelated";

  const workflowRun = suite.workflowRun;
  const workflowPath = workflowRun?.file?.path;
  const workflowName = workflowRun?.workflow?.name;
  const workflowEvent = workflowRun?.event;
  if (
    typeof workflowPath !== "string" ||
    workflowPath.length === 0 ||
    typeof workflowName !== "string" ||
    workflowName.length === 0 ||
    typeof workflowEvent !== "string" ||
    workflowEvent.length === 0
  ) {
    return "ambiguous";
  }

  if (
    workflowPath === EXPECTED_WORKFLOW_PATH &&
    workflowName === EXPECTED_WORKFLOW_NAME &&
    workflowEvent === EXPECTED_WORKFLOW_EVENT
  ) {
    return "expected";
  }
  if (workflowPath === EXPECTED_WORKFLOW_PATH && workflowName !== EXPECTED_WORKFLOW_NAME) {
    return "ambiguous";
  }
  if (workflowPath !== EXPECTED_WORKFLOW_PATH && workflowName === EXPECTED_WORKFLOW_NAME) {
    return "ambiguous";
  }
  return "unrelated";
}

function classifyCheckRunPullAssociation(run, target) {
  const suite = run?.checkSuite;
  const matching = suite?.matchingPullRequests;
  if (
    !matching ||
    typeof matching.totalCount !== "number" ||
    !Number.isInteger(matching.totalCount) ||
    matching.totalCount <= 0 ||
    !Array.isArray(matching.nodes) ||
    matching.nodes.length !== matching.totalCount
  ) {
    return "ambiguous";
  }

  for (const pr of matching.nodes) {
    if (
      !pr ||
      typeof pr !== "object" ||
      !Number.isInteger(pr.number) ||
      pr.number <= 0 ||
      typeof pr.headRefName !== "string" ||
      pr.headRefName.length === 0
    ) {
      return "ambiguous";
    }
  }

  const hasSuiteBranch = suite.branch !== null && suite.branch !== undefined;
  const suiteBranchName = hasSuiteBranch ? suite.branch.name : null;
  if (hasSuiteBranch && (typeof suiteBranchName !== "string" || suiteBranchName.length === 0)) {
    return "ambiguous";
  }

  let owner;
  if (matching.nodes.length === 1) {
    owner = matching.nodes[0];
    if (hasSuiteBranch && suiteBranchName !== owner.headRefName) {
      return "ambiguous";
    }
  } else {
    if (!hasSuiteBranch) return "ambiguous";
    const byBranch = matching.nodes.filter((pr) => pr.headRefName === suiteBranchName);
    if (byBranch.length !== 1) return "ambiguous";
    owner = byBranch[0];
  }

  if (owner.number === target.number) {
    return owner.headRefName === target.headRefName ? "match" : "ambiguous";
  }
  return "other-pr";
}

function classifyCheckRuns(contexts, target) {
  if (!Array.isArray(contexts)) return "unrun";
  const sameName = contexts.filter(
    (node) => node?.__typename === "CheckRun" && node.name === EXPECTED_CHECK_RUN_NAME,
  );
  if (sameName.length === 0) return "unrun";

  const expectedRuns = [];
  for (const run of sameName) {
    const identity = classifyCheckRunIdentity(run);
    if (identity === "ambiguous") return "ambiguous";
    if (identity !== "expected") continue;
    const association = classifyCheckRunPullAssociation(run, target);
    if (association === "ambiguous") return "ambiguous";
    if (association === "match") expectedRuns.push(run);
  }
  if (expectedRuns.length === 0) return "unrun";
  const orderedRuns = [];
  for (const run of expectedRuns) {
    const order = extractCheckRunOrder(run);
    if (!order) return "ambiguous";
    orderedRuns.push({ run, order });
  }
  if (!hasConsistentRunOrdering(orderedRuns)) return "ambiguous";
  // Any non-completed run (queued, in progress, waiting, etc.) could still finish green.
  if (orderedRuns.some(({ run }) => run.status !== "COMPLETED")) return "pending";

  let latest = orderedRuns[0];
  for (const entry of orderedRuns.slice(1)) {
    if (isNewerRunOrder(entry.order, latest.order)) {
      latest = entry;
    }
  }
  if (!FAILED_CHECK_CONCLUSIONS.has(latest.run.conclusion)) {
    return "passed";
  }
  // If an older workflow execution was re-run after the newest workflow execution (higher
  // checkRunId) and its latest attempt passed, workflow order and check-ID order disagree on a
  // potentially qualifying passing check — fail closed as ambiguous.
  const latestPerWorkflow = new Map();
  for (const entry of orderedRuns) {
    const prev = latestPerWorkflow.get(entry.order.workflowRunId);
    if (!prev || isNewerRunOrder(entry.order, prev.order)) {
      latestPerWorkflow.set(entry.order.workflowRunId, entry);
    }
  }
  for (const entry of latestPerWorkflow.values()) {
    if (
      entry.order.checkRunId > latest.order.checkRunId &&
      !FAILED_CHECK_CONCLUSIONS.has(entry.run.conclusion)
    ) {
      return "ambiguous";
    }
  }
  return "failed";
}

function validateContextsConnection(contexts, prNumber) {
  if (
    !contexts ||
    !Array.isArray(contexts.nodes) ||
    !contexts.pageInfo ||
    typeof contexts.pageInfo.hasPreviousPage !== "boolean"
  ) {
    throw new Error(
      `Incomplete pull request snapshot: missing statusCheckRollup contexts pageInfo for #${prNumber}.`,
    );
  }
  return contexts;
}

function collectCheckContexts(commit, prNumber, fetchCommitContexts) {
  if (!("statusCheckRollup" in commit)) {
    throw new Error(
      `Incomplete pull request snapshot: missing statusCheckRollup for #${prNumber}.`,
    );
  }
  if (commit.statusCheckRollup === null) return [];

  let connection = validateContextsConnection(commit.statusCheckRollup?.contexts, prNumber);
  const allNodes = [...connection.nodes];
  const seenCursors = new Set();

  while (connection.pageInfo.hasPreviousPage) {
    const cursor = connection.pageInfo.startCursor;
    if (typeof fetchCommitContexts !== "function") {
      throw new Error(
        `Incomplete check context history for pull request #${prNumber}: cannot paginate earlier check contexts.`,
      );
    }
    if (typeof cursor !== "string" || cursor.length === 0 || seenCursors.has(cursor)) {
      throw new Error(
        `Incomplete check context history for pull request #${prNumber}: invalid or repeated context cursor.`,
      );
    }
    seenCursors.add(cursor);

    const payload = fetchCommitContexts(commit.oid, cursor);
    if (!payload || typeof payload !== "object") {
      throw new Error(
        `Incomplete check context history for pull request #${prNumber}: empty GraphQL response.`,
      );
    }
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const detail = payload.errors
        .map((error) => error?.message || "unknown GraphQL error")
        .join("; ");
      throw new Error(`Incomplete check context history for pull request #${prNumber}: ${detail}`);
    }
    const obj = payload.data?.repository?.object;
    if (!obj || typeof obj.oid !== "string" || obj.oid.toLowerCase() !== commit.oid.toLowerCase()) {
      throw new Error(
        `Stale snapshot for pull request #${prNumber}: commit ${commit.oid} could not be read for check context history.`,
      );
    }
    connection = validateContextsConnection(obj.statusCheckRollup?.contexts, prNumber);
    allNodes.push(...connection.nodes);
  }

  return allNodes;
}

function parsePullNode(node, fetchCommitContexts) {
  if (!node || typeof node !== "object") {
    throw new Error("Incomplete pull request snapshot: encountered non-object node.");
  }
  if (!Number.isInteger(node.number) || node.number <= 0) {
    throw new Error("Incomplete pull request snapshot: invalid pull request number.");
  }
  if (typeof node.headRefName !== "string" || node.headRefName.length === 0) {
    throw new Error(`Incomplete pull request snapshot: missing headRefName for #${node.number}.`);
  }
  if (typeof node.headRefOid !== "string" || !SHA_PATTERN.test(node.headRefOid)) {
    throw new Error(`Incomplete pull request snapshot: missing headRefOid for #${node.number}.`);
  }
  if (typeof node.baseRefName !== "string" || node.baseRefName.length === 0) {
    throw new Error(`Incomplete pull request snapshot: missing baseRefName for #${node.number}.`);
  }
  if (typeof node.mergeable !== "string" || !VALID_MERGEABLE_STATES.has(node.mergeable)) {
    throw new Error(
      `Incomplete pull request snapshot: missing or invalid mergeable state for #${node.number}.`,
    );
  }
  const rawBaseOid = node.baseRef?.target?.oid;
  const baseRefOid =
    typeof rawBaseOid === "string" && SHA_PATTERN.test(rawBaseOid) ? rawBaseOid : null;
  if (typeof node.isDraft !== "boolean") {
    throw new Error(`Incomplete pull request snapshot: missing draft state for #${node.number}.`);
  }
  const createdMs = parseTimestamp(node.createdAt, `createdAt for #${node.number}`);
  if (!Array.isArray(node.timelineItems?.nodes)) {
    throw new Error(
      `Incomplete pull request snapshot: missing timeline items for #${node.number}.`,
    );
  }
  let readyAt = null;
  if (!node.isDraft) {
    let latestReadyMs = createdMs;
    readyAt = node.createdAt;
    for (const event of node.timelineItems.nodes) {
      if (!event || typeof event !== "object") {
        throw new Error(
          `Incomplete pull request snapshot: invalid timeline event for #${node.number}.`,
        );
      }
      const eventMs = parseTimestamp(event.createdAt, `timeline event for #${node.number}`);
      if (eventMs >= latestReadyMs) {
        latestReadyMs = eventMs;
        readyAt = event.createdAt;
      }
    }
  }
  const commit = node.commits?.nodes?.[0]?.commit;
  if (!commit || typeof commit.oid !== "string" || !SHA_PATTERN.test(commit.oid)) {
    throw new Error(`Incomplete pull request snapshot: missing head commit for #${node.number}.`);
  }
  if (commit.oid.toLowerCase() !== node.headRefOid.toLowerCase()) {
    throw new Error(
      `Stale snapshot for pull request #${node.number}: headRefOid ${node.headRefOid} does not match latest commit ${commit.oid}.`,
    );
  }
  const contexts = collectCheckContexts(commit, node.number, fetchCommitContexts);
  return {
    number: node.number,
    headRefName: node.headRefName,
    headRefOid: node.headRefOid,
    baseRefName: node.baseRefName,
    baseRefOid,
    mergeable: node.mergeable,
    isDraft: node.isDraft,
    readyAt,
    conflictCheckState: classifyCheckRuns(contexts, {
      number: node.number,
      headRefName: node.headRefName,
    }),
  };
}

export function listOpenPullRequests(fetchPage, fetchCommitContexts) {
  const byNumber = new Map();
  const seenCursors = new Set();
  let cursor = null;

  for (;;) {
    const payload = fetchPage(cursor);
    if (!payload || typeof payload !== "object") {
      throw new Error("Incomplete pull request snapshot: empty GraphQL response.");
    }
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const detail = payload.errors
        .map((error) => error?.message || "unknown GraphQL error")
        .join("; ");
      throw new Error(`Failed to read open pull requests: ${detail}`);
    }
    const connection = payload.data?.repository?.pullRequests;
    const pageInfo = connection?.pageInfo;
    if (
      !connection ||
      !Array.isArray(connection.nodes) ||
      !pageInfo ||
      typeof pageInfo.hasNextPage !== "boolean"
    ) {
      throw new Error("Incomplete pull request snapshot: missing pullRequests page structure.");
    }
    for (const node of connection.nodes) {
      const parsed = parsePullNode(node, fetchCommitContexts);
      const existing = byNumber.get(parsed.number);
      if (
        existing &&
        (existing.headRefOid.toLowerCase() !== parsed.headRefOid.toLowerCase() ||
          existing.baseRefName !== parsed.baseRefName ||
          existing.baseRefOid !== parsed.baseRefOid ||
          existing.mergeable !== parsed.mergeable ||
          existing.isDraft !== parsed.isDraft ||
          existing.readyAt !== parsed.readyAt ||
          existing.conflictCheckState !== parsed.conflictCheckState)
      ) {
        throw new Error(
          `Stale snapshot: pull request #${parsed.number} changed during pagination.`,
        );
      }
      byNumber.set(parsed.number, parsed);
    }
    if (!pageInfo.hasNextPage) break;
    if (
      typeof pageInfo.endCursor !== "string" ||
      pageInfo.endCursor.length === 0 ||
      seenCursors.has(pageInfo.endCursor)
    ) {
      throw new Error("Incomplete pull request snapshot: invalid or repeated pagination cursor.");
    }
    seenCursors.add(pageInfo.endCursor);
    cursor = pageInfo.endCursor;
  }

  return [...byNumber.values()];
}

export function resolveOwnPull(allPulls, { own = 0, head, eventDraft } = {}) {
  const hasOwn = Number.isInteger(own) && own > 0;
  if (!hasOwn) {
    return { ownPull: undefined, others: allPulls };
  }
  const ownPull = allPulls.find((pull) => pull.number === own);
  if (!ownPull) {
    throw new Error(
      `Pull request #${own} was not found in the open pull request snapshot; failing closed.`,
    );
  }
  if (typeof ownPull.isDraft !== "boolean") {
    throw new Error(`Pull request #${own} is missing an authoritative draft state.`);
  }
  if (head !== undefined) {
    if (typeof head !== "string" || !SHA_PATTERN.test(head)) {
      throw new Error(`Invalid commit SHA (${head}) for pull request #${own}.`);
    }
    if (
      typeof ownPull.headRefOid !== "string" ||
      ownPull.headRefOid.toLowerCase() !== head.toLowerCase()
    ) {
      throw new Error(
        `Stale snapshot for pull request #${own}: snapshot head ${ownPull.headRefOid} does not match checked commit ${head}.`,
      );
    }
  }
  if (eventDraft !== undefined) {
    if (typeof eventDraft !== "boolean") {
      throw new Error(`Invalid event draft state (${eventDraft}) for pull request #${own}.`);
    }
    if (ownPull.isDraft !== eventDraft) {
      throw new Error(
        `Stale snapshot for pull request #${own}: event draft state (${eventDraft}) disagrees with live draft state (${ownPull.isDraft}).`,
      );
    }
  }
  return {
    ownPull,
    others: allPulls.filter((pull) => pull.number !== own),
  };
}

export function verifyFetchedHeads(pulls, heads) {
  for (const pull of pulls) {
    if (typeof pull.headRefOid !== "string" || !SHA_PATTERN.test(pull.headRefOid)) {
      throw new Error(
        `Incomplete pull request snapshot: missing headRefOid for #${pull.number} (${pull.headRefName}).`,
      );
    }
    const fetched = heads.get(pull.number);
    if (typeof fetched !== "string" || !SHA_PATTERN.test(fetched)) {
      throw new Error(
        `Stale snapshot: pull request #${pull.number} (${pull.headRefName}) was missing from fetched refs.`,
      );
    }
    if (fetched.toLowerCase() !== pull.headRefOid.toLowerCase()) {
      throw new Error(
        `Stale snapshot: pull request #${pull.number} (${pull.headRefName}) moved from ${pull.headRefOid} to ${fetched} between snapshot and ref fetch.`,
      );
    }
  }
}

export function classifyConflicts(pulls, conflictsWith, { own = 0, ownIsDraft, ownReadyAt } = {}) {
  const hasOwn = Number.isInteger(own) && own > 0;
  let ownReadyMs = null;
  if (hasOwn) {
    if (typeof ownIsDraft !== "boolean") {
      throw new Error(`Authoritative draft state is required for pull request #${own}.`);
    }
    if (!ownIsDraft) {
      ownReadyMs = parseTimestamp(ownReadyAt, `readyAt for #${own}`);
    }
  }

  const errors = [];
  const warnings = [];
  for (const pull of pulls) {
    if (hasOwn && pull.number === own) continue;
    if (hasOwn && typeof pull.isDraft !== "boolean") {
      throw new Error(`Authoritative draft state is required for pull request #${pull.number}.`);
    }
    const files = conflictsWith(pull);
    if (files.length === 0) continue;
    const list = files.join(", ");

    if (!hasOwn) {
      errors.push(
        `Pull request #${pull.number} (${pull.headRefName}) changes the same lines in: ${list}. Wait for #${pull.number} to merge, then merge main into this branch and resolve the conflict.`,
      );
      continue;
    }

    if (ownIsDraft) {
      errors.push(
        `Draft pull request #${own} changes the same lines as #${pull.number} (${pull.headRefName}) in: ${list}. Resolve the conflict before marking ready for review.`,
      );
      continue;
    }

    if (pull.isDraft) {
      warnings.push(
        `Warning: draft pull request #${pull.number} (${pull.headRefName}) also changes the same lines in: ${list}. It does not block this check.`,
      );
      continue;
    }

    if (!VALID_CHECK_STATES.has(pull.conflictCheckState)) {
      throw new Error(
        `Authoritative conflictCheckState is required for pull request #${pull.number}.`,
      );
    }

    const otherReadyMs = parseTimestamp(pull.readyAt, `readyAt for #${pull.number}`);
    const otherIsEarlier =
      otherReadyMs < ownReadyMs || (otherReadyMs === ownReadyMs && pull.number < own);
    if (pull.conflictCheckState === "passed") {
      errors.push(
        `Pull request #${pull.number} (${pull.headRefName}) already has a passing check and changes the same lines in: ${list}. Wait for #${pull.number} to merge, then merge main into this branch and resolve the conflict.`,
      );
    } else if (pull.conflictCheckState === "pending") {
      errors.push(
        `Pull request #${pull.number} (${pull.headRefName}) has a check currently in progress and changes the same lines in: ${list}. Wait for #${pull.number}'s check to finish before re-running this check.`,
      );
    } else if (pull.conflictCheckState === "unrun") {
      if (
        pull.baseConflictState !== undefined &&
        !VALID_BASE_CONFLICT_STATES.has(pull.baseConflictState)
      ) {
        throw new Error(
          `Invalid baseConflictState (${pull.baseConflictState}) for pull request #${pull.number}.`,
        );
      }
      const baseState = pull.baseConflictState ?? "unknown";
      const baseRefLabel = pull.baseRefName || "main";
      const baseFileNote =
        Array.isArray(pull.baseConflictFiles) && pull.baseConflictFiles.length > 0
          ? ` (${pull.baseConflictFiles.join(", ")})`
          : "";
      if (baseState === "conflicting") {
        if (otherIsEarlier) {
          errors.push(
            `Pull request #${pull.number} (${pull.headRefName}) became ready earlier and changes the same lines in: ${list}, but has an unresolved merge conflict against ${baseRefLabel}${baseFileNote} so its Check workflow cannot run. #${pull.number} must merge ${baseRefLabel} in and resolve its base conflict (or be converted to draft) before this pull request can proceed.`,
          );
        } else {
          warnings.push(
            `Warning: later ready pull request #${pull.number} (${pull.headRefName}) also changes the same lines in: ${list}, and has an unresolved merge conflict against ${baseRefLabel}${baseFileNote} so its Check workflow cannot run until #${pull.number} merges ${baseRefLabel} in. Merge this pull request first, then #${pull.number} can merge ${baseRefLabel} in and resolve its conflicts.`,
          );
        }
      } else if (baseState === "unknown") {
        errors.push(
          `Pull request #${pull.number} (${pull.headRefName}) has no completed Check workflow run yet on its current head (and its mergeability against ${baseRefLabel} is unresolved) and changes the same lines in: ${list}. Wait for #${pull.number}'s mergeability and Check workflow to settle before re-running this check.`,
        );
      } else {
        errors.push(
          `Pull request #${pull.number} (${pull.headRefName}) has no completed Check workflow run yet on its current head and changes the same lines in: ${list}. Wait for #${pull.number}'s check to finish before re-running this check.`,
        );
      }
    } else if (pull.conflictCheckState === "ambiguous") {
      errors.push(
        `Pull request #${pull.number} (${pull.headRefName}) has a check run with missing or ambiguous workflow identity or pull request association and changes the same lines in: ${list}. Keeping the conflict gate in place until the Check workflow identity is unambiguous.`,
      );
    } else if (otherIsEarlier) {
      errors.push(
        `Pull request #${pull.number} (${pull.headRefName}) became ready earlier and changes the same lines in: ${list}. Wait for #${pull.number} to merge, then merge main into this branch and resolve the conflict.`,
      );
    } else {
      warnings.push(
        `Warning: later ready pull request #${pull.number} (${pull.headRefName}) also changes the same lines in: ${list}. Merge this pull request first, then #${pull.number} can merge main in and resolve the conflict.`,
      );
    }
  }
  return { errors, warnings };
}

export function conflictErrors(pulls, conflictsWith, options) {
  return classifyConflicts(pulls, conflictsWith, options).errors;
}

export function parseFetchHead(content) {
  const heads = new Map();
  for (const line of content.split("\n")) {
    const match = /^([0-9a-f]{40,64})\t[^\t]*\t'(?:refs\/)?pull\/(\d+)\/head'/i.exec(line);
    if (match) {
      heads.set(Number(match[2]), match[1]);
    }
  }
  return heads;
}

function runCommand(
  command,
  args,
  { cwd = process.cwd(), env = process.env, maxBuffer = MAX_COMMAND_OUTPUT_BYTES } = {},
) {
  return execFileSync(command.file, [...command.prefixArgs, ...args], {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer,
  }).trim();
}

export function fetchPullHeads(
  pulls,
  cwd = process.cwd(),
  { git = DEFAULT_GIT, env = process.env, maxBuffer = MAX_COMMAND_OUTPUT_BYTES } = {},
) {
  if (pulls.length === 0) return new Map();
  const options = { cwd, env, maxBuffer };
  const refs = pulls.map((pull) => `pull/${pull.number}/head`);
  try {
    runCommand(git, ["fetch", "--quiet", "--no-tags", "origin", ...refs], options);
    const fetchHeadPath = resolve(
      cwd,
      runCommand(git, ["rev-parse", "--git-path", "FETCH_HEAD"], options),
    );
    const heads = parseFetchHead(readFileSync(fetchHeadPath, "utf8"));
    if (pulls.every((pull) => heads.has(pull.number))) {
      return heads;
    }
  } catch {
    // Fall back to individual fetches if one ref vanished or the batch failed.
  }
  const heads = new Map();
  for (const pull of pulls) {
    runCommand(
      git,
      ["fetch", "--quiet", "--no-tags", "origin", `pull/${pull.number}/head`],
      options,
    );
    heads.set(pull.number, runCommand(git, ["rev-parse", "FETCH_HEAD"], options));
  }
  return heads;
}

function parseOptionalBooleanEnv(raw, name) {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`Invalid ${name} value (${raw}); expected "true" or "false".`);
}

function parseRepoSlug(raw, gh, runOptions) {
  const slug =
    raw ||
    runCommand(
      gh,
      ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
      runOptions,
    );
  const parts = slug.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repository name (${slug}); expected owner/name.`);
  }
  return { owner: parts[0], name: parts[1] };
}

function fetchOpenPullRequestsPage(owner, name, cursor, gh, runOptions) {
  const args = [
    "api",
    "graphql",
    "-f",
    `query=${OPEN_PULL_REQUESTS_QUERY}`,
    "-F",
    `owner=${owner}`,
    "-F",
    `name=${name}`,
  ];
  if (cursor !== null) {
    args.push("-F", `cursor=${cursor}`);
  }
  return JSON.parse(runCommand(gh, args, runOptions));
}

function fetchCommitContextsPage(owner, name, oid, cursor, gh, runOptions) {
  const args = [
    "api",
    "graphql",
    "-f",
    `query=${COMMIT_CONTEXTS_QUERY}`,
    "-F",
    `owner=${owner}`,
    "-F",
    `name=${name}`,
    "-F",
    `oid=${oid}`,
  ];
  if (cursor !== null) {
    args.push("-F", `cursor=${cursor}`);
  }
  return JSON.parse(runCommand(gh, args, runOptions));
}

function hasLocalCommit(oid, cwd, { git = DEFAULT_GIT, env = process.env, maxBuffer } = {}) {
  try {
    execFileSync(git.file, [...git.prefixArgs, "cat-file", "-e", `${oid}^{commit}`], {
      cwd,
      env,
      maxBuffer,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function fetchMissingBaseRefs(pulls, cwd, runOptions) {
  const missingBases = new Set();
  for (const pull of pulls) {
    if (
      !pull.isDraft &&
      pull.conflictCheckState === "unrun" &&
      pull.mergeable === "CONFLICTING" &&
      pull.baseRefOid &&
      pull.baseRefName &&
      !hasLocalCommit(pull.baseRefOid, cwd, runOptions)
    ) {
      missingBases.add(pull.baseRefName);
    }
  }
  if (missingBases.size === 0) return;
  const refspecs = [...missingBases].map((name) => `refs/heads/${name}`);
  try {
    runCommand(
      runOptions.git,
      ["fetch", "--quiet", "--no-tags", "origin", ...refspecs],
      runOptions,
    );
  } catch {
    for (const refspec of refspecs) {
      try {
        runCommand(
          runOptions.git,
          ["fetch", "--quiet", "--no-tags", "origin", refspec],
          runOptions,
        );
      } catch {
        // Leave unverified base refs missing so annotateBaseConflictStates fails closed.
      }
    }
  }
}

function annotateBaseConflictStates(pulls, heads, cwd, runOptions) {
  fetchMissingBaseRefs(pulls, cwd, runOptions);
  return pulls.map((pull) => {
    if (pull.mergeable === "MERGEABLE") {
      return { ...pull, baseConflictState: "clean" };
    }
    if (pull.isDraft || pull.conflictCheckState !== "unrun" || pull.mergeable !== "CONFLICTING") {
      return { ...pull, baseConflictState: "unknown" };
    }
    if (!pull.baseRefOid || !hasLocalCommit(pull.baseRefOid, cwd, runOptions)) {
      return { ...pull, baseConflictState: "unknown" };
    }
    const baseFiles = conflictedFiles(pull.baseRefOid, heads.get(pull.number), cwd, runOptions);
    if (baseFiles.length > 0) {
      return { ...pull, baseConflictState: "conflicting", baseConflictFiles: baseFiles };
    }
    return { ...pull, baseConflictState: "unknown" };
  });
}

export function runConflictCheck({
  cwd = process.cwd(),
  env = process.env,
  git = DEFAULT_GIT,
  gh = DEFAULT_GH,
  maxBuffer = MAX_COMMAND_OUTPUT_BYTES,
} = {}) {
  const runOptions = { cwd, env, maxBuffer };
  const rawHead = env.CONFLICT_HEAD || "HEAD";
  const head = runCommand(git, ["rev-parse", "--verify", `${rawHead}^{commit}`], runOptions);
  const rawOwn = env.CONFLICT_PULL;
  const own = rawOwn === undefined || rawOwn === "" ? 0 : Number(rawOwn);
  if (rawOwn !== undefined && rawOwn !== "" && (!Number.isInteger(own) || own <= 0)) {
    throw new Error(`Invalid CONFLICT_PULL value (${rawOwn}).`);
  }
  const eventDraft = parseOptionalBooleanEnv(env.CONFLICT_DRAFT, "CONFLICT_DRAFT");
  const { owner, name } = parseRepoSlug(env.CONFLICT_REPO || "", gh, runOptions);

  const allPulls = listOpenPullRequests(
    (cursor) => fetchOpenPullRequestsPage(owner, name, cursor, gh, runOptions),
    (oid, cursor) => fetchCommitContextsPage(owner, name, oid, cursor, gh, runOptions),
  );
  const { ownPull, others } = resolveOwnPull(allPulls, { own, head, eventDraft });
  const heads = fetchPullHeads(others, cwd, { git, env, maxBuffer });
  verifyFetchedHeads(others, heads);
  const annotatedOthers = annotateBaseConflictStates(others, heads, cwd, {
    cwd,
    git,
    env,
    maxBuffer,
  });

  const { errors, warnings } = classifyConflicts(
    annotatedOthers,
    (pull) => conflictedFiles(head, heads.get(pull.number), cwd, { git, env, maxBuffer }),
    ownPull
      ? { own: ownPull.number, ownIsDraft: ownPull.isDraft, ownReadyAt: ownPull.readyAt }
      : {},
  );
  return { errors, warnings, otherCount: others.length };
}

export function runCli({
  cwd = process.cwd(),
  env = process.env,
  git = DEFAULT_GIT,
  gh = DEFAULT_GH,
  maxBuffer = MAX_COMMAND_OUTPUT_BYTES,
  log = console.log,
  warn = console.warn,
  error = console.error,
} = {}) {
  try {
    const { errors, warnings, otherCount } = runConflictCheck({
      cwd,
      env,
      git,
      gh,
      maxBuffer,
    });
    if (warnings.length > 0) {
      warn(warnings.join("\n"));
    }
    if (errors.length > 0) {
      error(errors.join("\n"));
      return 1;
    }
    log(`No blocking conflicts with ${otherCount} other open pull request(s).`);
    return 0;
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = runCli();
  if (code !== 0) {
    process.exit(code);
  }
}
