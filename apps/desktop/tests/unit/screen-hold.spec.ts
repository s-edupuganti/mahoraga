import { expect, test } from "@playwright/test";
import { wasHeldBack } from "../../contracts/held-step";
import { builtIn, oneScreen, screen } from "../helpers/screen-threads";

const HELD = (surface: "screen" | "shell" = "screen") =>
  `This ${surface} step was not run, because another thread is using the screen. Do not stop its work. Go on without the screen, or end your turn and say what is still to do.`;
const LOOK_AGAIN =
  "This screen step was not run, because another thread used the screen since your last look. Take a new look and plan from there.";
const SHELL_CLICK = { command: "cliclick c:10,20" };

/** One Mac: opening brings an app to the front, and what is typed goes to the one in front. */
const DRIVERS = [
  {
    driver: "Freefall",
    offered: [screen("observe"), screen("act")],
    look: [screen("observe"), {}],
    open: (app: string) => [screen("act"), { lines: [`open "${app}"`] }],
    type: (text: string) => [screen("act"), { lines: [`type "${text}"`] }],
    typedRow: 'type "Milk"',
  },
  {
    driver: "the built-in driver",
    offered: [
      builtIn("start_session"),
      ...["get_window_state", "launch_app", "type_text", "click"].map(builtIn),
    ],
    look: [builtIn("get_window_state"), { pid: 1, window_id: 2 }],
    open: (app: string) => [builtIn("launch_app"), { name: app }],
    type: (text: string) => [builtIn("type_text"), { pid: 1, window_id: 2, text }],
    typedRow: "Not done: ",
  },
] as const satisfies readonly {
  driver: string;
  offered: readonly string[];
  look: Step;
  open: (app: string) => Step;
  type: (text: string) => Step;
  typedRow: string;
}[];
type Step = readonly [toolName: string, input: Record<string, unknown>];

function mac() {
  let front = "Finder";
  const typed: string[] = [];
  const did: string[] = [];
  const open = (app: string) => (front = app);
  const type = (text: string) => typed.push(`${front}: ${text}`);
  return {
    typed,
    did,
    tools: (tool: string, { lines, name, text }: Record<string, unknown>) => {
      did.push(tool);
      if (tool === "observe") return JSON.stringify({ mode: "drive", front });
      if (tool === "launch_app") open(String(name));
      if (tool === "type_text") type(String(text));
      if (!Array.isArray(lines)) return `✅ ${tool} in ${front}`;
      return lines.map((line: string) => {
        const [, verb, words = ""] = /^(\w+) "(.+)"$/.exec(line) ?? [];
        if (verb === "open") open(words);
        if (verb === "type") type(words);
        return `${line} (ok)`;
      });
    },
  };
}

