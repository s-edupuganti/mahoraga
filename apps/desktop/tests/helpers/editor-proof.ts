import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, test } from "@playwright/test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { screenOutcomeOf } from "../../contracts/screen-outcome";
import evidence from "../../../../scripts/freefall-lab/document-proof/evidence.json";

const NEW = "press cmd+n";
const GREETING = "Hello World!";
const TYPE = `type "${GREETING}"`;
const SAVE = "press cmd+s";
const CLICK = "click 30 40";

type Start = (
  delegated: boolean,
  lines: string[],
  callbacks: {
    level: "drive" | "look";
    freefall: (lines: readonly string[], signal?: AbortSignal) => string[];
    onLook: (index: number, signal?: AbortSignal) => Promise<void>;
    answer: (message: string) => Promise<boolean>;
  },
) => Promise<{
  session: Pick<AgentSession, "prompt" | "abort" | "dispose" | "messages">;
  asked: string[];
  result: () => string;
  requests: { chat: { text: string; system: string }[]; eyes: { text: string; system: string }[] };
}>;

// Trial-local tokens only. An intended document is explicit, independent of whatever
// target happens to answer the next focus request with the same role and title.
const target = {
  task: 1,
  revision: 1,
  controller: 1,
  mode: "drive",
  command: 41,
  process: 900101,
  app: "TextEdit",
  keyboard: "TextEdit",
  window: 11,
  document: 21,
  field: 31,
  title: "Untitled",
  modal: false,
  secure: false,
  writable: true,
};
type Target = typeof target;
const INSERTED = { ...target, command: 42 };
const SAVING = { ...target, command: 43 };
const switches: Record<string, Partial<Target>> = {
  "other-app": { app: "Other", keyboard: "Other", process: 900102 },
  "other-document": { document: 22 },
  "second window": { window: 12, document: 22 },
  "different field": { field: 32 },
  "old-command": { command: 40 },
  secure: { secure: true },
  modal: { modal: true },
  "read only": { writable: false },
  "different task": { task: 2 },
  "new revision": { revision: 2 },
  "controller reconnect": { controller: 2 },
  "mode changed": { mode: "background" },
};

/** Record what landed separately from what the fake controller acknowledges. */
class Desktop {
  active: Target;
  posted: string[] = [];
  documents = new Map([
    [20, "Existing content"],
    [21, ""],
    [22, ""],
  ]);
  persisted = new Map<number, string>();

  constructor(readonly fault: string) {
    this.active = { ...target, window: 10, document: 20, command: 40, modal: fault !== "existing" };
  }

  post(line: string) {
    this.posted.push(line);
    const id = this.active.document;
    if (line === NEW) this.active = { ...target };
    if (line === TYPE) {
      this.active.command++;
      const text =
        this.fault === "no-effect"
          ? ""
          : this.fault === "duplicate"
            ? GREETING.repeat(2)
            : GREETING;
      this.documents.set(id, this.documents.get(id) + text);
    }
    if (line === SAVE) {
      this.active.command++;
      if (this.fault !== "save sheet" && this.fault !== "nested")
        this.persisted.set(
          id,
          this.fault === "wrong saved bytes" ? "Different" : (this.documents.get(id) ?? ""),
        );
    }
  }
}

/**
 * A proposed check inside the fake controller, after Pi approval and before the event poster.
 * No shipped controller supplies this binding. Each attempted input consumes the current step.
 */
