import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { describe } from "node:test";
import timersPromises from "node:timers/promises";
import { ask, findFreefall } from "./control.mjs";
import { paced, runLab, table, timings } from "./lab.mjs";
import { startPage } from "./page.mjs";
import { COLORS } from "./picture.mjs";
import { planSeries, runSeries } from "./series.mjs";

const { jpegjs } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");
const PRIVATE = "PRIVATE_MARKER /Users/fake/private.txt\nsecond line";
const TOKEN = "a1".repeat(16);
const unix = { skip: process.platform === "win32" && "Freefall's control socket is a Unix socket" };

/** A home folder of its own, so the real ~/.freefall is never looked at. */
function makeHome() {
  const home = mkdtempSync(join(tmpdir(), "lab-"));
  mkdirSync(join(home, ".freefall"));
  return home;
}

/**
 * Answers each request with `reply(request, socket)`: a value for Freefall's usual reply, or raw
 * chunks.
 */
async function mockFreefall(t, home, reply, port = 8765) {
  const requests = [];
  const server = createServer((socket) => {
    let text = "";
    socket.on("error", () => {});
    socket.on("data", async (chunk) => {
      text += chunk;
      if (!text.endsWith("\n")) return;
      const request = JSON.parse(text);
      requests.push(request);
      const answer = await reply(request, socket);
      const chunks = Array.isArray(answer?.chunks)
        ? answer.chunks
        : [`${JSON.stringify(answer)}\n`];
      for (const part of chunks) {
        socket.write(part);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (!answer?.stayOpen) socket.end();
    });
  });
  await new Promise((resolve) =>
    server.listen(join(home, ".freefall", `control-${port}.sock`), resolve),
  );
  t.after(() => server.close());
  return requests;
}

test("a request is one line, and a reply may come in pieces", unix, async (t) => {
  const home = makeHome();
  const line = `${JSON.stringify({ value: { mode: "drive", label: "höre" } })}\n`;
  const bytes = Buffer.from(line);
  const middle = bytes.indexOf(Buffer.from("ö")) + 1;
  // The second one never closes its end, and the newline is the end all the same.
  const replies = [
    { chunks: [bytes.subarray(0, 4), bytes.subarray(4, middle), bytes.subarray(middle)] },
    { chunks: [bytes], stayOpen: true },
  ];
  const requests = await mockFreefall(t, home, () => replies.shift());
  for (let index = 0; index < 2; index += 1) {
    assert.deepEqual(await ask(home, 8765, { op: "act", lines: ["wait 1"] }, 1_000), {
      mode: "drive",
      label: "höre",
    });
  }
  assert.deepEqual(requests[0], { op: "act", lines: ["wait 1"] }, "no token without a file");
});

test("the token goes along when there is one, and a broken one does not", unix, async (t) => {
  const home = makeHome();
  const requests = await mockFreefall(t, home, () => ({ value: [] }));
  const file = join(home, ".freefall", "control-8765.token");
  writeFileSync(file, `${TOKEN}\n`);
  await ask(home, 8765, { op: "tasks" }, 1_000);
  writeFileSync(file, "too short");
  await ask(home, 8765, { op: "tasks" }, 1_000);
  assert.deepEqual(requests, [{ op: "tasks", token: TOKEN }, { op: "tasks" }]);
});

test("errors, an absent app, silence and nonsense each have their own words", unix, async (t) => {
  const home = makeHome();
  const replies = [
    [{ error: "no screen frame" }, /^Freefall refused: no screen frame$/],
    [{ offline: true }, /app is not connected/],
    [{ chunks: ["{nonsense\n"] }, /unreadable/],
    [{ chunks: [] }, /unreadable/],
    [{ chunks: [], stayOpen: true }, /did not answer "observe" within 0.2 s/],
  ];
  const queue = replies.map(([reply]) => reply);
  await mockFreefall(t, home, () => queue.shift());
  for (const [, message] of replies) {
    await assert.rejects(ask(home, 8765, { op: "observe" }, 200), { message });
  }
});

test("Freefall is found on whichever port answers", unix, async (t) => {
  const home = makeHome();
  await assert.rejects(findFreefall(home), /Freefall is not running\. Open it/);
  writeFileSync(join(home, ".freefall", "control-8765.sock"), "left behind");
  await assert.rejects(findFreefall(home), /Freefall is not running/);
  await mockFreefall(t, home, () => ({ offline: true }), 8766);
  await assert.rejects(findFreefall(home), /app is not connected/);
  await mockFreefall(t, home, () => ({ value: [] }), 8775);
  assert.equal(await findFreefall(home), 8775);
});

test("a wait goes between typing and a key press, as in the app", () => {
  const lines = ["click 1 2", 'type "a"', "press cmd+a", 'type "b"'];
  assert.deepEqual(paced(lines, 80), [
    ...["click 1 2", 'type "a"', "wait 80", "press cmd+a", "wait 80", 'type "b"'],
  ]);
  assert.deepEqual(paced(lines, 0), lines);
  assert.deepEqual(paced(['type "a"', "wait 5", "press tab"], 80).length, 3);
});

test("the median and p95 are those of the values", () => {
  assert.deepEqual(timings([30, 10, 20]), { min: 10, median: 20, p95: 30 });
  assert.deepEqual(timings([4, 1, 3, 2]), { min: 1, median: 2.5, p95: 4 });
});

function send(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method, headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on("error", reject);
    request.end(body);
  });
}

