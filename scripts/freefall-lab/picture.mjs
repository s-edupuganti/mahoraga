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
      marks.push({ x: (left + right) / 2, y: (top + bottom) / 2, size: w });
    }
  }
  const byRow = marks.toSorted((one, other) => one.y - other.y);
  const byColumn = (row) => row.toSorted((one, other) => one.x - other.x);
  return [...byColumn(byRow.slice(0, 2)), ...byColumn(byRow.slice(2))];
}

const middleOf = ({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 });

/** Where in the picture a place on the page is. */
function mapPage(picture, report) {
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
  const fits = marks.every((mark, index) => {
    const at = toPicture(mark);
    return (
      Math.abs(at.x - found[index].x) <= MAX_ERROR_PX &&
      Math.abs(at.y - found[index].y) <= MAX_ERROR_PX &&
      Math.abs(found[index].size - report.marks[index].width * scaleX) <= MAX_ERROR_PX
    );
  });
  if (!fits || Math.abs(scaleX / scaleY - 1) > 0.03) {
    throw new LabError("The page in Freefall's picture does not have the shape the page reports.");
  }
  return (at) => {
    const { x, y } = toPicture(at);
    return { x: Math.floor(x), y: Math.floor(y) };
  };
}

function hasColor({ width, data }, { x, y }, color) {
  const from = (y * width + x) * 4;
  return color.every((value, channel) => Math.abs(data[from + channel] - value) <= MAX_COLOR_ERROR);
}

/** The picture's pixel in the middle of the page's `target`, which is "button" or "input". */
export function aimAt(picture, report, target) {
  const at = mapPage(picture, report);
  return targetCenter(picture, at, report[target], COLORS[target], target);
}

function targetCenter(picture, at, box, color, target) {
  const { x, y, width, height } = box;
  // Freefall's picture shows the mouse pointer, which rests in the middle after a click.
  const clear = [0.25, 0.75].every((right) =>
    [0.25, 0.75].every((down) =>
      hasColor(picture, at({ x: x + width * right, y: y + height * down }), color),
    ),
  );
  if (!clear) throw new LabError(`Something covers the page's ${target} in Freefall's picture.`);
  return at(middleOf(box));
}

/** Whether the picture is from after the newest click in `report`, by the page's black or white square. */
export function showsNewestClick(picture, report) {
  const point = mapPage(picture, report)(middleOf(report.parity));
  return hasColor(picture, point, report.clicks % 2 === 1 ? [0, 0, 0] : [255, 255, 255]);
}

/** A 25-cell receipt identifies this tab, action number and actual target, even after
 * two changes that would leave the old fixture's parity square the same colour. */
export function seriesView(picture, report) {
  const at = mapPage(picture, report);
  const { x, y, width, height } = report.stamp;
  return {
    matches(count, hit) {
      const code = (report.salt << 9) | (count << 4) | (SERIES_TARGETS.indexOf(hit) + 1);
      for (let bit = 0; bit < 25; bit += 1) {
        const pixel = at({ x: x + (width * (bit + 0.5)) / 25, y: y + height / 2 });
        if (!hasColor(picture, pixel, code & (1 << bit) ? [0, 0, 0] : [255, 255, 255]))
          return false;
      }
      return true;
    },
    aim(id) {
      const box = report.targets[id];
      const [tl, tr, bl] = report.marks;
      if (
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
      return targetCenter(picture, at, box, color, id);
    },
  };
}
