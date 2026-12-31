import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { LabError } from "./control.mjs";
import * as picture from "./picture.mjs";

const rect = (x, y, width, height) => ({ x, y, width, height });
const magenta = [255, 0, 255];
const { jpegjs } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");

// Invent the page and its pixels separately so a bad report cannot move the ink.
function scene({
  left = 0,
  top = 0,
  zoom = 1,
  width = 384,
  height = 256,
  pageWidth = 384,
  pageHeight = 256,
  compact = false,
} = {}) {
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
  const marks = [inset, pageHeight - inset - size].flatMap((y) =>
    [inset, pageWidth - inset - size].map((x) => rect(x, y, size, size)),
  );
  const input = rect(100.25, 147.5, 180.5, 40.5);
  const button = rect(100, 80, 180, 40);
  const parity = rect(172, 8, 40, 40);
  const report = { marks, input, button, parity, clicks: 1 };
  // Snap each edge separately, as a rasterizer does for fractional zoom.
  function rasterize({ x, y, width, height }, color) {
    const px = Math.round(x * zoom);
    const py = Math.round(y * zoom);
    paint(
      rect(
        left + px,
        top + py,
        Math.round((x + width) * zoom) - px,
        Math.round((y + height) * zoom) - py,
      ),
      color,
    );
  }
  for (const mark of marks) rasterize(mark, magenta);
  rasterize(rect(100, 148, 180, 40), picture.COLORS.input);
  rasterize(button, picture.COLORS.button);
  rasterize(parity, [0, 0, 0]);
  return { image, report, paint };
}

const full = { pageWidth: 1000, pageHeight: 600, width: 1000, height: 600 };
const scaled = { ...full, zoom: 0.9, width: 900, height: 540 };
const outward = { pageWidth: 385, pageHeight: 385, width: 405, height: 405, zoom: 405 / 385 };

// A scaled screenshot blends the fractional part of each magenta square
// with the white page before JPEG compression and colour thresholding.
function scaledPage(pixels, { cropRight = 0, cropBottom = 0, square = false } = {}) {
  const zoom = pixels / 1512;
  const pageHeight = square ? 1512 : 830;
  const pad = square ? 0 : 40;
  const width = pixels - cropRight;
  const height = Math.round(pageHeight * zoom) + 2 * pad - cropBottom;
  const { image, report, paint } = scene({ width, height, zoom, pageWidth: 1512, pageHeight });
  image.data.fill(255);
  for (const mark of report.marks) {
    const left = mark.x * zoom;
    const right = left + mark.width * zoom;
    const top = mark.y * zoom + pad;
    const bottom = top + mark.height * zoom;
    for (let y = Math.floor(top); y < bottom; y++) {
      for (let x = Math.floor(left); x < right; x++) {
        const area =
          (Math.min(x + 1, right) - Math.max(x, left)) *
          (Math.min(y + 1, bottom) - Math.max(y, top));
        image.data[4 * (y * width + x) + 1] = 255 * (1 - area);
      }
    }
  }
  report.input = rect(516, 455, 480, 80);
  const { x, y, width: w, height: h } = report.input;
  const lower = (value) => Math.floor(value * zoom);
  const upper = (value) => Math.ceil(value * zoom);
  paint(rect(lower(x), pad + lower(y), upper(w), upper(h)), picture.COLORS.input);
  return { image, report };
}

const compressed = (image) => picture.readPicture(jpegjs.encode(image, 80).data.toString("base64"));

for (const pixels of [1024, 1280, 1568]) {
  test(`blended corners on a full-width ${pixels}px page survive JPEG encoding`, () => {
    const { image, report } = scaledPage(pixels);
    for (const source of [image, compressed(image)]) {
      assert.deepEqual(picture.aimAt(source, report, "input"), {
        x: pixels / 2,
        y: 40 + Math.floor((495 * pixels) / 1512),
      });
    }
    const cut = scaledPage(pixels, { cropRight: 1 });
    assert.throws(() => picture.measureField(cut.image, cut.report), /clipped/);
    assert.throws(() => picture.measureField(compressed(cut.image), cut.report), /clipped/);
  });
}