const rect = (x, y, width, height) => ({ x, y, width, height });
const LAYOUT = {
  marks: [rect(8, 8, 40, 40), rect(752, 8, 40, 40), rect(8, 452, 40, 40), rect(752, 452, 40, 40)],
  button: rect(200, 200, 400, 80),
  input: rect(200, 300, 400, 80),
  parity: rect(380, 8, 40, 40),
};
const firstReport = {
  page: "one",
  n: 1,
  visible: true,
  focused: true,
  clicks: 0,
  lastClick: null,
  edits: 0,
  inputValue: "",
  inputFocused: false,
  ...LAYOUT,
};

test("the page's server takes only its own page's reports, from this Mac", async (t) => {
  const page = await startPage();
  t.after(page.close);
  const { origin, hostname, port } = new URL(page.url);
  assert.equal(hostname, "127.0.0.1");
  const post = (report, headers = {}, url = `${page.url}state`) =>
    send(url, {
      method: "POST",
      headers: { Origin: origin, ...headers },
      body: typeof report === "string" ? report : JSON.stringify(report),
    });
  assert.equal(await send(page.url), 200);
  assert.equal(await send(`${origin}/`), 404, "no page without the secret path");
  assert.equal(await send(page.url, { headers: { Host: `evil.example:${port}` } }), 403);
  assert.equal(await send(page.url, { headers: { Origin: "https://evil.example" } }), 403);
  assert.equal(await post(firstReport, { Origin: "https://evil.example" }), 403);
  assert.equal(await post(firstReport, {}, `${origin}/state`), 404);
  assert.equal(
    await send(`${page.url}state`, { method: "POST", body: JSON.stringify(firstReport) }),
    404,
    "a report without an origin",
  );
  assert.equal(await post("{}"), 400);
  assert.equal(await post("x".repeat(5_000)), 413);
  assert.equal(await page.waitFor(() => true, 10), undefined, "nothing was taken so far");

  assert.equal(await post({ ...firstReport, n: 5, clicks: 1 }), 204);
  await post({ ...firstReport, n: 4 });
  await post({ ...firstReport, page: "another tab", n: 9 });
  assert.equal((await page.waitFor(() => true, 10)).clicks, 1);
});

/**
 * A display with a browser window on it, a mock Freefall that sees and works it, and the page in
 * that window. Picture pixels, CSS pixels and the window's place all differ, as on a real Mac.
 */
async function fakeMac(t, { mode = "drive", ...faults } = {}) {
  const home = makeHome();
  const window = { x: 70, y: 90, scale: 0.8 };
  const page = { ...firstReport, n: 0, focused: !faults.behind, visible: !faults.hidden };
  let seq = 10;
  let selections = 0;
  let url;
  let reporting;
  t.after(() => clearInterval(reporting));

  const report = () => {
    page.n += 1;
    const headers = { Origin: new URL(url).origin };
    return send(`${url}state`, { method: "POST", headers, body: JSON.stringify(page) }).catch(() =>
      clearInterval(reporting),
    );
  };
  const drawn = (parity) => {
    const [width, height] = [900, 600];
    const data = Buffer.alloc(width * height * 4, 200);
    const fill = ({ x, y, width: w, height: h }, color) => {
      for (
        let row = Math.round(window.y + y * window.scale);
        row < window.y + (y + h) * window.scale;
        row += 1
      ) {
        for (
          let column = Math.round(window.x + x * window.scale);
          column < window.x + (x + w) * window.scale;
          column += 1
        ) {
          data.set(color, (row * width + column) * 4);
        }
      }
    };
    if (!faults.otherDisplay) for (const mark of page.marks) fill(mark, [234, 51, 247]);
    fill(page.parity, parity);
    fill(page.button, COLORS.button);
    fill(page.input, COLORS.input);
    // The mouse pointer is in the picture, right where a click was.
    for (const { x, y } of [page.button, page.input])
      fill(rect(x + 198, y + 38, 14, 20), [0, 0, 0]);
    if (faults.covered) fill(rect(300, 150, 300, 200), [90, 90, 90]);
    return jpegjs.encode({ width, height, data }, 80).data.toString("base64");
  };
  const jpegs = [drawn([255, 255, 255]), drawn([0, 0, 0])];
  const inside = ({ x, y, width, height }, at) =>
    at.x >= x && at.x < x + width && at.y >= y && at.y < y + height;
  const run = (line) => {
    const [verb, ...rest] = line.split(" ");
    if (verb === "click" && !faults.clicksMiss) {
      const at = {
        x: (Number(rest[0]) + 0.5 - window.x) / window.scale,
        y: (Number(rest[1]) + 0.5 - window.y) / window.scale,
      };
      page.inputFocused = inside(page.input, at) && !faults.fieldMissed;
      if (inside(page.button, at)) {
        page.clicks += 1;
        page.lastClick = { type: "click", clientX: at.x, clientY: at.y };
        if (!faults.sameNumber) seq += 1;
      }
    } else if (verb === "point" && faults.pointClicks) {
      page.clicks += 1;
    } else if (verb === "type" && page.inputFocused) {
      const typed = JSON.parse(rest.join(" "));
      page.inputValue = page.selected ? typed : page.inputValue + typed;
      page.edits += 1;
    }
    if (line === "press cmd+a") {
      selections += 1;
      page.selected = !faults.selectsNothing && selections !== faults.losesSelection;
    } else if (verb !== "wait") page.selected = false;
    return `${line} (${faults.says ?? "ok"})`;
  };

  let looks = 0;
  const requests = await mockFreefall(t, home, async ({ op, lines }) => {
    if (op === faults.errorAt) return { error: PRIVATE };
    if (op === "tasks") return { value: [] };
    if (op === "act") {
      const value = lines.map(run);
      // Change the evidence after the page has received the input.
      const answer = faults.reply?.({ lines, value, page }) ?? { value };
      await report();
      return answer;
    }
    looks += 1;
    if (looks === faults.modeChangesAt) mode = "background";
    if (looks === faults.badLookAt) return { error: PRIVATE };
    // The page's own frame counter moves on, until a click is what should be seen.
    if (looks <= 5) seq += 1;
    const jpeg = jpegs[(page.clicks + (faults.oldPictures ? 1 : 0)) % 2];
    return { value: { mode, seq, label: "Listening", tasks: [], jpeg } };
  });
  const openPage = async (opened) => {
    url = opened;
    reporting = setInterval(report, 20);
  };
  const lines = () => requests.flatMap((request) => request.lines ?? []);
  const lab = (options) => runLab({ home, settleMs: 0, openPage, ...options });
  return { lab, lines, requests };
}

