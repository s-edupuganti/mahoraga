import assert from "node:assert/strict";
import test from "node:test";
import { LabError } from "./control.mjs";
import * as picture from "./picture.mjs";

const rect = (x, y, width, height) => ({ x, y, width, height });
const magenta = [255, 0, 255];

// Invent the page and its pixels separately so a bad report cannot move the ink.
function scene({ left = 0, top = 0, zoom = 1, width = 384, height = 256, compact = false } = {}) {
  const data = new Uint8Array(width * height * 4).fill(128);
  const image = { width, height, data };
  function paint(box, color) {
    for (let y = box.y; y < box.y + box.height; y++) {
      for (let x = box.x; x < box.x + box.width; x++) {
        assert.ok(x >= 0 && x < width && y >= 0 && y < height);
        data.set(color, (y * width + x) * 4);
      }
    }
  }
  const inset = compact ? 4 : 8;
  const size = compact ? 24 : 40;
  const marks = [inset, 256 - inset - size].flatMap((y) =>
    [inset, 384 - inset - size].map((x) => rect(x, y, size, size)),
  );
  const input = rect(100.25, 147.5, 180.5, 40.5);
  const button = rect(100, 80, 180, 40);
  const parity = rect(172, 8, 40, 40);
  const report = { marks, input, button, parity, clicks: 1 };
  for (const { x, y } of marks)
    paint(rect(left + x * zoom, top + y * zoom, size * zoom, size * zoom), magenta);
  paint(rect(left + 100 * zoom, top + 148 * zoom, 180 * zoom, 40 * zoom), picture.COLORS.input);
  paint(rect(left + 100 * zoom, top + 80 * zoom, 180 * zoom, 40 * zoom), picture.COLORS.button);
  paint(rect(left + 172 * zoom, top + 8 * zoom, 40 * zoom, 40 * zoom), [0, 0, 0]);
  return { image, report, paint };
}

test("an input sample at image width cannot borrow a yellow pixel from the following row", () => {
  const { image, report, paint } = scene();
  report.input = rect(383, 100, 4, 20);
  // The four quarter points are at x=384 or 386, y=105 or 115.
  for (const y of [106, 116]) paint(rect(0, y, 3, 1), picture.COLORS.input);
  assert.throws(() => picture.aimAt(image, report, "input"), LabError);
});

test("a parity sample left of the picture cannot borrow black from the previous row", () => {
  const { image, report, paint } = scene();
  report.parity = rect(-21, 100, 40, 40);
  paint(rect(383, 119, 1, 1), [0, 0, 0]);
  assert.throws(() => picture.showsNewestClick(image, report), LabError);
});

test("a series stamp cannot use 25 white samples from a different row", () => {
  const { image, report, paint } = scene();
  paint(rect(0, 109, 300, 1), [255, 255, 255]);
  const bad = { ...report, salt: 0, stamp: rect(384, 100, 300, 16) };
  assert.throws(() => picture.seriesView(image, bad).matches(0, null), LabError);
});

test("subpixel parity, stamps and fields cannot borrow a single coloured pixel", () => {
  const { image, report, paint } = scene();
  paint(rect(60, 30, 1, 1), [255, 255, 255]);
  const tiny = rect(60, 30, 0.5, 0.5);
  assert.throws(
    () => picture.showsNewestClick(image, { ...report, parity: tiny, clicks: 2 }),
    LabError,
  );
  assert.throws(
    () => picture.seriesView(image, { ...report, stamp: tiny, salt: 0 }).matches(0, null),
    LabError,
  );
  paint(tiny, picture.COLORS.input);
  assert.throws(() => picture.measureField(image, { ...report, input: tiny }), LabError);
});

test("check the complete input and viewport, even when all four samples look right", () => {
  const { image, report, paint } = scene();
  // With a margin around the viewport these colours are on the display but outside the page.
  const wider = scene({ width: 440 });
  wider.paint(rect(290, 100, 120, 20), picture.COLORS.input);
  wider.report.input = rect(290, 100, 120, 20);
  assert.throws(() => picture.aimAt(wider.image, wider.report, "input"), LabError);
  paint(rect(290, 100, 94, 20), picture.COLORS.input);
  report.input = rect(290, 100, 94.01, 20);
  assert.throws(() => picture.aimAt(image, report, "input"), LabError);
  for (const change of [{ left: -1 }, { top: -1 }, { width: 383 }, { height: 255 }]) {
    const clipped = scene(change);
    assert.throws(() => picture.aimAt(clipped.image, clipped.report, "input"), LabError);
  }
});

