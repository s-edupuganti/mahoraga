/**
 * Finds the lab's page in Freefall's picture. A click is aimed in the picture's own pixels, so where
 * the window is, how high the browser's bars are, the zoom, Retina and which display Freefall sees
 * all come out in one measurement, and a page that is covered or elsewhere is not found at all.
 */
import { createRequire } from "node:module";
import { LabError } from "./control.mjs";
import { SERIES_TARGETS } from "./page.mjs";

// Playwright brings the only JPEG reader in this repository; protocol.test.mjs notices if it goes.
const { jpegjs } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");

const MIN_MARK_PX = 8;
const MAX_ERROR_PX = 2;
// A fractional browser zoom can shift reported CSS edges slightly. Compare
// the fixture layout with that tolerance, but fit the actual measured boxes.
const nearCSS = (actual, expected) => Math.abs(actual - expected) <= 1 / 32;
/** Pictures are in the display's own colours, which differ from the page's by this much. */
const MAX_COLOR_ERROR = 90;
/** As in fixture.html. */
export const COLORS = { button: [0, 80, 255], input: [255, 230, 0] };

export function readPicture(jpeg) {
  try {
    return jpegjs.decode(Buffer.from(jpeg, "base64"), { useTArray: true, formatAsRGBA: true });
  } catch {
    throw new LabError("Freefall's picture could not be read.");
  }
}

/** The filled magenta squares, from the top left to the bottom right. */
function findMarks({ width, height, data }) {
  const todo = new Uint8Array(width * height);
  for (let index = 0; index < todo.length; index += 1) {
    const at = index * 4;
    todo[index] = data[at] > 180 && data[at + 1] < 110 && data[at + 2] > 180 ? 1 : 0;
  }
  const marks = [];
  for (let start = 0; start < todo.length; start += 1) {
    if (!todo[start]) continue;
    const stack = [start];
    todo[start] = 0;
    let [area, left, right, top, bottom] = [0, width, 0, height, 0];
    while (stack.length > 0) {
      const index = stack.pop();
      const x = index % width;
      const y = (index - x) / width;
      area += 1;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
      for (const next of [
        x > 0 ? index - 1 : start,
        x < width - 1 ? index + 1 : start,
        index - width,
        index + width,
      ]) {
        if (todo[next]) {
          todo[next] = 0;
          stack.push(next);
        }
      }
    }
    const [w, h] = [right - left, bottom - top];
    if (Math.min(w, h) >= MIN_MARK_PX && Math.abs(w - h) <= 3 && area > 0.8 * w * h) {
      marks.push({ x: (left + right) / 2, y: (top + bottom) / 2, width: w, height: h });
    }
  }
  const byRow = marks.toSorted((one, other) => one.y - other.y);
  const byColumn = (row) => row.toSorted((one, other) => one.x - other.x);
  return [...byColumn(byRow.slice(0, 2)), ...byColumn(byRow.slice(2))];
}

const middleOf = ({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 });

function validRect(box) {
  return (
    box &&
    [box.x, box.y, box.width, box.height].every(Number.isFinite) &&
    box.x >= 0 &&
    box.y >= 0 &&
    box.width > 0 &&
    box.height > 0
  );
}

// Both pages pin the same four squares to the viewport. The compact series
// fixture in the protocol tests has smaller squares and a smaller inset.
function viewportOf(marks, series) {
  if (!Array.isArray(marks) || marks.length !== 4 || !Array.from(marks).every(validRect))
    throw new LabError("The page did not report four valid corners.");
  const [tl, tr, bl, br] = marks;
  const compact = series && nearCSS(tl.width, 24);
  const size = compact ? 24 : 40;
  const inset = compact ? 4 : 8;
  if (
    !marks.every((mark) => nearCSS(mark.width, size) && nearCSS(mark.height, size)) ||
    !nearCSS(tl.x, inset) ||
    !nearCSS(tl.y, inset) ||
    !nearCSS(tr.y, inset) ||
    !nearCSS(bl.x, inset) ||
    !nearCSS(br.x, tr.x) ||
    !nearCSS(br.y, bl.y) ||
    tr.x <= tl.x + tl.width ||
    bl.y <= tl.y + tl.height ||
    br.x <= bl.x + bl.width ||
    br.y <= tr.y + tr.height
  )
    throw new LabError("The corner marks do not describe the fixture's viewport.");
  return { x: 0, y: 0, width: tr.x + tr.width + inset, height: bl.y + bl.height + inset };
}