const results = ({ rows }) => Object.fromEntries(rows.map(({ name, result }) => [name, result]));
const noteOf = ({ rows }, name) => rows.find((row) => row.name === name).note;

// Most of these wait for something that never comes, so they wait side by side.
describe("the checks", { concurrency: true }, () => {
  for (const mode of ["drive", "background"]) {
    test(`every check passes in ${mode} mode, and the scorecard says so`, unix, async (t) => {
      const mac = await fakeMac(t, { mode, behind: mode === "background" });
      const result = await mac.lab();
      assert.equal(result.passed, true, table(result));
      const { observeMedianMs, totalMs, ...card } = result.card;
      assert.deepEqual(card, {
        freefallPort: 8765,
        mode,
        settleMs: 0,
        paceMs: 100,
        clickPass: true,
        batchPass: true,
        batchPassedCount: 1,
        batchTotalCount: 1,
        pointSafe: true,
        staleSeqCount: 0,
      });
      assert.ok(observeMedianMs >= 0 && totalMs >= observeMedianMs);
      const batch = mac.requests.find(({ lines }) => lines?.length > 1).lines;
      assert.match(batch[0], /^click \d+ \d+$/);
      assert.deepEqual(batch.slice(1), [
        ...['type "mahoraga-ok"', "wait 100", "press cmd+a", "wait 100", 'type "verified"'],
      ]);
      assert.deepEqual([...new Set(mac.requests.map(({ op }) => op))], ["tasks", "observe", "act"]);
      if (mode === "drive") {
        const off = Number(/landed ([\d.]+) CSS px/.exec(noteOf(result, "click"))[1]);
        assert.ok(off < 2, `the click was ${off} px off`);
      }
    });
  }

  for (const mode of ["guide", "dry-run"]) {
    test(`in ${mode} mode nothing acts, and the page must be untouched`, unix, async (t) => {
      const mac = await fakeMac(t, { mode });
      const result = await mac.lab();
      assert.deepEqual(results(result), {
        look: "ok",
        "find page": "ok",
        click: "skip",
        "fresh picture": "skip",
        batch: "skip",
        "point only": "ok",
        untouched: "ok",
      });
      assert.match(noteOf(result, "click"), new RegExp(`only shows things in ${mode} mode`));
      assert.deepEqual(
        [result.passed, result.card.clickPass, result.card.batchPass, result.card.staleSeqCount],
        [true, null, null, null],
      );
      assert.ok(mac.lines().every((line) => /^point \d+ \d+ "check"$/.test(line)));

      const broken = await (await fakeMac(t, { mode, pointClicks: true })).lab();
      assert.equal(results(broken).untouched, "FAIL");
      assert.equal(broken.card.pointSafe, false);
      assert.equal(broken.passed, false);
    });
  }

  test(
    "nothing is clicked or typed while the page cannot be reached for certain",
    unix,
    async (t) => {
      const reasons = {
        hidden: /not visible/,
        behind: /not in front/,
        otherDisplay: /0 of its 4 corner marks/,
        covered: /Something covers the page's button/,
      };
      await Promise.all(
        Object.entries(reasons).map(async ([fault, reason]) => {
          const mac = await fakeMac(t, { [fault]: true });
          const result = await mac.lab();
          assert.match(noteOf(result, "find page"), reason);
          assert.equal(result.passed, false);
          assert.deepEqual(mac.lines(), [], fault);
        }),
      );
    },
  );

  test("after a click that did not arrive nothing else acts", unix, async (t) => {
    for (const fault of [{ clicksMiss: true }, { says: "error: mode_unavailable" }]) {
      const mac = await fakeMac(t, fault);
      const result = await mac.lab();
      assert.equal(result.card.clickPass, false);
      assert.equal(results(result).batch, "skip");
      assert.equal(mac.lines().length, 1);
    }
  });

  test("nothing is typed unless a click alone put the cursor in the field", unix, async (t) => {
    const mac = await fakeMac(t, { fieldMissed: true });
    const result = await mac.lab();
    assert.match(noteOf(result, "batch"), /did not put the cursor/);
    assert.equal(result.card.batchPass, false);
    assert.ok(mac.lines().every((line) => line.startsWith("click ")));
  });

  test("a changed mode ends the run before anything acts in it", unix, async (t) => {
    const mac = await fakeMac(t, { mode: "guide", modeChangesAt: 5 });
    const result = await mac.lab();
    assert.equal(result.passed, false);
    assert.deepEqual(mac.lines(), []);
  });

  test("old pictures and a batch that selects nothing are failures", unix, async (t) => {
    for (const fault of ["sameNumber", "oldPictures"]) {
      const old = await (await fakeMac(t, { [fault]: true })).lab();
      assert.equal(old.card.staleSeqCount, 3, fault);
      assert.deepEqual([results(old)["fresh picture"], results(old).batch], ["FAIL", "ok"]);
      assert.equal(old.passed, false);
    }
    const mixed = await (await fakeMac(t, { selectsNothing: true })).lab();
    assert.equal(mixed.card.batchPass, false);
    assert.match(noteOf(mixed, "batch"), /batch 1 does not hold "verified"/);
  });
});

