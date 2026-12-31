import { once } from "node:events";
import { mock } from "node:test";
import threads from "node:worker_threads";
import { expect, test } from "@playwright/test";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import sharp from "sharp";
import { decodes } from "../../electron/freefall/decode";
import { pictureBytes } from "../../electron/freefall/observe";
import { PICTURE } from "../helpers/picture";

// Whether a picture really is one. All pictures are made here, and none is of a screen.

const WIDTH = 320;
const STRIP = 16;
const STRIPS = 6;
const HEIGHT = STRIP * STRIPS;
const EOI = Buffer.from([0xff, 0xd9]);
const never = new AbortController().signal;

/** Marks like text, and noise, so that every part of the picture has data. */
function draw() {
  let seed = 1;
  const pixels = Buffer.alloc(WIDTH * HEIGHT * 3);
  for (let at = 0; at < pixels.length; at += 3) {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    pixels.set([seed % 97, (at / 3) % WIDTH > WIDTH / 2 ? 200 : 20, (seed >> 8) % 251], at);
  }
  return sharp(pixels, { raw: { width: WIDTH, height: HEIGHT, channels: 3 } });
}

/** The first bytes, not ending inside a pair that starts with 0xff. */
function before(bytes: Buffer, length: number) {
  let end = Math.floor(length);
  while (bytes[end - 1] === 0xff) end -= 1;
  return bytes.subarray(0, end);
}

/** Where the size is stated: 0xffc0 in a baseline picture, 0xffc2 in a progressive one. */
const sizeAt = (jpeg: Buffer) =>
  Math.max(...[0xc0, 0xc2].map((marker) => jpeg.indexOf(Buffer.from([0xff, marker, 0, 17, 8]))));
function sized(jpeg: Buffer, width: number, height: number) {
  const copy = Buffer.from(jpeg);
  copy.writeUInt16BE(height, sizeAt(copy) + 5);
  copy.writeUInt16BE(width, sizeAt(copy) + 7);
  return copy;
}

/** One restart marker for each row of blocks, as the encoder of macOS writes them. sharp cannot,
 * so this joins strips that were encoded on their own with the same tables. */
async function drawStrips() {
  const strips = await Promise.all(
    Array.from({ length: STRIPS }, (_, index) =>
      draw()
        .extract({ left: 0, top: index * STRIP, width: WIDTH, height: STRIP })
        .jpeg({ optimiseCoding: false })
        .toBuffer(),
    ),
  );
  const [first] = strips as [Buffer, ...Buffer[]];
  const scan = first.indexOf(Buffer.from([0xff, 0xda]));
  const data = scan + 2 + first.readUInt16BE(scan + 2);
  const interval = Buffer.from([0xff, 0xdd, 0, 4, 0, WIDTH / STRIP]);
  const head = Buffer.concat([first.subarray(0, scan), interval, first.subarray(scan, data)]);
  const rows = strips.map((strip) => strip.subarray(data, -2));
  const join = (rows: readonly Buffer[]) =>
    Buffer.concat([
      sized(head, WIDTH, HEIGHT),
      ...rows.flatMap((row, index) => [
        row,
        index < STRIPS - 1 ? Buffer.from([0xff, 0xd0 + index]) : EOI,
      ]),
    ]);
  return {
    whole: join(rows),
    cut: rows.map((_, cut) =>
      join(rows.map((row, index) => (index === cut ? before(row, row.length / 2) : row))),
    ),
  };
}

let pictures: Record<"baseline" | "progressive", Buffer> & {
  readonly strips: Awaited<ReturnType<typeof drawStrips>>;
};
test.beforeAll(async () => {
  pictures = {
    baseline: await draw().jpeg().toBuffer(),
    progressive: await draw().jpeg({ progressive: true }).toBuffer(),
    strips: await drawStrips(),
  };
});

/** Each thread that was started. `code` runs in place of the decoder's own. */
function watchThreads(code?: string) {
  const { Worker } = threads;
  const started: threads.Worker[] = [];
  mock.method(threads, "Worker", function (own: string, options: threads.WorkerOptions) {
    const thread = new Worker(code ?? own, options);
    started.push(thread);
    return thread;
  });
  return started;
}
test.afterEach(() => mock.restoreAll());

/** It is one JPEG from its start marker to its end marker, so only decoding it can tell. */
function expectFramed(jpeg: Buffer, name?: string) {
  const framed = pictureBytes({ seq: 1, jpeg: jpeg.toString("base64") });
  expect.soft(framed?.bytes.equals(jpeg), name).toBe(true);
}