// A scaled JPEG can mix a magenta edge with the neutral background. Across
// the middle of the edge, one full pixel of magenta is expected in a pair
// straddling a sharp edge. Estimate the fractional shift from that coverage.
// This only checks the inferred margin. It never moves a target or sample.
function blendedEdge({ width, height, data }, mark, axis, pixel, edge) {
  const horizontal = axis === "x";
  if (pixel < 2 || pixel + 2 > (horizontal ? width : height)) return;
  const middle = Math.floor(horizontal ? mark.y : mark.x);
  // MIN_MARK_PX keeps these five samples inside the perpendicular span.
  function magenta(along) {
    let total = 0;
    for (let across = middle - 2; across <= middle + 2; across++) {
      const x = horizontal ? along : across;
      const y = horizontal ? across : along;
      const i = 4 * (y * width + x);
      total += Math.min(data[i], data[i + 2]) - data[i + 1];
    }
    return total / 5;
  }
  // Use the adjacent strips for local contrast. The minimum comes from
  // the same red/blue and green thresholds as findMarks.
  const before = magenta(pixel - 2);
  const after = magenta(pixel + 1);
  if ((edge ? before - after : after - before) <= 180 - 110) return;
  const shift = (magenta(pixel - 1) + magenta(pixel) - before - after) / (before - after);
  if (Math.abs(shift) < 1) return pixel + shift;
}

// A margin is plausible only if one scale and offset can put the entire
// page inside the picture and every mark edge within half a pixel of its
// observed position. This checks consistency, not actual native visibility.
function canSnapInside(marks, found, axis, size, pageSize, pixels, image) {
  // Match the same side of the fixture by position. Fractional CSS coordinates
  // can differ even for corresponding corners. Disagreeing snapped edges
  // could hide a crop, so don't resolve that conflict from colour alone.
  if (!image) {
    const [tl, tr, bl, br] = found;
    const same = (a, b) => a[axis] === b[axis] && a[size] === b[size];
    const aligned = axis === "x" ? same(tl, bl) && same(tr, br) : same(tl, tr) && same(bl, br);
    if (!aligned) return false;
  }
  const edges = [];
  for (const [index, mark] of marks.entries()) {
    const seen = found[index];
    for (const edge of [0, 1]) {
      const at = mark[axis] + edge * mark[size];
      const boundary = seen[axis] + (edge - 0.5) * seen[size];
      const pixel = image ? blendedEdge(image, seen, axis, boundary, edge) : boundary;
      if (pixel === undefined) return false;
      edges.push({ at, min: pixel - 0.5, max: pixel + 0.5 });
    }
  }
  // For a common offset every lower bound minus scale * at must fit
  // below every upper bound minus scale * at. Intersect those scale ranges.
  function possible(...limits) {
    const bounds = [...edges, ...limits];
    let low = 0;
    let high = Infinity;
    for (const a of bounds) {
      for (const b of bounds) {
        const distance = b.at - a.at;
        if (distance > 0) {
          low = Math.max(low, (b.min - a.max) / distance);
          high = Math.min(high, (b.max - a.min) / distance);
        } else if (distance === 0 && a.min >= b.max) return false;
      }
    }
    return high > 0 && low <= high;
  }
  // A possible full-pixel crop always vetoes the fit, even before checking
  // colour. Only an inconclusive first pass permits a blended measurement.
  if (
    possible({ at: 0, min: -Infinity, max: -1 }) ||
    possible({ at: pageSize, min: pixels + 1, max: Infinity })
  )
    return false;
  if (possible({ at: 0, min: 0, max: pixels }, { at: pageSize, min: 0, max: pixels })) return true;
  return image ? false : undefined;
}