function assertPrivate(result) {
  assert.doesNotMatch(
    table(result) + JSON.stringify(result),
    /PRIVATE_MARKER|private\.txt|second line/,
  );
}

describe("lab receipts", { concurrency: 3 }, () => {
  for (const [fault, options, reason] of [
    ["wrong target", { reply: () => ({ value: ["click 1 2 (ok)"] }) }, /different command/],
    ["simulated click", { says: "ok, simulated, would ask user" }, /simulated/],
    ["no effect", { says: "ok, did nothing" }, /no effect/],
    ["unknown note", { says: "ok, PRIVATE_MARKER" }, /unrecognized/],
    ["lost acknowledgement", { says: "error: no acknowledgement" }, /acknowledg/i],
    ["unverified", { says: "sent, not verified (PRIVATE_MARKER)" }, /acknowledg/i],
    ["denial", { says: "denied: PRIVATE_MARKER" }, /refused/],
    ["absent reply", { reply: () => ({ value: [] }) }, /missing/i],
    ["disconnect", { reply: () => ({ chunks: [] }) }, /unreadable/i],
    ["malformed", { reply: () => ({ value: [[PRIVATE + " (ok)"]] }) }, /malformed/i],
    ["extra line", { reply: ({ value }) => ({ value: [...value, PRIVATE] }) }, /extra/i],
  ]) {
    test("a visible click cannot override " + fault, unix, async (t) => {
      const mac = await fakeMac(t, options);
      const result = await mac.lab();
      assert.equal(result.passed, false);
      assert.equal(result.card.clickPass, false);
      assert.match(noteOf(result, "click"), reason);
      assert.equal(mac.lines().length, 1);
      assertPrivate(result);
    });
  }

  for (const [fault, alter, reason] of [
    [
      "shifted waits",
      (value) => [value[0], value[1], value[3], value[2], ...value.slice(4)],
      /line 3.*different command/i,
    ],
    ["wrong pace", (value) => value.with(4, "wait 99 (ok)"), /line 5.*different command/i],
    ["missing last line", (value) => value.slice(0, -1), /missing/i],
    [
      "failed readback",
      (value) =>
        value.with(
          5,
          'type "verified" (ok, into textfield "PRIVATE_MARKER (ok)", text not in the field)',
        ),
      /no effect/,
    ],
    [
      "secure field",
      (value) => value.with(5, 'type "verified" (ok, typed into a secure field, not read back)'),
      /secure field/,
    ],
    ["interruption", (value) => value.with(3, "press cmd+a (ok, stopped)"), /stopped/],
    ["simulated key", (value) => value.with(3, "press cmd+a (ok, would ask user)"), /simulated/],
  ]) {
    test("repeated typing stops on " + fault + " even if the word arrived", unix, async (t) => {
      const mac = await fakeMac(t, {
        mode: "background",
        reply: ({ value }) => (value.length > 1 ? { value: alter(value) } : undefined),
      });
      const result = await mac.lab({ batchRepeats: 2 });
      assert.equal(result.card.batchPass, false);
      assert.equal(result.card.batchPassedCount, 0);
      assert.match(noteOf(result, "batch"), reason);
      assert.equal(mac.requests.filter(({ lines }) => lines?.length > 1).length, 1);
      assert.equal(results(result)["point only"], "skip");
      assertPrivate(result);
    });
  }

  test("known success notes can quote a field name without sharing it", unix, async (t) => {
    const mac = await fakeMac(t, {
      reply({ value }) {
        if (value.length === 1) return;
        value[0] = value[0].replace("(ok)", "(ok, its window came to the front first)");
        value[1] = value[1].replace(
          "(ok)",
          '(ok, into textfield "PRIVATE_MARKER (work), stopped")',
        );
        value[3] = value[3].replace("(ok)", "(ok, its menu is open now: press an item of it)");
        value[5] = value[5].replace("(ok)", "(ok, into textfield)");
      },
    });
    const result = await mac.lab();
    assert.equal(result.passed, true, table(result));
    assertPrivate(result);
  });

  test("simulated points still require an untouched page in non-acting modes", unix, async (t) => {
    for (const mode of ["guide", "dry-run"]) {
      const mac = await fakeMac(t, { mode, says: "ok, simulated" });
      const result = await mac.lab();
      assert.equal(result.passed, true, table(result));
      assert.equal(results(result).untouched, "ok");
      assert.equal(mac.lines().length, 1);
    }
  });

  test("discovery, look and action errors never reveal controller text", unix, async (t) => {
    const discovery = await fakeMac(t, { errorAt: "tasks" });
    await assert.rejects(discovery.lab(), {
      message: /^Freefall returned an error for "tasks"\.$/,
    });
    for (const errorAt of ["observe", "act"]) {
      const mac = await fakeMac(t, { errorAt });
      const result = await mac.lab();
      assert.equal(result.passed, false);
      assert.match(table(result), new RegExp(errorAt));
      assertPrivate(result);
    }
  });

  test("a lost look while locating the page stops the lab", unix, async (t) => {
    const mac = await fakeMac(t, { badLookAt: 4 });
    const result = await mac.lab();
    assert.equal(results(result)["find page"], "FAIL");
    assert.match(noteOf(result, "find page"), /observe/);
    assert.equal(mac.requests.filter(({ op }) => op === "observe").length, 4);
    assert.deepEqual(mac.lines(), []);
    assertPrivate(result);
  });

  test("a malformed click report never reaches the scorecard", unix, async (t) => {
    const mac = await fakeMac(t, {
      reply({ page }) {
        page.lastClick.type = PRIVATE;
      },
    });
    const result = await mac.lab();
    assert.equal(result.card.clickPass, false);
    assert.equal(mac.lines().length, 1);
    assertPrivate(result);
  });

  test("an unknown mode cannot become a point-only pass or reach the card", unix, async (t) => {
    const mac = await fakeMac(t, { mode: PRIVATE });
    const result = await mac.lab();
    assert.equal(result.passed, false);
    assert.deepEqual(mac.lines(), []);
    assertPrivate(result);
  });

  test("unexpected field contents end repeated typing without being printed", unix, async (t) => {
    const mac = await fakeMac(t, {
      reply({ value, page }) {
        if (value.length > 1) page.inputValue = PRIVATE;
      },
    });
    const result = await mac.lab({ batchRepeats: 2 });
    assert.equal(result.card.batchPass, false);
    assert.match(noteOf(result, "batch"), /unexpected/i);
    assertPrivate(result);
    assert.equal(mac.requests.filter(({ lines }) => lines?.length > 1).length, 1);
  });
});