for (const { driver, offered, look, open, type, typedRow } of DRIVERS) {
  const start = (options: Parameters<typeof oneScreen>[1] = {}) => {
    const { tools, ...seen } = mac();
    return { openThread: oneScreen(tools, { offered, ...options }), ...seen };
  };

  test(`${driver}: while one thread writes in Notes, another cannot open Messages, and both are told so`, async () => {
    const { openThread, typed } = start();
    const [notes, messages] = [await openThread("notes"), await openThread("messages")];
    await notes.run(...look);
    await notes.run(...open("Notes"));
    await messages.run(...look);
    expect(await messages.run(...open("Messages"))).toBe(HELD());
    await notes.run(...type("Milk"));
    expect(typed).toEqual(["Notes: Milk"]);
    await notes.ends();

    expect(await messages.run(...open("Messages"))).toBe(LOOK_AGAIN);
    expect(await messages.run(...look)).toContain("Notes");
    await messages.run(...open("Messages"));
    await notes.says();
    expect(await notes.run(...type("Milk"))).toBe(HELD());
    expect(notes.rows.at(-1)).toContain(typedRow);
    await messages.ends();
    expect(await notes.run(...type("Milk"))).toBe(LOOK_AGAIN);
    expect(typed).toEqual(["Notes: Milk"]);
    expect([...notes.asked, ...messages.asked]).toEqual([]);
  });

  test(`${driver}: a look by another thread stays allowed and takes nothing away`, async () => {
    const { openThread, typed } = start();
    const [notes, other] = [await openThread("notes"), await openThread("other")];
    await notes.run(...open("Notes"));
    expect(await other.run(...look)).toContain("Notes");
    await notes.run(...type("Milk"));
    expect(typed).toEqual(["Notes: Milk"]);
  });

  test(`${driver}: a look taken before another thread's step was done does not count`, async () => {
    let done: () => void = () => undefined;
    const opening = new Promise<void>((resolve) => (done = resolve));
    const openThread = oneScreen(
      async (tool) => {
        if (tool === "act" || tool === "launch_app") await opening;
        return "ok";
      },
      { offered },
    );
    const [messages, notes] = [await openThread("messages"), await openThread("notes")];
    const slow = messages.run(...open("Messages"));
    await notes.run(...look);
    done();
    await slow;
    await messages.ends();
    expect(await notes.run(...type("Milk"))).toBe(LOOK_AGAIN);
  });

  test(`${driver}: Stop gives the screen free only once the run has settled`, async () => {
    const { openThread } = start();
    const [first, second] = [await openThread("first"), await openThread("second")];
    await first.run(...open("Notes"));
    first.stops();
    await second.run(...look);
    expect(await second.run(...open("Messages"))).toBe(HELD());
    await first.ends();
    expect(await second.run(...open("Messages"))).not.toContain("was not run");
  });

  test(`${driver}: an open question holds the screen, a thread that closes does not`, async () => {
    const { openThread, did } = start({ level: "look" });
    const [first, second] = [await openThread("first"), await openThread("second")];
    const waits = first.run(...open("Notes"));
    await expect.poll(() => first.asked).toHaveLength(1);
    expect(await second.run(...open("Messages"))).toBe(HELD());
    expect(second.asked).toEqual([]);
    first.answer(true);
    expect(await waits).not.toContain("was not run");
    expect(did).toHaveLength(1);

    await first.closes();
    await second.run(...look);
    const next = second.run(...open("Messages"));
    await expect.poll(() => second.asked).toHaveLength(1);
    second.answer(true);
    expect(await next).not.toContain("was not run");
  });

  test(`${driver}: a child thread is a thread of its own`, async () => {
    const { openThread } = start();
    const parent = await openThread("parent");
    await parent.run(...open("Notes"));
    const child = await openThread("child");
    await child.run(...look);
    expect(await child.run(...open("Messages"))).toBe(HELD());
    await parent.ends();
    expect(await child.run(...open("Messages"))).not.toContain("was not run");
  });

  test(`${driver}: work handed to another model holds the screen for its thread`, async () => {
    const told: string[] = [];
    const [openStep, typeStep] = [open("Notes"), type("Milk")].map(([tool, input]): Step =>
      tool === screen("act") ? ["screen_do", input] : [tool, input],
    ) as [Step, Step];
    let meanwhile = async () => {};
    const { openThread, typed } = start({
      worker: async (run) => {
        told.push(await run(...openStep));
        await meanwhile();
        told.push(await run(...typeStep));
      },
    });
    const [notes, other] = [await openThread("notes"), await openThread("other")];
    meanwhile = async () => {
      expect(await other.run("bash", SHELL_CLICK)).toBe(HELD("shell"));
    };
    await notes.run("screen_work", { task: "Write Milk in Notes" });
    expect(typed).toEqual(["Notes: Milk"]);

    // The same for the model that is handed the screen while another thread has it.
    meanwhile = async () => {};
    told.length = 0;
    expect(await other.run("screen_work", { task: "Write" })).toContain("not done");
    expect(told.every((words) => words.startsWith(HELD()))).toBe(true);
    expect(typed).toHaveLength(1);
  });

  test(`${driver}: a command that clicks uses the screen like any other step`, async () => {
    const { openThread } = start();
    const [clicking, other] = [await openThread("clicking"), await openThread("other")];
    await other.run(...look);
    await clicking.run("bash", SHELL_CLICK);
    expect(await other.run(...open("Notes"))).toBe(HELD());
    expect(await other.run("bash", { command: "npm test" })).not.toContain("was not run");
    await clicking.ends();
    expect(await other.run(...open("Notes"))).toBe(LOOK_AGAIN);
  });
}

test("only a mode that really changed cancels a yes, not one that was first learned", async () => {
  for (const [mode, counts] of [
    ["drive", true],
    ["background", false],
  ] as const) {
    let now = "drive";
    const openThread = oneScreen((tool, { lines }) =>
      tool === "observe"
        ? JSON.stringify({ mode: now })
        : (lines as string[]).map((line) => `${line} (ok)`),
    );
    const [clicking, looking] = [await openThread("clicking"), await openThread("looking")];
    const clicks = { lines: ["click 1 2", "click 3 4", "click 5 6"] };
    // No look before the first batch, so the mode is not known yet.
    await clicking.run(screen("act"), clicks);
    const again = clicking.run(screen("act"), clicks);
    await expect.poll(() => clicking.asked).toHaveLength(1);
    await looking.run(screen("observe"));
    now = mode;
    await looking.run(screen("observe"));
    clicking.answer(true);
    const told = expect(await again);
    if (counts) told.toContain("(ok)");
    else told.toContain("changed while waiting");
  }
});

test("starting the built-in driver is not a look", async () => {
  const openThread = oneScreen(() => "ok", { offered: [builtIn("start_session")] });
  const [first, second] = [await openThread("first"), await openThread("second")];
  await first.run(builtIn("click"), { pid: 1 });
  await first.ends();
  await second.run(builtIn("start_session"));
  expect(await second.run(builtIn("click"), { pid: 1 })).toBe(LOOK_AGAIN);
});

test("what held a step back counts as held back, not as failed", async () => {
  const openThread = oneScreen(() => "ok");
  const [first, second] = [await openThread("first"), await openThread("second")];
  await first.run(builtIn("click"), { pid: 1 });
  const text = await second.run(builtIn("click"), { pid: 1 });
  expect(wasHeldBack({ content: [{ type: "text", text }] })).toBe(true);
  expect(second.rows).toEqual([expect.stringMatching(/^Not done: /)]);
});

test("the first step of a chat that is opened after another one used the screen", async () => {
  const ran: string[] = [];
  const openThread = oneScreen((tool: string, { lines }: Record<string, unknown>) => {
    if (tool === "observe") return JSON.stringify({ mode: "drive", front: "Finder" });
    ran.push(...(lines as string[]));
    return (lines as string[]).map((line) => `${line} (ok)`);
  });
  const first = await openThread("first");
  await first.run("screen_do", { lines: ['open "Notes"'] });
  await first.ends();
  const second = await openThread("second");
  await second.run("screen_do", { lines: ['open "Calendar"'] });
  expect(ran).toContain('open "Calendar"');
});