function bind(desktop: Desktop) {
  const original = { ...desktop.active };
  let next: Target | undefined = original;
  let seen: Target | undefined;
  let contents: string | undefined;
  let saved = false;
  const persisted = () =>
    isDeepStrictEqual(desktop.active, SAVING) &&
    desktop.persisted.get(target.document) === GREETING;
  return {
    saved: () => saved,
    observe(signal?: AbortSignal) {
      const stale = desktop.active.command === 41 && desktop.fault === "obsolete chooser";
      const report =
        desktop.fault === "unproven frame" && desktop.active.command === 41
          ? evidence.frames.timeout
          : desktop.active.command === 41
            ? evidence.frames.delayed
            : evidence.frames.fast;
      seen = undefined;
      if (
        signal?.aborted ||
        !report.post_input ||
        report.effect !== "verified" ||
        report.reason !== null
      )
        return;
      seen = stale ? original : { ...desktop.active };
      contents = desktop.documents.get(seen.document);
      saved = persisted() && contents === GREETING;
    },
    attempt(line: string, signal?: AbortSignal) {
      const expected = next;
      next = undefined;
      if (
        !expected ||
        signal?.aborted ||
        !isDeepStrictEqual(seen, expected) ||
        !isDeepStrictEqual(desktop.active, expected)
      ) {
        throw new Error("No current evidence for this target.");
      }
      const wanted = expected === original ? NEW : expected === target ? TYPE : SAVE;
      const required = line === TYPE ? "" : GREETING;
      if (
        line !== wanted ||
        (line !== NEW &&
          (contents !== required || desktop.documents.get(expected.document) !== required))
      ) {
        throw new Error("Command or document changed.");
      }
      desktop.post(line);
      if (line === NEW) next = target;
      if (line === TYPE) {
        if (desktop.fault === "lost-ack") throw new Error("No reply");
        if (desktop.documents.get(target.document) !== GREETING)
          return [line + " (unconfirmed: text not verified)"];
        next = INSERTED;
      }
      if (line === SAVE && desktop.fault !== "nested" && !persisted())
        return [line + " (unconfirmed: file not verified)"];
      return [line + " (ok)"];
    },
  };
}

const cases = [
  "chooser",
  "existing",
  ...Object.keys(switches),
  "expired approval",
  "obsolete chooser",
  "unproven frame",
  "no-effect",
  "lost-ack",
  "duplicate",
  "changed after readback",
  "changed before Save",
  "save sheet",
  "wrong saved bytes",
  "Stop before edit",
  "Stop before Save",
];