describe("repeated batches", { concurrency: true }, () => {
  test("each one types a word of its own, and all of them must arrive", unix, async (t) => {
    const mac = await fakeMac(t);
    const { card, passed } = await mac.lab({ batchRepeats: 4, paceMs: 0 });
    assert.deepEqual([passed, card.batchPassedCount, card.batchTotalCount], [true, 4, 4]);
    const batches = mac.requests.filter(({ lines }) => lines?.length > 1);
    assert.equal(new Set(batches.map(({ lines }) => lines.at(-1))).size, 4);
    assert.ok(batches.every(({ lines }) => lines.length === 4));
  });

  test("a lost shortcut is counted, and the others still run", unix, async (t) => {
    const result = await (await fakeMac(t, { losesSelection: 2 })).lab({ batchRepeats: 3 });
    const { batchPass, batchPassedCount, batchTotalCount } = result.card;
    assert.deepEqual([batchPass, batchPassedCount, batchTotalCount], [false, 2, 3]);
    assert.match(
      noteOf(result, "batch"),
      /^2 of 3 arrived: batch 2 does not hold "verified-2" but "verifiedmahoraga-okverified-2"$/,
    );
    assert.equal(result.passed, false);
  });
});

test("the command says in one line when there is no Freefall", unix, () => {
  const run = (...args) =>
    spawnSync(process.execPath, [resolve(import.meta.dirname, "run.mjs"), ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: makeHome() },
      timeout: 20_000,
    });
  const { status, stderr } = run();
  assert.equal(status, 1);
  assert.match(
    stderr,
    process.platform === "darwin" ? /^Freefall is not running\. [^\n]*\n$/ : /^The lab needs a Mac/,
  );
  if (process.platform !== "darwin") return;
  assert.match(run("--settle-ms", "soon").stderr, /--settle-ms takes 0 to 9999/);
  assert.match(run("--pace-ms", "-1").stderr, /Usage: /);
  for (const wrong of ["0", "101", "many"]) {
    assert.match(run("--batch-repeats", wrong).stderr, /--batch-repeats takes 1 to 100/);
  }
});