/** Fit in continuous picture coordinates. Round only when sampling or aiming. */
function mapPage(picture, report, series = false) {
  const { width, height, data } = picture ?? {};
  if (
    !Number.isSafeInteger(width) ||
    width <= 0 ||
    !Number.isSafeInteger(height) ||
    height <= 0 ||
    !(data instanceof Uint8Array || data instanceof Uint8ClampedArray) ||
    data.length !== width * height * 4
  )
    throw new LabError("The lab needs a complete RGBA picture.");
  const page = viewportOf(report?.marks, series);
  const found = findMarks(picture);
  if (found.length !== 4) {
    throw new LabError(
      `The page is not all in Freefall's picture (${found.length} of its 4 corner marks). Put the browser window on the display Freefall sees, with nothing over it.`,
    );
  }
  const marks = report.marks.map(middleOf);
  const scaleX = (found[1].x - found[0].x) / (marks[1].x - marks[0].x);
  const scaleY = (found[2].y - found[0].y) / (marks[2].y - marks[0].y);
  const toPicture = ({ x, y }) => ({
    x: found[0].x + (x - marks[0].x) * scaleX,
    y: found[0].y + (y - marks[0].y) * scaleY,
  });
  const residuals = marks.map((mark, index) => {
    const at = toPicture(mark);
    return {
      x: found[index].x - at.x,
      y: found[index].y - at.y,
      width: found[index].width - report.marks[index].width * scaleX,
      height: found[index].height - report.marks[index].height * scaleY,
    };
  });
  const fits = residuals.every((errors) =>
    Object.values(errors).every((error) => Math.abs(error) <= MAX_ERROR_PX),
  );
  if (!fits || !(scaleX > 0 && scaleY > 0) || Math.abs(scaleX / scaleY - 1) > 0.03) {
    throw new LabError("The page in Freefall's picture does not have the shape the page reports.");
  }
  // Noise can hide clipping even when the fitted viewport is wholly inside.
  // Check each axis separately. If both margins absorb the maximum marker
  // error and rounding extrapolated from the fitted centres, no snap is needed.
  const pageAxisFits = (axis, size, pixels, start, end) => {
    const first = marks[0][axis];
    const last = marks[axis === "x" ? 1 : 2][axis];
    const margin = (distance) => (MAX_ERROR_PX + 0.5) * (1 + (2 * distance) / (last - first));
    return (
      (start >= margin(first) && pixels - end >= margin(page[size] - last)) ||
      (canSnapInside(report.marks, found, axis, size, page[size], pixels) ??
        canSnapInside(report.marks, found, axis, size, page[size], pixels, picture))
    );
  };
  const project = (box, columns = 1, rows = 1) => {
    if (!validRect(box) || box.x + box.width > page.width || box.y + box.height > page.height)
      throw new LabError("The rectangle is invalid or outside the page.");
    const { x: left, y: top } = toPicture(box);
    const { x: right, y: bottom } = toPicture({ x: box.x + box.width, y: box.y + box.height });
    // The half-pixel rounding bound applies at the observed marks. Extrapolation
    // can magnify it at the viewport edges. Never relax a target or probe.
    const inside =
      box === page
        ? pageAxisFits("x", "width", width, left, right) &&
          pageAxisFits("y", "height", height, top, bottom)
        : left >= 0 && right <= width && top >= 0 && bottom <= height;
    // Each row and column of probes needs at least one picture pixel.
    if (!inside || !(right - left >= columns && bottom - top >= rows))
      throw new LabError("The rectangle is clipped or missing from Freefall's picture.");
    return { left, top, right, bottom };
  };
  const at = (point) => {
    const { x, y } = toPicture(point);
    return { x: Math.floor(x), y: Math.floor(y) };
  };
  const probes = (box, columns, rows) => {
    const edges = project(box, columns, rows);
    const pixels = [];
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const pixel = at({
          x: box.x + (box.width * (column + 0.5)) / columns,
          y: box.y + (box.height * (row + 0.5)) / rows,
        });
        // At a pixel seam, floating-point error can floor consecutive
        // centres together even when the continuous span is sufficient.
        if (
          (column > 0 && pixel.x <= pixels.at(-1).x) ||
          (row > 0 && pixel.y <= pixels.at(-columns).y)
        )
          throw new LabError("The samples need distinct pixels in Freefall's picture.");
        pixels.push(pixel);
      }
    }
    return { edges, pixels };
  };
  return {
    origin: toPicture(page),
    scaleX,
    scaleY,
    residuals,
    viewport: project(page),
    at,
    project,
    probes,
  };
}