test("a blended fit on both axes cannot move the aim or excuse a clipped field or page", () => {
  const { image, report } = scaledPage(1024, { square: true });
  const fit = picture.measureField(image, report);
  assert.ok(fit.viewport.top < 0 && fit.viewport.left < 0);
  assert.equal(fit.origin.y, 18.5 - 28 * fit.scaleY);
  const input = { ...report.input, y: 0 };
  assert.throws(() => picture.aimAt(image, { ...report, input }, "input"), /clipped/);
  const cut = scaledPage(1024, { square: true, cropBottom: 1 });
  assert.throws(() => picture.measureField(compressed(cut.image), cut.report), /clipped/);
});

test("tint on one side cannot contradict evidence of a one-pixel crop", () => {
  const { image, report, paint } = scene({
    pageWidth: 385,
    pageHeight: 385,
    width: 365,
    height: 365,
    zoom: 0.948,
    left: -1,
  });
  for (const y of [8, 319]) paint(rect(7, y, 1, 38), [255, 51, 255]);
  assert.throws(() => picture.measureField(image, report), /clipped/);
  // Only one edge crosses the threshold. The other mark still shows the crop.
  paint(rect(7, 319, 1, 38), [255, 130, 255]);
  assert.throws(() => picture.measureField(image, report), /clipped/);
  // Zoom can make corresponding CSS edges differ by a fractional pixel.
  for (const offset of [1 / 64, -1 / 64, 0.012]) {
    report.marks[2].x = 8 + offset;
    assert.throws(() => picture.measureField(image, report), /clipped/);
  }
});

test("a fractional CSS layout keeps the measured mark centres", () => {
  const { image, report } = scene(full);
  report.marks[0].x += 0.012;
  const measured = picture.measureField(image, report);
  assert.equal(measured.scaleX, 944 / (972 - 28.012));
  assert.ok(measured.origin.x < 0 && measured.origin.x > -0.02);
  report.marks[1].height -= 0.012;
  report.marks[2].width += 0.012;
  report.marks[3].x -= 0.012;
  assert.deepEqual(picture.aimAt(image, report, "button"), { x: 189, y: 100 });
  report.marks[0].x += 0.05;
  assert.throws(() => picture.measureField(image, report), LabError);
});

test("rounded marks can extrapolate just outside the picture without clipping the fit", () => {
  const { image, report } = scene(scaled);
  const fit = picture.measureField(image, report);
  assert.equal(fit.scaleX, 850 / 944);
  assert.equal(fit.scaleY, 490 / 544);
  assert.equal(fit.viewport.left, 25 - 28 * fit.scaleX);
  assert.equal(fit.viewport.top, 25 - 28 * fit.scaleY);
  assert.ok(fit.viewport.left < 0 && fit.viewport.top < 0);
  assert.ok(fit.viewport.right > 900 && fit.viewport.bottom > 540);
  assert.deepEqual(picture.aimAt(image, report, "input"), { x: 171, y: 150 });
  assert.ok(picture.showsNewestClick(image, report));
});

test("rounded horizontal edges tolerate a noisy mark with ample vertical clearance", () => {
  const { image, report, paint } = scene({ ...scaled, height: 600, top: 30 });
  paint(rect(857, 563, 36, 1), magenta);
  const fit = picture.measureField(image, report);
  assert.ok(fit.viewport.left < 0 && fit.viewport.right > image.width);
  assert.equal(fit.residuals[3].y, 0.5);
  assert.deepEqual(picture.aimAt(image, report, "input"), { x: 171, y: 180 });
  report.input.x = 0;
  assert.throws(() => picture.measureField(image, report), /clipped/);
});

test("rounded vertical edges tolerate a noisy mark with ample horizontal clearance", () => {
  const { image, report, paint } = scene({ ...scaled, width: 960, left: 30 });
  paint(rect(923, 497, 1, 36), magenta);
  const fit = picture.measureField(image, report);
  assert.ok(fit.viewport.top < 0 && fit.viewport.bottom > image.height);
  assert.equal(fit.residuals[3].x, 0.5);
  assert.deepEqual(picture.aimAt(image, report, "input"), { x: 201, y: 150 });
  report.input.y = 0;
  assert.throws(() => picture.measureField(image, report), /clipped/);
});

