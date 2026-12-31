#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SHA_PATTERN = /^[0-9a-f]{40,64}$/i;

const OPEN_PULL_REQUESTS_QUERY = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $cursor) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        number
        headRefName
        headRefOid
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
                contexts(last: 100) {
                  nodes {
                    __typename
                    ... on CheckRun {
                      name
                      status
                      conclusion
                      startedAt
                      completedAt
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
}
`;

export function conflictedFiles(ours, theirs, cwd = process.cwd()) {
  try {
    execFileSync(
      "git",
      ["merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs],
      {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return [];
  } catch (error) {
    if (error.status !== 1) throw error;
    const lines = String(error.stdout ?? "")
      .trim()
      .split("\n");
    return [...new Set(lines.slice(1).filter(Boolean))];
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

function checkRunRank(run) {
  const isCompleted = run.status === "COMPLETED";
  const started =
    typeof run.startedAt === "string" && Number.isFinite(Date.parse(run.startedAt))
      ? Date.parse(run.startedAt)
      : isCompleted
        ? Number.NEGATIVE_INFINITY
        : Number.POSITIVE_INFINITY;
  const completed =
    typeof run.completedAt === "string" && Number.isFinite(Date.parse(run.completedAt))
      ? Date.parse(run.completedAt)
      : isCompleted
        ? Number.NEGATIVE_INFINITY
        : Number.POSITIVE_INFINITY;
  return { started, completed, isCompleted };
}

function latestCheckPassed(contexts) {
  if (!Array.isArray(contexts)) return false;
  const runs = contexts.filter((node) => node?.__typename === "CheckRun" && node.name === "check");
  if (runs.length === 0) return false;
  let latest = runs[0];
  let latestRank = checkRunRank(latest);
  for (const run of runs.slice(1)) {
    const rank = checkRunRank(run);
    const newer =
      rank.started > latestRank.started ||
      (rank.started === latestRank.started &&
        (rank.completed > latestRank.completed ||
          (rank.completed === latestRank.completed &&
            !rank.isCompleted &&
            latestRank.isCompleted)));
    if (newer) {
      latest = run;
      latestRank = rank;
    }
  }
  return latest.status === "COMPLETED" && latest.conclusion === "SUCCESS";
}

function parsePullNode(node) {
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
  if (!("statusCheckRollup" in commit)) {
    throw new Error(
      `Incomplete pull request snapshot: missing statusCheckRollup for #${node.number}.`,
    );
  }
  if (
    commit.statusCheckRollup !== null &&
    !Array.isArray(commit.statusCheckRollup?.contexts?.nodes)
  ) {
    throw new Error(
      `Incomplete pull request snapshot: invalid statusCheckRollup contexts for #${node.number}.`,
    );
  }
  const contexts = commit.statusCheckRollup?.contexts?.nodes ?? [];
  return {
    number: node.number,
    headRefName: node.headRefName,
    headRefOid: node.headRefOid,
    isDraft: node.isDraft,
    readyAt,
    conflictCheckPassed: latestCheckPassed(contexts),
  };
}

export function listOpenPullRequests(fetchPage) {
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
      const parsed = parsePullNode(node);
      const existing = byNumber.get(parsed.number);
      if (
        existing &&
        (existing.headRefOid.toLowerCase() !== parsed.headRefOid.toLowerCase() ||
          existing.isDraft !== parsed.isDraft)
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

    const otherReadyMs = parseTimestamp(pull.readyAt, `readyAt for #${pull.number}`);
    if (pull.conflictCheckPassed === true) {
      errors.push(
        `Pull request #${pull.number} (${pull.headRefName}) already has a passing check and changes the same lines in: ${list}. Wait for #${pull.number} to merge, then merge main into this branch and resolve the conflict.`,
      );
    } else if (otherReadyMs < ownReadyMs || (otherReadyMs === ownReadyMs && pull.number < own)) {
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

function run(command, args, cwd = process.cwd()) {
  return execFileSync(command, args, { cwd, encoding: "utf8" }).trim();
}

export function fetchPullHeads(pulls, cwd = process.cwd()) {
  if (pulls.length === 0) return new Map();
  const refs = pulls.map((pull) => `pull/${pull.number}/head`);
  try {
    run("git", ["fetch", "--quiet", "--no-tags", "origin", ...refs], cwd);
    const fetchHeadPath = resolve(cwd, run("git", ["rev-parse", "--git-path", "FETCH_HEAD"], cwd));
    const heads = parseFetchHead(readFileSync(fetchHeadPath, "utf8"));
    if (pulls.every((pull) => heads.has(pull.number))) {
      return heads;
    }
  } catch {
    // Fall back to individual fetches if one ref vanished or the batch failed.
  }
  const heads = new Map();
  for (const pull of pulls) {
    run("git", ["fetch", "--quiet", "--no-tags", "origin", `pull/${pull.number}/head`], cwd);
    heads.set(pull.number, run("git", ["rev-parse", "FETCH_HEAD"], cwd));
  }
  return heads;
}

function parseOptionalBooleanEnv(raw, name) {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`Invalid ${name} value (${raw}); expected "true" or "false".`);
}

function parseRepoSlug(raw) {
  const slug =
    raw || run("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
  const parts = slug.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repository name (${slug}); expected owner/name.`);
  }
  return { owner: parts[0], name: parts[1] };
}

function fetchOpenPullRequestsPage(owner, name, cursor) {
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
  return JSON.parse(run("gh", args));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const rawHead = process.env.CONFLICT_HEAD || "HEAD";
    const head = run("git", ["rev-parse", "--verify", `${rawHead}^{commit}`]);
    const rawOwn = process.env.CONFLICT_PULL;
    const own = rawOwn === undefined || rawOwn === "" ? 0 : Number(rawOwn);
    if (rawOwn !== undefined && rawOwn !== "" && (!Number.isInteger(own) || own <= 0)) {
      throw new Error(`Invalid CONFLICT_PULL value (${rawOwn}).`);
    }
    const eventDraft = parseOptionalBooleanEnv(process.env.CONFLICT_DRAFT, "CONFLICT_DRAFT");
    const { owner, name } = parseRepoSlug(process.env.CONFLICT_REPO || "");

    const allPulls = listOpenPullRequests((cursor) =>
      fetchOpenPullRequestsPage(owner, name, cursor),
    );
    const { ownPull, others } = resolveOwnPull(allPulls, { own, head, eventDraft });
    const heads = fetchPullHeads(others);
    verifyFetchedHeads(others, heads);

    const { errors, warnings } = classifyConflicts(
      others,
      (pull) => conflictedFiles(head, heads.get(pull.number)),
      ownPull
        ? { own: ownPull.number, ownIsDraft: ownPull.isDraft, ownReadyAt: ownPull.readyAt }
        : {},
    );
    if (warnings.length > 0) {
      console.warn(warnings.join("\n"));
    }
    if (errors.length > 0) {
      console.error(errors.join("\n"));
      process.exit(1);
    }
    console.log(`No blocking conflicts with ${others.length} other open pull request(s).`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
