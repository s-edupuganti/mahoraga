import { expect, test } from "@playwright/test";
import {
  forgetForm,
  isKeptOnlyHere,
  isStillKept,
  keepForm,
  readKeptForm,
} from "../../src/features/scheduled-tasks/kept-task-forms";
import { newTaskForm } from "../../src/features/scheduled-tasks/scheduled-task-form";

const start = newTaskForm("folder", new Date(2027, 0, 1, 10, 30).getTime());
const written = (title: string) => ({ start, form: { ...start, title } });
const title = () => readKeptForm(undefined)?.form.title;

/** A storage that refuses what `refuses` names. Another window of the app writes into `items`. */
function makeStorage() {
  const items = new Map<string, string>();
  const refuses = new Set<"getItem" | "setItem" | "removeItem">();
  const unless = <T>(name: "getItem" | "setItem" | "removeItem", work: () => T) => {
    if (refuses.has(name)) throw new Error(`no ${name}`);
    return work();
  };
  const storage = {
    getItem: (key: string) => unless("getItem", () => items.get(key) ?? null),
    setItem: (key: string, value: string) => unless("setItem", () => void items.set(key, value)),
    removeItem: (key: string) => unless("removeItem", () => void items.delete(key)),
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  return { items, refuses };
}

const own = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const logError = console.error;
test.beforeEach(() => {
  console.error = () => {};
});
test.afterEach(() => {
  // Nothing of one test is left for the next one in the same process.
  makeStorage();
  forgetForm(undefined);
  if (own) Object.defineProperty(globalThis, "localStorage", own);
  else Reflect.deleteProperty(globalThis, "localStorage");
  console.error = logError;
});

test("what the storage refuses is kept in the window, which knows it", () => {
  const { refuses } = makeStorage();
  keepForm(undefined, written("Old"));
  expect(isKeptOnlyHere(undefined)).toBe(false);
  refuses.add("setItem");
  keepForm(undefined, written("New"));
  expect(title()).toBe("New");
  expect(isKeptOnlyHere(undefined)).toBe(true);
  expect(isKeptOnlyHere("task")).toBe(false);
  refuses.clear();
  keepForm(undefined, written("Newer"));
  expect(title()).toBe("Newer");
  expect(isKeptOnlyHere(undefined)).toBe(false);
});

test("without any storage a form is still there again, and can be dropped", () => {
  const { refuses } = makeStorage();
  for (const name of ["getItem", "setItem", "removeItem"] as const) refuses.add(name);
  keepForm(undefined, written("New"));
  expect(title()).toBe("New");
  forgetForm(undefined);
  expect(title()).toBeUndefined();
});

test("what cannot be removed is gone all the same, and is not called unstored", () => {
  const { refuses } = makeStorage();
  keepForm(undefined, written("Saved"));
  refuses.add("removeItem");
  forgetForm(undefined);
  expect(title()).toBeUndefined();
  expect(isKeptOnlyHere(undefined)).toBe(false);
});

test("what another window wrote since counts, and is not taken for its own", () => {
  const { items, refuses } = makeStorage();
  keepForm(undefined, written("Old"));
  const [key] = items.keys();
  refuses.add("setItem");
  keepForm(undefined, written("Mine"));
  items.set(key!, JSON.stringify(written("Theirs")));
  expect(title()).toBe("Theirs");
  expect(isStillKept(undefined, written("Mine").form)).toBe(false);
  expect(isStillKept(undefined, written("Theirs").form)).toBe(true);
  expect(isKeptOnlyHere(undefined)).toBe(false);
});
