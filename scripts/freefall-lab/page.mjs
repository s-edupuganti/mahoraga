/** Serves the lab's page to this Mac only, and keeps what the page last said about itself. */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const MAX_BODY_BYTES = 4_096;
const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

const isRect = (value) =>
  ["x", "y", "width", "height"].every((key) => Number.isFinite(value?.[key]));

export const SERIES_TARGETS = [
  "one",
  "two",
  "three",
  "four",
  "fieldA",
  "fieldB",
  "canvas",
  "open",
  "close",
  "scroll",
  "from",
  "to",
];

function readReport(text, series) {
  try {
    const report = JSON.parse(text);
    if (series) {
      const valid =
        typeof report.page === "string" &&
        Number.isSafeInteger(report.n) &&
        [report.visible, report.focused, report.escaped].every(
          (value) => typeof value === "boolean",
        ) &&
        Number.isInteger(report.salt) &&
        report.salt >= 0 &&
        report.salt < 65536 &&
        Number.isInteger(report.count) &&
        report.count >= 0 &&
        report.count < 32 &&
        (report.count === 0 ? report.hit === null : SERIES_TARGETS.includes(report.hit)) &&
        report.marks.length === 4 &&
        [...report.marks, report.stamp].every(isRect) &&
        SERIES_TARGETS.every((id) => isRect(report.targets[id]));
      return valid ? report : undefined;
    }
    const valid =
      typeof report.page === "string" &&
      [report.n, report.clicks, report.edits].every(Number.isInteger) &&
      [report.visible, report.focused, report.inputFocused].every(
        (value) => typeof value === "boolean",
      ) &&
      typeof report.inputValue === "string" &&
      report.marks.length === 4 &&
      [...report.marks, report.button, report.input, report.parity].every(isRect);
    return valid ? report : undefined;
  } catch {
    return undefined;
  }
}

export async function startPage({ series = false } = {}) {
  const html = readFileSync(new URL(series ? "series.html" : "fixture.html", import.meta.url));
  const base = `/${randomBytes(24).toString("hex")}`;
  const watchers = new Set();
  let origin;
  let latest;

  const take = (report) => {
    // Only the page this run opened counts, and a late report never replaces a newer one.
    if (latest && (report.page !== latest.page || report.n <= latest.n)) return;
    if (series) {
      // Reports may arrive out of order, but the runner waits for each hit
      // before sending the next action. A heartbeat repeats the entire receipt.
      const sameEvent =
        latest &&
        report.salt === latest.salt &&
        report.count === latest.count &&
        report.hit === latest.hit;
      const advances = latest
        ? report.salt === latest.salt && report.count === latest.count + 1
        : report.count === 0;
      report.escaped ||=
        latest?.escaped === true || !report.focused || !report.visible || !(sameEvent || advances);
      report.receivedMs = sameEvent ? latest.receivedMs : performance.now();
    }
    latest = report;
    for (const watcher of watchers) watcher(report);
  };

  const server = createServer((request, response) => {
    const answer = (status, headers = {}, body = undefined) =>
      response.writeHead(status, { ...HEADERS, ...headers }).end(body);
    // Another website can reach this port under a name of its own; it cannot fake these.
    const { host, origin: from } = request.headers;
    if (`http://${host}` !== origin || (from !== undefined && from !== origin)) {
      answer(403);
    } else if (request.method === "GET" && request.url === `${base}/`) {
      answer(200, { "Content-Type": "text/html; charset=utf-8" }, html);
    } else if (request.method === "POST" && request.url === `${base}/state` && from === origin) {
      const chunks = [];
      let bytes = 0;
      request.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes <= MAX_BODY_BYTES) chunks.push(chunk);
        else if (!response.headersSent) answer(413, { Connection: "close" });
      });
      request.on("end", () => {
        if (response.headersSent) return;
        const report = readReport(Buffer.concat(chunks).toString("utf8"), series);
        answer(report ? 204 : 400);
        if (report) take(report);
      });
    } else {
      answer(404);
    }
  });
  server.requestTimeout = 5_000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;

  /** The first report that fits, the last one included; undefined when none came in time. */
  const waitFor = (fits, timeoutMs) =>
    new Promise((resolve) => {
      if (latest && fits(latest)) return resolve(latest);
      const done = (report) => {
        clearTimeout(timer);
        watchers.delete(watcher);
        resolve(report);
      };
      const watcher = (report) => fits(report) && done(report);
      const timer = setTimeout(done, timeoutMs);
      watchers.add(watcher);
    });

  return {
    url: `${origin}${base}/`,
    waitFor,
    latest: () => latest,
    /** A report that is newer than this call. */
    next: (timeoutMs) => {
      const seen = latest?.n ?? -1;
      return waitFor(({ n }) => n > seen, timeoutMs);
    },
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