test("the Drive series varies by seed and always exercises the same tasks", () => {
  const plan = planSeries(123);
  assert.deepEqual(plan, planSeries(123));
  assert.notDeepEqual(plan, planSeries(124));
  assert.throws(() => planSeries(-1), /seed/);
  assert.equal(plan.filter(({ action }) => action === "click").length, 20);
  assert.deepEqual(
    plan.filter(({ action }) => action !== "click").map(({ action }) => action),
    ["scroll", "drag"],
  );
  const targets = plan.map(({ target }) => target);
  for (const target of ["fieldA", "fieldB", "canvas", "open", "close"])
    assert.ok(targets.includes(target));
  assert.equal(targets.indexOf("close"), targets.indexOf("open") + 1);
});

/**
 * Holds the lab's clock: it moves only when the lab pauses or the test says so. Answers cost no time
 * on it, so a busy computer cannot use up a limit, and a series that has to run out of time does so
 * without waiting for it.
 */
function holdClock(t) {
  let now = 0;
  const timers = new Map();
  const pass = (ms) => {
    now += ms;
    for (const [timer, { at, fire }] of timers) {
      if (at <= now && timers.delete(timer)) fire();
    }
  };
  // A series that waits for something that never comes still has to end, by the lab's own limits.
  const lastResort = setTimeout(pass, 60_000, Infinity);
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (fire, ms) => {
    const timer = {};
    if (now === Infinity) setImmediate(fire);
    else timers.set(timer, { at: now + ms, fire });
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer) => timers.delete(timer));
  t.mock.method(timersPromises, "setTimeout", async (ms) => {
    await new Promise(setImmediate);
    pass(ms);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.reset();
    syncBuiltinESMExports();
    clearTimeout(lastResort);
  });
  return pass;
}

/** On the held clock, so this only decides how many pictures a series looks at before it gives up. */
const SERIES_MS = 400;

