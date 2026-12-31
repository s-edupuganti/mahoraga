import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import sharp from "sharp";
import {
  launchPackagedDesktop,
  makeUserDataDir,
  type DesktopHarness,
} from "../helpers/electron-app";
import { sharesFolder } from "../helpers/temporary-folder";

// Can the packaged app decode a picture of the screen? The adapter that needs it (observe.ts) is
// not in use yet, and neither are the two checks in ./observation-decoder. So the spec brings
// those itself. The image library and everything it runs on come from the package.
//
// Run `pnpm --filter @pi-gui/desktop run package:dir` first. All pictures are generated here.

type Probe = typeof import("./observation-decoder/probe");
const desktopDir = resolve(__dirname, "../..");
const WIDTH = 320;
const STRIP = 16;
const STRIPS = 12;
const HEIGHT = STRIP * STRIPS;

const EOI = Buffer.from([0xff, 0xd9]);
type Picture = readonly [name: string, bytes: Buffer];

/** Text-like marks, a gradient and noise, so that every part of the picture has data. */
function draw() {
  let seed = 1;
  const pixels = Buffer.alloc(WIDTH * HEIGHT * 3);
  for (let at = 0; at < pixels.length; at += 3) {
    const [x, y] = [(at / 3) % WIDTH, Math.floor(at / 3 / WIDTH)];
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    const mark = x < WIDTH / 2 && (x * 7 + y * 13) % 11 < 4;
    const noise = x > WIDTH * 0.7 ? seed % 97 : 0;
    pixels.set([mark ? 20 : 90 + noise, 60 + y / 2 + noise, mark ? 40 : 200 - x / 4], at);
  }
  return sharp(pixels, { raw: { width: WIDTH, height: HEIGHT, channels: 3 } });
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
  const scan = strips[0]!.indexOf(Buffer.from([0xff, 0xda]));
  const data = scan + 2 + strips[0]!.readUInt16BE(scan + 2);
  const interval = Buffer.from([0xff, 0xdd, 0, 4, 0, WIDTH / STRIP]);
  const head = [strips[0]!.subarray(0, scan), interval, strips[0]!.subarray(scan, data)];
  const assemble = (rows: readonly Buffer[]) =>
    Buffer.concat([
      sized(Buffer.concat(head), WIDTH, HEIGHT),
      ...rows.flatMap((row, index) => [
        row,
        index < STRIPS - 1 ? Buffer.from([0xff, 0xd0 + (index % 8)]) : EOI,
      ]),
    ]);
  const rows = strips.map((strip) => strip.subarray(data, -2));
  return {
    whole: assemble(rows),
    /** The same with the second half of one strip missing. */
    cut: (index: number) =>
      assemble(rows.map((row, at) => (at === index ? before(row, row.length / 2) : row))),
  };
}

/** The first bytes, not ending inside a pair that starts with 0xff. */
function before(bytes: Buffer, length: number) {
  let end = Math.floor(length);
  while (bytes[end - 1] === 0xff) end -= 1;
  return bytes.subarray(0, end);
}

/** Where the size is stated: 0xffc0 in a baseline picture, 0xffc2 in a progressive one. */
function sizeAt(jpeg: Buffer) {
  const at = [0xc0, 0xc2].map((marker) => jpeg.indexOf(Buffer.from([0xff, marker, 0, 17, 8])));
  return Math.max(...at);
}
function sized(jpeg: Buffer, width: number, height: number) {
  const copy = Buffer.from(jpeg);
  copy.writeUInt16BE(height, sizeAt(copy) + 5);
  copy.writeUInt16BE(width, sizeAt(copy) + 7);
  return copy;
}