test("steady marks at 90% zoom keep the field aim even with only one pixel of padding", () => {
  for (const compact of [false, true]) {
    for (const pad of [0, 1]) {
      const { image, report } = scene({
        ...scaled,
        compact,
        left: pad,
        top: pad,
        width: scaled.width + 2 * pad,
        height: scaled.height + 2 * pad,
      });
      const view = picture.seriesView(image, {
        ...report,
        stamp: rect(60, 8, 275, 16),
        targets: { fieldA: report.input },
      });
      assert.deepEqual(view.aim("fieldA"), { x: 171 + pad, y: (compact ? 151 : 150) + pad });
    }
  }
});

// Shift one fitted corner inward by two pixels. The fourth mark still
// meets the residual limit, and the fitted edge appears inside the picture.
// Padding the opposite axis puts the entire fitted viewport inside too.
for (const pad of [0, 8]) {
  const grey = [128, 128, 128];
  const vertical = { ...scaled, height: 569, width: scaled.width + 2 * pad, left: pad };
  const horizontal = { ...scaled, width: 929, height: scaled.height + 2 * pad, top: pad };
  const cases = {
    bottom: [{ ...vertical, top: 30 }, rect(7 + pad, 525, 36, 2), rect(7 + pad, 561, 36, 2)],
    right: [{ ...horizontal, left: 30 }, rect(885, 7 + pad, 2, 36), rect(921, 7 + pad, 2, 36)],
    top: [{ ...vertical, top: -1 }, rect(7 + pad, 42, 36, 2), rect(7 + pad, 6, 36, 2)],
    left: [{ ...horizontal, left: -1 }, rect(42, 7 + pad, 2, 36), rect(6, 7 + pad, 2, 36)],
  };
  for (const [side, [size, add, remove]] of Object.entries(cases)) {
    test(`corner noise cannot hide a pixel cropped at the ${side} with ${pad}px cross-axis padding`, () => {
      const { image, report, paint } = scene(size);
      paint(add, magenta);
      paint(remove, grey);
      assert.throws(() => picture.measureField(image, report), /clipped/);
    });
  }
}

test("half a pixel of marker rounding can extrapolate farther at the page edges", () => {
  const { image, report } = scene(outward);
  const fit = picture.measureField(image, report);
  assert.equal(fit.scaleX, 347 / 329);
  assert.equal(fit.scaleY, 347 / 329);
  assert.ok(fit.viewport.left < -0.5 && fit.viewport.top < -0.5);
  assert.ok(fit.viewport.right > 405.5 && fit.viewport.bottom > 405.5);
  assert.deepEqual(picture.aimAt(image, report, "input"), { x: 200, y: 176 });
  const input = { ...report.input, x: 0 };
  assert.throws(() => picture.measureField(image, { ...report, input }), /clipped/);
});

test("viewport uncertainty does not excuse clipping a pixel or any part of a target", () => {
  // Marks round outwards at 90% and inwards at 110%.
  for (const size of [scaled, outward, { ...full, zoom: 1.1, width: 1100, height: 660 }]) {
    for (const change of [
      { left: -1 },
      { top: -1 },
      { width: size.width - 1 },
      { height: size.height - 1 },
    ]) {
      const { image, report } = scene({ ...size, ...change });
      assert.throws(() => picture.measureField(image, report), /clipped/);
    }
  }
  const { image, report, paint } = scene(scaled);
  paint(rect(0, 270, 90, 22), picture.COLORS.input);
  const clipped = rect(0, 300, 100, 24);
  assert.throws(() => picture.measureField(image, { ...report, input: clipped }), /clipped/);
  assert.throws(() => picture.aimAt(image, { ...report, input: clipped }, "input"), /clipped/);
  assert.throws(() => picture.showsNewestClick(image, { ...report, parity: clipped }), /clipped/);
  assert.throws(() => picture.seriesView(image, { ...report, stamp: clipped }), /clipped/);
});

// The measured centres put the clipped edge only 0.468 pixels outside.
// The marker edges still rule out a fully visible viewport.
for (const [side, change] of Object.entries({
  left: { left: -1 },
  top: { top: -1 },
  right: { width: 364 },
  bottom: { height: 364 },
})) {
  test(`inward marker rounding cannot hide a pixel clipped at the ${side}`, () => {
    const size = { pageWidth: 385, pageHeight: 385, width: 365, height: 365, zoom: 0.948 };
    const visible = scene(size);
    assert.doesNotThrow(() => picture.measureField(visible.image, visible.report));
    const { image, report } = scene({ ...size, ...change });
    assert.throws(() => picture.measureField(image, report), /clipped/);
  });
}