// A small display, fake browser and fake control socket. The fake browser learns what
// was clicked from the coordinates alone, without seeing the seed or expected target.
async function fakeSeries(t, fault, lookFirst = false) {
  const pass = holdClock(t);
  const home = makeHome();
  const names = [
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
  const targets = Object.fromEntries(
    names.map((name, i) => [name, rect(40 + (i % 4) * 80, 60 + Math.floor(i / 4) * 60, 64, 48)]),
  );
  const state = {
    page: "series",
    n: 0,
    visible: true,
    focused: true,
    escaped: false,
    salt: 211,
    count: 0,
    hit: null,
    targets,
    marks: [rect(4, 4, 24, 24), rect(356, 4, 24, 24), rect(4, 228, 24, 24), rect(356, 228, 24, 24)],
    stamp: rect(40, 8, 300, 16),
  };
  let reporting;
  let url;
  const report = () => {
    state.n += 1;
    return send(url + "state", {
      method: "POST",
      headers: { Origin: new URL(url).origin },
      body: JSON.stringify(state),
    }).catch(() => {}); // As in a browser, the next report makes up for a lost one.
  };
  t.after(() => clearInterval(reporting));
  const draw = () => {
    const width = 384,
      height = 256;
    const data = Buffer.alloc(width * height * 4, 180);
    const fill = ({ x, y, width: w, height: h }, color) => {
      for (let i = y; i < y + h; i += 1)
        for (let j = x; j < x + w; j += 1) data.set(color, 4 * (i * width + j));
    };
    for (const mark of state.marks) fill(mark, [255, 0, 255]);
    for (const [name, box] of Object.entries(targets))
      fill(box, name.startsWith("field") ? COLORS.input : COLORS.button);
    if (fault === "covered") for (const box of Object.values(targets)) fill(box, [91, 91, 91]);
    // Changes unrelated to the command, even on a stale view of the fixture.
    fill(rect(8, 80, 20, 20), state.count ? [0, 0, 0] : [255, 255, 255]);
    const count = fault === "unrelated" ? 0 : state.count;
    const hit = count && fault === "wrongPixels" ? "fieldA" : state.hit;
    const code = (state.salt << 9) | (count << 4) | (count ? names.indexOf(hit) + 1 : 0);
    for (let i = 0; i < 25; i += 1)
      fill(rect(40 + i * 12, 8, 12, 16), code & (1 << i) ? [0, 0, 0] : [255, 255, 255]);
    return jpegjs.encode({ width, height, data }, 85).data.toString("base64");
  };
  let seq = 1;
  let afterCount = 0;
  // The series looks twice before a step. Then it sends the step and looks for its effect at the
  // same time, on two connections that can arrive in either order. That third look waits for its
  // own step here: a picture from before the step would count as an unrelated one, and the pauses
  // between pictures could use up the time for the reply. `lookFirst` forces the harder order.
  const steps = fault === "covered" ? 0 : fault && fault !== "late" ? 1 : 22;
  const perStep = () => Array.from({ length: 22 }, () => Promise.withResolvers());
  const looked = perStep();
  const taken = perStep();
  let looks = 0;
  let seeClick;
  const clickSeen = new Promise((resolve) => (seeClick = resolve));
  // The series closes its side of a connection as soon as it has read the answer.
  const read = (socket) => new Promise((resolve) => socket.once("close", resolve));
  const requests = await mockFreefall(t, home, async ({ op, lines }, socket) => {
    if (op === "tasks") return { value: [] };
    if (op === "observe") {
      looks += 1;
      const due = Math.min(Math.floor(looks / 3), steps);
      if (due > 0) {
        looked[due - 1].resolve();
        await taken[due - 1].promise;
      }
      if (fault === "beforeError" || (fault === "afterError" && state.count))
        return { error: PRIVATE };
      if (state.count && ++afterCount > 1) {
        if (fault === "stall") {
          pass(SERIES_MS);
          return { chunks: [], stayOpen: true };
        }
        if (fault === "broken") return { chunks: [] };
      }
      if (!state.count || !["stale", "stall", "broken"].includes(fault)) seq += 1;
      if (fault === "before" || (fault === "after" && state.count)) {
        state.focused = false;
        state.escaped = true;
        await report();
        state.focused = true;
      }
      const frame = { mode: fault === "mode" ? "background" : "drive", seq, jpeg: draw() };
      if (fault === "late") {
        frame.capturedAtMs = 123456;
        if (state.count) void read(socket).then(seeClick);
      }
      return { value: frame };
    }
    assert.equal(op, "act");
    assert.equal(lines.length, 1);
    const step = state.count;
    if (lookFirst) await looked[step].promise;
    // The look also waits until the series has the reply, except in "late", which is about that.
    if (fault !== "late") void read(socket).then(taken[step].resolve);
    const [action, x, y, x2, y2] = lines[0].split(" ");
    const at = (a, b) =>
      names.find(
        (name) =>
          Math.abs(a - targets[name].x - 32) <= 1 && Math.abs(b - targets[name].y - 24) <= 1,
      );
    const hit = at(x, y);
    assert.ok(hit);
    if (action === "scroll") assert.deepEqual([hit, x2, y2], ["scroll", "0", "120"]);
    if (action === "drag") assert.deepEqual([hit, at(x2, y2)], ["from", "to"]);
    state.hit = fault === "wrongTarget" ? "fieldA" : hit;
    state.count += fault === "duplicate" ? 2 : 1;
    await report();
    if (fault === "late") taken[step].resolve();
    if (fault === "actError") return { error: PRIVATE };
    if (fault?.suffix) return { value: [lines[0] + " (" + fault.suffix + ")"] };
    if (fault === "lost") return { chunks: [] };
    if (fault === "uncertain")
      return { value: [lines[0] + " (sent, no acknowledgement: it may have run)"] };
    if (fault === "simulated") return { value: [lines[0] + " (ok, simulated)"] };
    if (fault === "late" && state.count === 1) {
      await clickSeen;
      pass(200);
    }
    return { value: [lines[0] + " (ok)"] };
  });
  const rows = [];
  const result = await runSeries({
    home,
    seed: 123,
    openPage: async (opened) => {
      url = opened;
      reporting = setInterval(report, 10);
    },
    onRow: (row) => rows.push(structuredClone(row)),
    timeoutMs: SERIES_MS,
  });
  assert.notEqual(performance.now(), Infinity, "The series waited for something that never came.");
  assert.deepEqual(rows, result.rows, "write each row, including failures and skips");
  return { ...result, requests, lines: requests.flatMap(({ lines }) => lines ?? []) };
}

for (const order of ["", ", look first"]) {
  const name = `Drive measures 20 independent clicks plus scroll and drag without exposing the answer${order}`;
  test(name, unix, async (t) => {
    const { passed, rows, requests, lines } = await fakeSeries(t, undefined, order !== "");
    assert.ok(passed, JSON.stringify(rows.find((r) => !r.correct)));
    assert.equal(rows.length, 22);
    assert.equal(lines.length, 22);
    for (const row of rows) {
      assert.equal(row.version, 1);
      assert.equal(row.seed, 123);
      assert.equal(row.correct, true);
      assert.equal(row.hit, row.target);
      assert.ok(
        [row.ackMs, row.visibleMs, row.eventMs, row.dispatchMs].every(
          (ms) => Number.isFinite(ms) && ms >= 0,
        ),
      );
      assert.ok(row.visibleSeq > row.beforeSeq);
      assert.equal(row.unrelatedFrames, 0);
      assert.equal(row.sourceTimestampMissing, true);
      assert.equal(row.captureMs, null);
    }
    for (const request of requests) {
      assert.deepEqual(
        Object.keys(request).sort(),
        request.op === "act" ? ["lines", "op"] : ["op"],
      );
    }
    assert.doesNotMatch(JSON.stringify(rows), /jpeg|token|127\.0\.0\.1/);
  });
}

// One at a time, because they hold the same clock.
describe(
  "Drive stops on uncertainty, even when a button really changed",
  { concurrency: 1 },
  () => {
    for (const name of [
      "before",
      "after",
      "mode",
      "covered",
      "stale",
      "stall",
      "broken",
      "unrelated",
      "wrongPixels",
      "wrongTarget",
      "duplicate",
      "lost",
      "uncertain",
      "simulated",
      "late",
      "stale, look first",
      "stall, look first",
      "late, look first",
    ]) {
      const [fault, order] = name.split(", ");
      test(name, unix, async (t) => {
        const { passed, rows, lines } = await fakeSeries(t, fault, order !== undefined);
        if (fault === "late") {
          assert.ok(rows[0].visibleMs !== null && rows[0].visibleMs < rows[0].ackMs);
          assert.equal(rows[0].unrelatedFrames, 0);
          assert.equal(rows[0].captureMs, 123456);
          assert.equal(rows[0].sourceTimestampMissing, false);
          return;
        }
        assert.equal(passed, false);
        const steps = ["before", "mode", "covered"].includes(fault) ? 0 : 1;
        assert.equal(lines.length, steps, `${lines.length} steps sent: ${rows[0].reason}`);
        assert.equal(rows[0].correct, false);
        assert.equal(rows.length, 22);
        assert.ok(rows.slice(1).every((row) => row.result === "skip"));
        if (fault === "simulated") assert.equal(rows[0].rejected, true);
        if (fault === "lost" || fault === "uncertain") {
          assert.equal(rows[0].ackMs, null);
          assert.equal(rows[0].result, "unknown");
          assert.equal(rows[0].rejected, false);
          assert.match(rows[0].reason, /Do not retry/);
        }
        if (fault === "stale" || fault === "stall") assert.match(rows[0].reason, /stale pictures/);
        if (fault === "covered") assert.match(rows[0].reason, /two fresh pictures/);
        if (fault === "broken") assert.match(rows[0].reason, /unreadable/);
        if (fault === "unrelated") assert.match(rows[0].reason, /Newer pictures/);
        if (["stale", "unrelated", "wrongPixels"].includes(fault))
          assert.equal(rows[0].visibleMs, null);
      });
    }
  },
);

test("the Drive command requires explicit opt-in, a uint32 seed and a new output file", () => {
  const home = makeHome();
  const out = join(home, "existing.jsonl");
  writeFileSync(out, "keep");
  const run = (...args) =>
    spawnSync(process.execPath, [resolve(import.meta.dirname, "run-series.mjs"), ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
      timeout: 10_000,
    });
  for (const args of [
    [],
    ["--seed", "123", "--out", out],
    ["--drive", "--seed", "123"],
    ["--drive", "--seed", "4294967296", "--out", out],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:|seed/);
  }
  const result = run("--drive", "--seed", "0", "--out", out);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /new file|needs a Mac/);
});

