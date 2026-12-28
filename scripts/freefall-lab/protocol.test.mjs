import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { describe } from "node:test";
import { ask, findFreefall } from "./control.mjs";
import { paced, runLab, table, timings } from "./lab.mjs";
import { startPage } from "./page.mjs";
import { COLORS } from "./picture.mjs";

const { jpegjs } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");
const TOKEN = "a1".repeat(16);
const unix = { skip: process.platform === "win32" && "Freefall's control socket is a Unix socket" };

/** A home folder of its own, so the real ~/.freefall is never looked at. */
function makeHome() {
  const home = mkdtempSync(join(tmpdir(), "lab-"));
  mkdirSync(join(home, ".freefall"));
  return home;
}

/** Answers each request with `reply(request)`: a value for Freefall's usual reply, or raw chunks. */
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
      const answer = await reply(request);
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
    if (op === "tasks") return { value: [] };
    if (op === "act") {
      const value = lines.map(run);
      await report();
      return { value };
    }
    looks += 1;
    if (looks === faults.modeChangesAt) mode = "background";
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