async function drawAll() {
  const baseline = await draw().jpeg().toBuffer();
  const progressive = await draw().jpeg({ progressive: true }).toBuffer();
  const strips = await drawStrips();
  const size = sizeAt(baseline);
  const twice = sized(baseline, 8193, 8193).subarray(size, size + 19);
  const wrong = Buffer.from(baseline);
  wrong[1] = 0xd9;

  const good: Picture[] = [
    ["baseline", baseline],
    ["progressive", progressive],
    ["strips", strips.whole],
    ["fill-bytes", Buffer.concat([baseline.subarray(0, -2), Buffer.from([0xff, 0xff]), EOI])],
  ];
  const adapter: Picture[] = [
    ["no-end-marker", before(baseline, baseline.length / 2)],
    ["joined", Buffer.concat([baseline, progressive])],
    ["trailing-data", Buffer.concat([baseline, Buffer.from("extra")])],
    ["wrong-marker", wrong],
    ["png", await draw().png().toBuffer()],
  ];
  const check: Picture[] = [
    ["8193x8193", sized(baseline, 8193, 8193)],
    ["8193x8193-progressive", sized(progressive, 8193, 8193)],
    ["60000x60000", sized(baseline, 60_000, 60_000)],
    // Each side is allowed. Together they are 4,417 pixels over the limit of 32 x 1024 x 1024.
    ["5793x5793", sized(baseline, 5793, 5793)],
    ["8193x16", sized(baseline, 8193, 16)],
    ["no-height", sized(baseline, WIDTH, 0)],
    [
      "two-sizes",
      Buffer.concat([baseline.subarray(0, size + 19), twice, baseline.subarray(size + 19)]),
    ],
  ];
  // Each still ends with an end marker, so the adapter takes it for a whole picture.
  const atLimit: Picture[] = [
    [
      "8192x4096",
      await sharp({ create: { width: 8192, height: 4096, channels: 3, background: "#369" } })
        .jpeg()
        .toBuffer(),
    ],
  ];
  const library: Picture[] = [
    // The size of the one above, which decodes. This one has far too little data for it.
    ["cut-8192x4096", sized(baseline, 8192, 4096)],
    ["cut-progressive", Buffer.concat([before(progressive, progressive.length / 2), EOI])],
    ["cut-last-bytes", Buffer.concat([before(baseline, baseline.length - 12), EOI])],
    ...Array.from({ length: 12 }, (_, index): Picture => {
      const start = baseline.indexOf(Buffer.from([0xff, 0xda])) + 14;
      const length = start + ((baseline.length - start) * index) / 12;
      return [`cut-baseline-${index}`, Buffer.concat([before(baseline, length), EOI])];
    }),
    ...Array.from({ length: STRIPS }, (_, index): Picture => [
      `cut-strip-${index}`,
      strips.cut(index),
    ]),
  ];
  const lastScan = progressive.lastIndexOf(Buffer.from([0xff, 0xda]));
  const missed: Picture[] = [
    ["without-last-scan", Buffer.concat([progressive.subarray(0, lastScan), EOI])],
  ];
  return { good, adapter, check, atLimit, library, missed };
}