test("whole pictures decode, and leave no thread", async () => {
  const started = watchThreads();
  const { baseline, progressive, strips } = pictures;
  const largest = await sharp({
    create: { width: 8192, height: 4096, channels: 3, background: "#369" },
  })
    .jpeg()
    .toBuffer();
  const good = {
    baseline,
    progressive,
    strips: strips.whole,
    "fill bytes": Buffer.concat([baseline.subarray(0, -2), Buffer.from([0xff, 0xff]), EOI]),
    "one pixel": Buffer.from(PICTURE.jpeg, "base64"),
    largest,
  };
  for (const [name, jpeg] of Object.entries(good)) {
    expectFramed(jpeg, name);
    expect.soft(await decodes(jpeg, never), name).toBe(true);
  }
  expect(started.map(({ threadId }) => threadId)).toEqual(Object.keys(good).map(() => -1));
});

test("a picture that was cut short is none, though the library fills it in", async () => {
  const { baseline, progressive, strips } = pictures;
  const start = baseline.indexOf(Buffer.from([0xff, 0xda])) + 14;
  const cut = [
    Buffer.concat([before(baseline, baseline.length - 12), EOI]),
    Buffer.concat([before(progressive, progressive.length / 2), EOI]),
    ...[0, 0.25, 0.5, 0.75].map((part) =>
      Buffer.concat([before(baseline, start + (baseline.length - start) * part), EOI]),
    ),
    ...strips.cut,
  ];
  const log = mock.method(console, "error", () => {});
  for (const [index, jpeg] of cut.entries()) {
    expectFramed(jpeg, `cut ${index}`);
    const filled = PhotonImage.new_from_byteslice(jpeg);
    expect.soft([filled.get_width(), filled.get_height()], `cut ${index}`).toEqual([WIDTH, HEIGHT]);
    expect.soft(await decodes(jpeg, never), `cut ${index}`).toBe(false);
  }
  // The library refused each of them. Nothing went wrong.
  expect(log.mock.calls).toHaveLength(0);
});

test("what has no picture in it, or a wrong size, starts no decoder", async () => {
  const started = watchThreads();
  const { baseline, progressive } = pictures;
  const size = sizeAt(baseline);
  const head = baseline.subarray(0, size);
  const own = baseline.subarray(size, size + 19);
  const rest = baseline.subarray(size + 19);
  for (const [name, jpeg] of Object.entries({
    "no size": Buffer.from("ffd8ffda0002ffd9", "hex"),
    "a size cut short": Buffer.concat([head, Buffer.from("ffc00002", "hex"), rest]),
    "two sizes": Buffer.concat([
      head,
      sized(baseline, 16, 16).subarray(size, size + 19),
      own,
      rest,
    ]),
    "no height": sized(baseline, WIDTH, 0),
    "too wide": sized(baseline, 8193, 16),
    "too tall, progressive": sized(progressive, 16, 8193),
    "too many pixels": sized(baseline, 5793, 5793),
  })) {
    expectFramed(jpeg, name);
    expect.soft(await decodes(jpeg, never), name).toBe(false);
  }
  expect(started).toEqual([]);
});

test("a picture whose time is up is none, and its decoder ends", async () => {
  const started = watchThreads();
  const { baseline } = pictures;
  expect(await decodes(baseline, AbortSignal.abort())).toBe(false);
  expect(started).toEqual([]);

  const stop = new AbortController();
  const busy = watchThreads("for (;;);");
  const answer = decodes(baseline, stop.signal);
  await once(busy[0]!, "online");
  stop.abort();
  expect(await answer).toBe(false);
  expect(busy.map(({ threadId }) => threadId)).toEqual([-1]);
});

for (const [name, code] of [
  ["fails", 'throw new TypeError("the decoder is broken");'],
  ["ends without an answer", "process.exit(0);"],
] as const) {
  test(`a decoder that ${name} shows nothing, and says so in the log`, async () => {
    const log = mock.method(console, "error", () => {});
    const started = watchThreads(code);
    expect(await decodes(pictures.baseline, never)).toBe(false);
    expect(started.map(({ threadId }) => threadId)).toEqual([-1]);
    expect(log.mock.calls).toHaveLength(1);
    expect(log.mock.calls[0]?.arguments).toEqual([
      "[freefall] checking a picture failed",
      expect.any(Error),
    ]);
  });
}