test("fractional compact layout remains series-only", () => {
  const { image, report, paint } = scene({ compact: true });
  report.marks[0].width += 0.012;
  const stamp = rect(50, 8, 275, 16);
  paint(stamp, [255, 255, 255]);
  const view = picture.seriesView(image, {
    ...report,
    stamp,
    salt: 0,
    targets: { fieldA: report.input },
  });
  assert.ok(view.matches(0, null));
  assert.deepEqual(view.aim("fieldA"), { x: 190, y: 167 });
  assert.throws(() => picture.measureField(image, report), LabError);
});

test("an alternate compact fit cannot excuse a full pixel of clipping", () => {
  const size = {
    compact: true,
    pageWidth: 336,
    pageHeight: 336,
    width: 212,
    height: 212,
    zoom: 212 / 336,
  };
  function view(change) {
    const { image, report } = scene({ ...size, ...change });
    return picture.seriesView(image, { ...report, stamp: rect(56, 64, 200, 18) });
  }
  assert.doesNotThrow(() => view({}));
  for (const change of [{ left: -1 }, { top: -1 }, { width: 211 }, { height: 211 }])
    assert.throws(() => view(change), /clipped/);
});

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

const translated = { left: 14, top: 23, zoom: 1.25, width: 520, height: 370 };

for (const [axes, x, y] of [
  ["both axes", 127.6, 127.6],
  ["X only", 127.6, 128],
  ["Y only", 128, 127.6],
]) {
  test(`a two-pixel field rejects quarter samples that floor together on ${axes}`, () => {
    const { image, report, paint } = scene(translated);
    // 127.6 and a CSS width of 1.6 project to [173.5, 175.5] on X.
    // Both probes floor to 174 despite the two-pixel span. Y differs by 9.
    report.input = rect(x, y, 1.6, 1.6);
    paint(rect(174, 183, x === 128 ? 2 : 1, y === 128 ? 2 : 1), picture.COLORS.input);
    assert.throws(() => picture.measureField(image, report), /distinct/);
    assert.throws(() => picture.aimAt(image, report, "input"), /distinct/);
  });
}

test("an aligned two-pixel field uses four distinct samples", () => {
  const { image, report, paint } = scene(translated);
  report.input = rect(128, 128, 1.6, 1.6);
  paint(rect(174, 183, 2, 2), picture.COLORS.input);
  assert.deepEqual(picture.aimAt(image, report, "input"), { x: 175, y: 184 });
  assert.deepEqual(picture.measureField(image, report).field, {
    left: 174,
    top: 183,
    right: 176,
    bottom: 185,
  });
  for (const x of [174, 175]) {
    for (const y of [183, 184]) {
      const probe = rect(x, y, 1, 1);
      paint(probe, [0, 0, 0]);
      assert.throws(() => picture.measureField(image, report), /Something covers/);
      paint(probe, picture.COLORS.input);
    }
  }
});

test("a 25-pixel stamp cannot reuse a white pixel for adjacent bits", () => {
  const { image, report, paint } = scene(translated);
  // Bits 3 and 4 both floor to x=101, despite the nominal 25-pixel width.
  paint(rect(98, 108, 25, 1), [255, 255, 255]);
  const stamp = rect(66.8, 64, 20, 8);
  assert.throws(
    () => picture.seriesView(image, { ...report, stamp, salt: 0 }).matches(0, null),
    /distinct/,
  );
});

test("an aligned 25-pixel stamp checks every distinct bit", () => {
  const { image, report, paint } = scene(translated);
  const stamp = rect(80, 64, 20, 8);
  paint(rect(114, 108, 25, 1), [255, 255, 255]);
  const view = picture.seriesView(image, { ...report, stamp, salt: 0 });
  assert.ok(view.matches(0, null));
  for (let x = 114; x < 139; x++) {
    const bit = rect(x, 108, 1, 1);
    paint(bit, [0, 0, 0]);
    assert.equal(view.matches(0, null), false);
    paint(bit, [255, 255, 255]);
  }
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
  const { image, report, paint } = scene(translated);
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