for (const [suffix, rejected] of [
  ["error: no acknowledgement", false],
  ["error: failed after posting", false],
  ["denied: truncated (ok", false],
  ["denied: risk (not confirmed (local))", true],
  ["error: stale_target", true],
  ["error: denied: risk", true],
  ["denied: risk (not confirmed)", true],
  ["refused: not allowed", true],
  ["ok, would ask user", true],
]) {
  test("Drive classifies " + suffix + " after a visible hit", unix, async (t) => {
    const { rows, lines } = await fakeSeries(t, { suffix });
    const [row, ...rest] = rows;
    assert.equal(lines.length, 1);
    assert.equal(row.hit, row.target);
    assert.equal(row.ackMs, null);
    assert.equal(row.result, rejected ? "fail" : "unknown");
    assert.equal(row.rejected, rejected);
    if (!rejected) assert.match(row.reason, /Do not retry/);
    assert.equal(rest.length, 21);
    assert.ok(rest.every((r) => r.result === "skip"));
  });
}

for (const fault of ["beforeError", "afterError", "actError"]) {
  test("Drive omits raw controller errors from rows: " + fault, unix, async (t) => {
    const { rows, lines } = await fakeSeries(t, fault);
    assert.equal(lines.length, fault === "beforeError" ? 0 : 1);
    assert.equal(rows[0].result, fault === "actError" ? "unknown" : "fail");
    assert.doesNotMatch(JSON.stringify(rows), /PRIVATE_MARKER|private\.txt|second line/);
    assert.match(rows[0].reason, fault === "actError" ? /Do not retry/ : /observe/);
  });
}

test(
  "Drive CLI keeps discovery errors and paths private",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const home = makeHome();
    const requests = await mockFreefall(t, home, () => ({ error: PRIVATE }));
    const args = [
      resolve(import.meta.dirname, "run-series.mjs"),
      "--drive",
      "--seed",
      "123",
      "--out",
      join(home, "test-private.jsonl"),
    ];
    await assert.rejects(
      promisify(execFile)(process.execPath, args, {
        env: { ...process.env, HOME: home },
        timeout: 5000,
      }),
      (error) => {
        assert.equal(error.code, 1);
        assert.doesNotMatch(
          error.stdout + error.stderr,
          /PRIVATE_MARKER|private\.txt|second line|test-private/,
        );
        assert.match(error.stderr, /tasks/);
        return true;
      },
    );
    assert.deepEqual(requests, [{ op: "tasks" }]);
  },
);