test("invalid sizes, coordinates, RGBA storage and missing or reversed corners cannot fit", () => {
  const { image, report } = scene();
  for (const change of [
    { width: 0 },
    { height: -2 },
    { width: Number.MIN_VALUE },
    { height: Infinity },
    { x: NaN },
    { y: "147" },
    { width: 180, x: Number.MAX_VALUE },
  ]) {
    const bad = { ...report, input: { ...report.input, ...change } };
    assert.throws(() => picture.aimAt(image, bad, "input"), LabError);
  }
  for (const bad of [
    null,
    { ...image, width: 1.25 },
    { ...image, height: 0 },
    { ...image, data: image.data.subarray(4) },
  ])
    assert.throws(() => picture.aimAt(bad, report, "button"), LabError);
  const [tl, tr, bl, br] = report.marks;
  for (const marks of [
    [tl, tr, bl],
    [tr, tl, br, bl],
    [tl, tr, bl, bl],
    [tl, tr, null, br],
    [tl, tr, bl, { ...br, width: 39 }],
    [tl, tr, bl, { ...br, height: 0 }],
    [tl, tr, bl, { ...br, x: br.x - 1 }],
  ])
    assert.throws(() => picture.aimAt(image, { ...report, marks }, "input"), LabError);
});

test("ambiguous marks, mismatched X and Y scales and excessive residuals are held", () => {
  for (const extra of ["fifth", "aspect", "shift", "height"]) {
    const { image, report, paint } = scene({ width: 440 });
    if (extra === "fifth") paint(rect(58, 60, 40, 40), magenta);
    if (extra === "aspect") {
      for (const y of [8, 208]) {
        paint(rect(336, y, 40, 40), [128, 128, 128]);
        paint(rect(350, y, 40, 40), magenta);
      }
    }
    if (extra === "shift") {
      paint(rect(336, 208, 40, 40), [128, 128, 128]);
      paint(rect(339, 208, 40, 40), magenta);
    }
    if (extra === "height") paint(rect(336, 248, 40, 3), magenta);
    assert.throws(() => picture.aimAt(image, report, "input"), LabError, extra);
  }
});

test("identity geometry keeps fractional field edges and floors only the aimed pixel", () => {
  const { image, report, paint } = scene();
  assert.deepEqual(picture.aimAt(image, report, "input"), { x: 190, y: 167 });
  assert.deepEqual(picture.aimAt(image, report, "button"), { x: 190, y: 100 });
  assert.ok(picture.showsNewestClick(image, report));
  assert.equal(picture.showsNewestClick(image, { ...report, clicks: 2 }), false);
  paint(rect(145, 157, 1, 1), [0, 0, 0]);
  assert.throws(() => picture.aimAt(image, report, "input"), /Something covers/);
  assert.throws(() => picture.measureField(image, report), /Something covers/);
});

test("a translated window reports its unrounded fit and each observed corner error", () => {
  const { image, report, paint } = scene({
    left: 14,
    top: 23,
    zoom: 1.25,
    width: 520,
    height: 370,
  });
  // One extra column per marker puts each measured centre half a pixel to the right.
  for (const x of [74, 484]) for (const y of [33, 283]) paint(rect(x, y, 1, 50), magenta);
  paint(rect(434, 333, 51, 2), magenta);
  const fit = picture.measureField(image, { ...report, devicePixelRatio: 3 });
  assert.deepEqual(fit.origin, { x: 14.5, y: 23 });
  assert.equal(fit.scaleX, 1.25);
  assert.equal(fit.scaleY, 1.25);
  const residual = { x: 0, y: 0, width: 1, height: 0 };
  assert.deepEqual(fit.residuals, [residual, residual, residual, { ...residual, y: 1, height: 2 }]);
  assert.deepEqual(fit.viewport, { left: 14.5, top: 23, right: 494.5, bottom: 343 });
  assert.deepEqual(fit.field, { left: 139.8125, top: 207.375, right: 365.4375, bottom: 258 });
  assert.deepEqual(picture.aimAt(image, report, "input"), { x: 252, y: 232 });
});

test("both series layouts check the stamp and only the requested visible target", () => {
  for (const compact of [true, false]) {
    const { image, report, paint } = scene({ compact });
    const stamp = rect(50, 8, 275, 16);
    const targets = { fieldA: report.input, close: rect(0, 0, 0, 0) };
    paint(stamp, [255, 255, 255]);
    const view = picture.seriesView(image, { ...report, salt: 0, stamp, targets });
    assert.equal(view.matches(0, null), true);
    assert.equal(view.matches(1, "one"), false);
    assert.deepEqual(view.aim("fieldA"), { x: 190, y: 167 });
    assert.throws(() => view.aim("close"), LabError);
    paint(rect(145, 157, 1, 1), [0, 0, 0]);
    assert.throws(() => view.aim("fieldA"), /Something covers/);
  }
});