test.describe("decoding a picture of the screen in the package", () => {
  let harness: DesktopHarness | undefined;
  let folder: string;
  let userDataDir: string;
  let pictures: Awaited<ReturnType<typeof drawAll>>;

  test.beforeAll(async () => {
    // Outside the checkout, so that nothing in it can be found from there.
    folder = await mkdtemp(join(tmpdir(), "mahoraga-observation-"));
    pictures = await drawAll();
    for (const [name, bytes] of Object.values(pictures).flat())
      await writeFile(join(folder, `${name}.jpg`), bytes);
    for (const [name, bytes] of pictures.good)
      await writeFile(
        join(folder, `${name}.rgba`),
        await sharp(bytes, { failOn: "warning" }).ensureAlpha().raw().toBuffer(),
      );

    const { metafile } = await build({
      absWorkingDir: desktopDir,
      entryPoints: ["probe", "worker"].map((name) =>
        join(__dirname, `observation-decoder/${name}.ts`),
      ),
      outdir: folder,
      bundle: true,
      platform: "node",
      external: ["electron"],
      metafile: true,
    });
    // All that the package is given. The library is not in it.
    expect(Object.keys(metafile.inputs).sort()).toEqual([
      "electron/freefall/observe.ts",
      "tests/production/observation-decoder/decoder.ts",
      "tests/production/observation-decoder/probe.ts",
      "tests/production/observation-decoder/worker.ts",
    ]);

    userDataDir = await makeUserDataDir();
    harness = await launchPackagedDesktop(userDataDir, {
      testMode: "background",
      scrubProviderEnv: true,
      envOverrides: { HOME: folder },
    });
    await harness.firstWindow();
  });
  // One app for all of them, so its folder also stays when a later one fails.
  test.beforeEach(() => sharesFolder(userDataDir));
  test.afterAll(() => harness?.close());

  /** Calls one function of the probe in the main process of the packaged app. */
  async function inApp<Name extends keyof Probe>(name: Name, ...input: Parameters<Probe[Name]>) {
    const result = await harness!.electronApp.evaluate(
      (_electron, { file, name, input }) => {
        const { createRequire } = process.getBuiltinModule("node:module");
        const probe = createRequire(file)(file) as Record<string, (...input: unknown[]) => unknown>;
        return probe[name]!(...input);
      },
      { file: join(folder, "probe.js"), name, input: input as unknown[] },
    );
    return result as Awaited<ReturnType<Probe[Name]>>;
  }
  /** Offers each picture to the adapter and checks how it ends, and how many threads that took. */
  async function expectStage(list: readonly Picture[], stage: string, workers: number) {
    const names = list.map(([name]) => name);
    const found = await inApp("outcomes", names);
    const ends = Object.entries(found).map(([name, { stage, workers }]) => [
      name,
      { stage, workers },
    ]);
    expect(Object.fromEntries(ends)).toEqual(
      Object.fromEntries(names.map((name) => [name, { stage, workers }])),
    );
    return Object.entries(found);
  }

  test("the package has the pinned image library and not the one of the unit tests", async () => {
    const facts = await inApp("packageFacts");
    const manifest = JSON.parse(await readFile(join(desktopDir, "package.json"), "utf8")) as {
      readonly dependencies: Readonly<Record<string, string>>;
    };
    const logs = join(userDataDir, "logs");
    const [log] = await readdir(logs);
    const started = (await readFile(join(logs, log!), "utf8")).match(/ app\.started (.*)/)?.[1];
    expect(started).toContain("packaged=true");

    // The adapter is not in the package, so it comes from the checkout.
    const { stdout } = await promisify(execFile)(
      "git",
      ["describe", "--always", "--dirty", "--exclude", "*"],
      { cwd: desktopDir },
    );
    const evidence = JSON.stringify({ app: started, adapter: stdout.trim(), ...facts });
    console.log(evidence);
    await test.info().attach("package", { body: evidence, contentType: "application/json" });

    expect(facts).toMatchObject({ packaged: true, asar: true });
    expect(facts).toMatchObject({
      sharp: "MODULE_NOT_FOUND",
      imageFolders: ["@silvia-odwyer"],
    });
    expect(facts.photon).toBe(manifest.dependencies["@silvia-odwyer/photon-node"]);
    // markStops relies on how this version reads ahead.
    expect(facts.jpegDecoder).toEqual(["jpeg-decoder-0.3.1"]);
    expect(await inApp("decodeUnchecked", "baseline")).toMatchObject({
      fromPackage: true,
      size: `${WIDTH}x${HEIGHT}`,
    });
  });

  test("whole pictures come through the adapter with their size and pixels", async () => {
    for (const [name, { size, difference }] of await expectStage(
      pictures.good,
      "decoded, shown",
      1,
    )) {
      expect.soft(size, name).toBe(`${WIDTH}x${HEIGHT}`);
      // The two decoders round differently.
      expect.soft(difference, name).toBeLessThanOrEqual(3);
    }
  });

  test("a picture that is not one whole JPEG never reaches the decoder", async () => {
    await expectStage(pictures.adapter, "adapter", 0);
  });

  test("a wrong size is refused before the decoder starts and before any buffer is made", async () => {
    // First that the count sees a buffer however it is made, and also while an earlier one goes,
    // and those that a whole picture needs.
    expect(await inApp("seesBuffers", 1024 * 1024)).toEqual([]);
    const [[, whole] = []] = await expectStage(pictures.good, "decoded, shown", 1);
    expect(Math.max(...(whole?.buffers ?? []))).toBeGreaterThan(pictures.good[0]![1].length);
    for (const [name, { buffers, atOnce }] of await expectStage(pictures.check, "size", 0))
      expect.soft({ buffers, atOnce }, name).toEqual({ buffers: [], atOnce: true });
    // Without the check the library makes room for the size that the picture claims.
    const { memoryBytes } = await inApp("decodeUnchecked", "8193x8193-progressive");
    expect(memoryBytes).toBeGreaterThan(8193 * 8193 * 3);
  });

  test("a cut picture that ends like a whole one is refused", async () => {
    await expectStage(pictures.library, "library", 1);
    // Without the marks the library would have shown each of them, so it is not refused for
    // another fault.
    for (const [name] of pictures.library)
      expect.soft(await inApp("decodeUnchecked", name), name).toMatchObject({
        size: name === "cut-8192x4096" ? "8192x4096" : `${WIDTH}x${HEIGHT}`,
      });
  });

  test("a whole picture of the largest size allowed decodes", async () => {
    const [[, end] = []] = await expectStage(pictures.atLimit, "decoded, shown", 1);
    expect(end?.size).toBe("8192x4096");
  });

  test("a trap after the library took the picture is a failure, not a refusal", async () => {
    const { baseline } = await inApp("outcomes", ["baseline"], { trapsLater: true });
    expect(baseline?.stage).toBe("failed: RuntimeError: a trap after the picture was taken");
  });

  test("known gap: a progressive picture without its last scan is shown", async () => {
    // It is less sharp, but nothing in it says so. sharp takes it as well.
    await expectStage(pictures.missed, "decoded, shown", 1);
  });

  test("the marks before a restart fit how far this library reads ahead", async () => {
    const cut = pictures.library
      .map(([name]) => name)
      .filter((name) => name.startsWith("cut-strip"));
    expect(await inApp("readAhead", "strips", cut, [2, 3, 4, 5, 6, 7])).toEqual({
      good: [2, 3, 4, 5, 6],
      cut: [3, 4, 5, 6, 7],
    });
  });

  for (const [change, result] of [
    ["left alone", "shown"],
    ["cancelled", "nothing, cancelled"],
    ["expired", "nothing"],
    ["retired", "nothing"],
  ] as const) {
    test(`a request that is ${change} before it gets its decoded picture gives ${result}`, async () => {
      expect(await inApp("decodeLate", "progressive", change)).toEqual({
        result,
        decoded: `${WIDTH}x${HEIGHT}`,
      });
    });
  }

  for (const [change, expected] of [
    ["cancelled", { stoppedAtOnce: true, byCaller: true, result: "nothing, cancelled" }],
    ["expired", { stoppedAtOnce: true, byCaller: false, result: "nothing" }],
    ["superseded", { stoppedAtOnce: true, byCaller: false, result: "nothing", secondGoesOn: true }],
  ] as const) {
    test(`a request that is ${change} stops a decoder that is still busy`, async () => {
      const decoders = change === "superseded" ? 2 : 1;
      expect(await inApp("stopBusy", "baseline", change)).toEqual({
        ...expected,
        busy: true,
        limits: Array(decoders).fill(3_000),
        limitsLeft: 0,
        decodes: Array(decoders).fill("cancelled"),
        threads: Array(decoders).fill("ended"),
      });
    });
  }
});