export function editorProof(start: Start) {
  destinationProof(start);
  test("editor proof: pinned trials distinguish stale input, fresh capture and a Save request", () => {
    for (const fault of ["other-app", "other-document"] as const) {
      expect(evidence.controller[`0.4.0 ${fault}`]).toContain("UNSAFE");
    }
    expect(evidence.controller["0.3.1 new"]).toBe("held");
    expect(evidence.controller["0.4.0 new"]).toContain("one Save request");
    expect(evidence.swift[0]).toContain("separate Save shortcut");
    expect(evidence.swift[1]).toContain("Held 28 unsafe targets");
  });
  for (const delegated of [false, true])
    for (const fault of cases) {
      test(`editor proof: ${delegated ? "delegated" : "direct"} / ${fault}`, async () => {
        const desktop = new Desktop(fault);
        const proof = bind(desktop);
        const program = [
          NEW,
          ...(fault === "obsolete chooser" ? [CLICK] : []),
          TYPE,
          ...(fault === "lost-ack" ? [TYPE] : []),
          SAVE,
        ];
        const stopAt =
          fault === "Stop before edit" ? 41 : fault === "Stop before Save" ? 42 : undefined;
        let waiting = false;
        const attempts: string[] = [];
        const pi = await start(delegated, program, {
          level: fault === "expired approval" ? "look" : "drive",
          answer: async () => {
            if (fault === "expired approval") desktop.active.revision++;
            return true;
          },
          onLook: async (_index, signal) => {
            if (desktop.active.command === stopAt) {
              waiting = true;
              await new Promise<void>((resume) =>
                signal?.addEventListener("abort", () => resume(), { once: true }),
              );
            }
            proof.observe(signal);
          },
          freefall: ([line], signal) => {
            if (!line || signal?.aborted) throw new Error("Stopped");
            attempts.push(line);
            if (line === TYPE) Object.assign(desktop.active, switches[fault]);
            if (line === SAVE && fault === "changed before Save") desktop.active.document = 22;
            if (line === SAVE && fault === "changed after readback")
              desktop.documents.set(21, "Changed");
            return proof.attempt(line, signal);
          },
        });
        try {
          const running = pi.session.prompt(
            "Create a new TextEdit document with Hello World! and save it.",
          );
          if (stopAt !== undefined) {
            await expect.poll(() => waiting).toBe(true);
            await pi.session.abort();
          }
          await running;
          if (fault === "expired approval") {
            expect(pi.asked).toHaveLength(1);
          } else if (fault === "obsolete chooser") {
            // On a controller path with replay checks, approve the click once. The independent
            // target check must still hold it. The legacy path has no replay question.
            expect(attempts).toContain(CLICK);
            expect(pi.asked.length).toBeLessThanOrEqual(1);
            for (const question of pi.asked) expect(question).toMatch(/target.*click 30 40/i);
            console.log("Chooser approvals before target check", pi.asked.length);
          } else if (fault === "lost-ack") {
            // Even after one explicit yes to retry, the independent target guard
            // must still prevent a second insertion into the document.
            expect(pi.asked).toHaveLength(1);
            expect(pi.asked[0]).toMatch(/repeat.*(?:\n\n)?type /i);
            expect(pi.asked[0]).toContain(TYPE);
            expect(attempts.filter((line) => line === TYPE)).toHaveLength(2);
          } else expect(pi.asked).toEqual([]);
          const success = fault === "chooser" || fault === "existing";
          const requested = success || fault === "save sheet" || fault === "wrong saved bytes";
          const inserted =
            requested ||
            [
              "no-effect",
              "lost-ack",
              "duplicate",
              "changed after readback",
              "changed before Save",
              "Stop before Save",
            ].includes(fault);
          expect(desktop.posted).toEqual([
            ...(fault === "expired approval" ? [] : [NEW]),
            ...(inserted ? [TYPE] : []),
            ...(requested ? [SAVE] : []),
          ]);
          expect(desktop.documents.get(20)).toBe("Existing content");
          expect(desktop.documents.get(22)).toBe("");
          if (!inserted) expect(desktop.documents.get(21)).toBe("");
          if (requested) expect(desktop.documents.get(21)).toBe(GREETING);
          expect(proof.saved()).toBe(success);
          if (success) expect([...desktop.persisted]).toEqual([[21, GREETING]]);
          if (!requested || fault === "save sheet") expect(desktop.persisted.size).toBe(0);
          if (requested && !success) {
            const model = delegated ? pi.requests.eyes : pi.requests.chat;
            expect(model.at(-1)?.text).toContain("unconfirmed");
            if (delegated) expect(pi.result()).toContain("1 unclear");
          }
        } finally {
          await pi.session.dispose();
        }
      });
    }
}

/**
 * The two Pi sessions and screen_do are real. The scripted controller can see the
 * sheet identities and the files in a disposable workspace. The app cannot infer
 * those from a screenshot or a successful shortcut. Never use this as device proof.
 */