function hasColor({ width, height, data }, { x, y }, color) {
  // Flattening first would let a horizontal overrun read an adjacent row.
  if (
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    x < 0 ||
    x >= width ||
    y < 0 ||
    y >= height
  )
    throw new LabError("The sample is outside Freefall's picture.");
  const from = (y * width + x) * 4;
  return color.every((value, channel) => Math.abs(data[from + channel] - value) <= MAX_COLOR_ERROR);
}

/** The picture's pixel in the middle of the page's `target`, which is "button" or "input". */
export function aimAt(picture, report, target) {
  if (target !== "button" && target !== "input") throw new LabError("Unknown lab target.");
  const fit = mapPage(picture, report);
  return targetInPicture(picture, fit, report[target], COLORS[target], target).center;
}

/** Offline geometry only. Residuals are observed minus predicted in picture
 * pixels, in page corner order. No proof of native identity or permission. */
export function measureField(picture, report) {
  const fit = mapPage(picture, report);
  const { origin, scaleX, scaleY, residuals, viewport } = fit;
  const { edges: field } = targetInPicture(picture, fit, report.input, COLORS.input, "input");
  return { origin, scaleX, scaleY, residuals, viewport, field };
}

function targetInPicture(picture, { at, probes }, box, color, target) {
  const { edges, pixels } = probes(box, 2, 2);
  // Freefall's picture shows the mouse pointer, which rests in the middle after a click.
  const clear = pixels.every((pixel) => hasColor(picture, pixel, color));
  if (!clear) throw new LabError(`Something covers the page's ${target} in Freefall's picture.`);
  return { center: at(middleOf(box)), edges };
}

/** Whether the picture is from after the newest click in `report`, by the page's black or white square. */
export function showsNewestClick(picture, report) {
  const { at, project } = mapPage(picture, report);
  project(report.parity);
  const point = at(middleOf(report.parity));
  return hasColor(picture, point, report.clicks % 2 === 1 ? [0, 0, 0] : [255, 255, 255]);
}

/** A 25-cell receipt identifies this tab, action number and actual target, even after
 * two changes that would leave the old fixture's parity square the same colour. */
export function seriesView(picture, report) {
  const fit = mapPage(picture, report, true);
  const { pixels } = fit.probes(report.stamp, 25, 1);
  return {
    matches(count, hit) {
      const code = (report.salt << 9) | (count << 4) | (SERIES_TARGETS.indexOf(hit) + 1);
      for (const [bit, pixel] of pixels.entries()) {
        if (!hasColor(picture, pixel, code & (1 << bit) ? [0, 0, 0] : [255, 255, 255]))
          return false;
      }
      return true;
    },
    aim(id) {
      if (!SERIES_TARGETS.includes(id)) throw new LabError("Unknown series target.");
      const box = report.targets?.[id];
      const [tl, tr, bl] = report.marks;
      if (
        !validRect(box) ||
        box.width < 32 ||
        box.height < 32 ||
        box.x < tl.x + tl.width ||
        box.y < tl.y + tl.height ||
        box.x + box.width > tr.x ||
        box.y + box.height > bl.y
      ) {
        throw new LabError("The target is outside the usable area. Enlarge the browser.");
      }
      const color = id.startsWith("field") ? COLORS.input : COLORS.button;
      return targetInPicture(picture, fit, box, color, id).center;
    },
  };
}