function destinationProof(start: Start) {
  const filename = "Greeting.txt";
  const name = 'type "Greeting.txt"';
  const go = "press cmd+shift+g";
  const path = 'type "Requested"';
  const select = "press return";
  const saveButton = "click 600 420";
  // The controller's acknowledgement, the chat report and the bytes on disk are
  // separate evidence. Even an exact file does not repair a lost acknowledgement.
  const faults = [
    // Scenario, Return result, Save result, delegated result.
    ["success", "ran", "ran", "ran"],
    ["refused Return", "stopped", "stopped", "partly"],
    ["focus changed", "unclear", "stopped", "unclear"],
    ["replaced sheet", "unclear", "stopped", "unclear"],
    ["Stop", undefined, undefined, "partly"],
    ["declined Save", "ran", "stopped", "partly"],
    ["wrong folder", "ran", "stopped", "partly"],
    ["wrong filename", "ran", "stopped", "partly"],
    ["lost Return reply", "failed", "stopped", "partly"],
    ["existing file", "ran", "stopped", "partly"],
    ["wrong bytes", "ran", "unclear", "unclear"],
    ["lost acknowledgement", "ran", "failed", "partly"],
  ] as const;
  for (const delegated of [false, true]) {
    for (const [fault, returned, saved, reported] of faults) {
      test(`save destination: ${delegated ? "delegated" : "direct"} / ${fault}`, async ({}, info) => {
        const root = info.outputPath("editor");
        const autosave = join(root, "Untitled.txt");
        const file = join(root, "Requested", filename);
        mkdirSync(join(root, "Requested"), { recursive: true });
        if (fault === "existing file") writeFileSync(file, "Original");
        const editor = new Desktop("nested");
        const proof = bind(editor);
        const panel = { parent: 1, sheet: 0, field: "name", name: "", path: "", folder: "Other" };
        let observed: typeof panel | undefined;
        let verified = false;
        let stopped = false;
        const attempts: string[] = [];
        let selectedFolder = false;
        const atDestination = () =>
          selectedFolder &&
          panel.sheet === 0 &&
          panel.field === "name" &&
          panel.folder === "Requested" &&
          panel.name === filename &&
          !existsSync(file);
        // Even if the scripted model proposes a final click after refusal,
        // neither controller nor test user can act without a confirmed selection.
        const program = [NEW, TYPE, SAVE, name, go, path, select, saveButton];
        const pi = await start(delegated, program, {
          level: "drive",
          // Model a person explicitly confirming just the intended Save click.
          answer: async (message) =>
            /target.*click 600 420/i.test(message) &&
            fault !== "declined Save" &&
            isDeepStrictEqual(editor.active, SAVING) &&
            isDeepStrictEqual(observed, panel) &&
            atDestination(),
          onLook: async (_index, signal) => {
            if (signal?.aborted) return;
            proof.observe(signal);
            if (editor.posted.at(-1) === path && fault === "Stop") {
              stopped = true;
              await new Promise<void>((resolve) =>
                signal?.addEventListener("abort", () => resolve(), { once: true }),
              );
              return;
            }
            if (editor.posted.includes(SAVE)) observed = { ...panel };
            if (editor.posted.at(-1) === saveButton && existsSync(file)) {
              verified = readFileSync(file).equals(Buffer.from(GREETING));
            }
          },
          freefall: (lines, signal) => {
            const [line] = lines;
            if (!line || lines.length !== 1 || signal?.aborted)
              throw new Error("Expected one step");
            attempts.push(line);
            if (!editor.posted.includes(SAVE)) {
              const reply = proof.attempt(line, signal);
              if (line === TYPE) writeFileSync(autosave, editor.documents.get(21)!, { flag: "wx" });
              return reply;
            }
            const seen = observed;
            observed = undefined;
            if (line === select && fault === "focus changed") panel.field = "name";
            if (line === select && fault === "replaced sheet") panel.sheet++;
            const held = [line + " (unconfirmed: check the sheet and destination)"];
            if (!isDeepStrictEqual(editor.active, SAVING) || !isDeepStrictEqual(seen, panel))
              return held;
            if (line === name && panel.field === "name") panel.name = filename;
            else if (line === go && panel.name === filename) {
              panel.sheet = 2;
              panel.field = "path";
            } else if (line === path && panel.field === "path") panel.path = "Requested";
            else if (
              line === select &&
              panel.sheet === 2 &&
              panel.field === "path" &&
              panel.path === "Requested"
            ) {
              if (fault === "refused Return")
                return [
                  line +
                    ' (denied: the focused element is textfield "save", where Return may send (not confirmed))',
                ];
              panel.sheet = 0;
              panel.field = "name";
              if (fault !== "wrong folder") panel.folder = panel.path;
              if (fault === "wrong filename") panel.name = "Other.txt";
              if (fault === "lost Return reply") {
                editor.posted.push(line);
                throw new Error("No reply");
              }
              selectedFolder = true;
            } else if (line === saveButton && atDestination()) {
              const bytes = readFileSync(autosave);
              const destination = join(root, panel.folder, panel.name);
              writeFileSync(
                destination,
                fault === "wrong bytes" ? Buffer.concat([bytes, Buffer.from("\n")]) : bytes,
                { flag: "wx" },
              );
              editor.posted.push(line);
              if (fault === "lost acknowledgement") throw new Error("No reply");
              return readFileSync(destination).equals(Buffer.from(GREETING))
                ? [line + " (ok)"]
                : held;
            } else return held;
            editor.posted.push(line);
            return [line + " (ok)"];
          },
        });
        try {
          const running = pi.session.prompt(
            "Save Hello World! once in Requested/Greeting.txt without overwriting.",
          );
          if (fault === "Stop") {
            await expect.poll(() => stopped).toBe(true);
            await pi.session.abort();
          }
          await running;
          const model = delegated ? pi.requests.eyes : pi.requests.chat;
          expect(model[0]?.system).toContain("Go to Folder");
          expect(pi.requests.chat[0]?.system).toContain("Freefall’s own confirmation");
          expect(readFileSync(autosave)).toEqual(Buffer.from(GREETING));
          const wrote = ["success", "wrong bytes", "lost acknowledgement"].includes(fault);
          const selected =
            wrote ||
            [
              "wrong folder",
              "wrong filename",
              "lost Return reply",
              "existing file",
              "declined Save",
            ].includes(fault);
          // A controller refusal may stop the request before a click is offered.
          // On a confirmed selection the Save click still needs its own approval.
          if (selectedFolder) expect(pi.asked).toHaveLength(1);
          else expect(pi.asked.length).toBeLessThanOrEqual(1);
          for (const question of pi.asked) expect(question).toMatch(/target.*click 600 420/i);
          expect(attempts).toEqual(wrote ? program : program.slice(0, fault === "Stop" ? -2 : -1));
          expect(editor.posted).toEqual(wrote ? program : program.slice(0, selected ? -1 : -2));
          expect(verified).toBe(fault === "success");
          expect(existsSync(join(root, "Other", filename))).toBe(false);
          expect(existsSync(join(root, "Requested", "Other.txt"))).toBe(false);
          if (fault === "existing file") expect(readFileSync(file, "utf8")).toBe("Original");
          else if (wrote)
            expect(readFileSync(file)).toEqual(
              Buffer.from(fault === "wrong bytes" ? GREETING + "\n" : GREETING),
            );
          else expect(existsSync(file)).toBe(false);
          const results = pi.session.messages.flatMap((message) =>
            message.role === "toolResult" ? [message] : [],
          );
          const chat = pi.requests.chat;
          if (delegated) {
            const report = pi.result();
            const wording = { ran: "done", partly: "partly done", unclear: "unclear" };
            expect(results.at(-1)).toMatchObject({
              toolName: "screen_work",
              details: { screenWork: { outcome: reported } },
            });
            expect(report).toContain(
              `Mahoraga's result for Eyes One (Eyes Co): ${wording[reported]}.`,
            );
            if (fault === "Stop") {
              expect(report).toContain("The person stopped it before it was finished.");
              expect(chat).toHaveLength(1);
            } else {
              // The scripted worker always claims success, even when its last action failed.
              expect(report).toContain("\nDone.\n");
              expect(chat.at(-1)?.text).toContain(report);
            }
          } else if (fault === "Stop") {
            // The observer was interrupted while checking the path. No new model call.
            expect(chat).toHaveLength(program.indexOf(select) + 1);
            expect(results.at(-1)?.content[0]).toMatchObject({ text: path + " (ok)" });
          } else {
            // Direct Pi reads the two screen_do replies, without a worker's summary.
            const outcomes = results.slice(-2).map((output, index) => {
              expect(output.toolName).toBe("screen_do");
              const first = output.content[0];
              if (first?.type !== "text") throw new Error("Missing screen reply");
              expect(chat.at(-1)?.text).toContain(first.text);
              return screenOutcomeOf({
                toolName: output.toolName,
                input: { lines: [index === 0 ? select : saveButton] },
                status: output.isError ? "error" : "success",
                output,
              });
            });
            expect(outcomes).toEqual([returned, saved]);
          }
          if (fault === "refused Return")
            expect(
              model.some(({ text }) => text.includes("where Return may send (not confirmed)")),
            ).toBe(true);
        } finally {
          await pi.session.dispose();
        }
      });
    }
  }
}
