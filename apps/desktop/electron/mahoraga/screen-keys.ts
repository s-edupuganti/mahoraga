import type { parseScreenCommandLine } from "../../contracts/screen-command";

// Only for comparing attempted input. Match the Mac key Freefall sends,
// including both modifier sides. Backspace and forward delete are distinct.
const keyNames = new Map(
  [
    ["cmd", "command", "meta", "super", "win", "⌘", "rightcmd", "rightwin"],
    ["shift", "⇧", "rightshift"],
    ["ctrl", "control", "ctl", "⌃", "rightcontrol", "rightctrl"],
    ["alt", "option", "opt", "⌥", "rightoption", "rightalt"],
    ["return", "enter", "ret", "↩"],
    ["escape", "esc"],
    ["delete", "backspace", "bksp"],
    ["forwarddelete", "del"],
    ["pageup", "pgup", "page_up"],
    ["pagedown", "pgdn", "page_down"],
    ["left", "arrowleft"],
    ["right", "arrowright"],
    ["up", "arrowup"],
    ["down", "arrowdown"],
    ["space", "spacebar"],
    ["-", "minus"],
    // The planner tracks these holds separately even on layouts where
    // the same physical key produces both characters.
    ["=", "equal", "equals"],
    ["+", "plus"],
    [",", "comma"],
    [".", "period"],
    ["/", "slash"],
    ["\\", "backslash"],
    [";", "semicolon"],
    ["'", "quote"],
    ["`", "grave", "backtick"],
  ].flatMap(([key, ...aliases]) => aliases.map((alias) => [alias, key] as const)),
);

export function physicalKeys(verb: string, args: string) {
  // A trailing ++ is a literal plus. The shortcut used to recognize document
  // transitions strips punctuation and truncates long chords, so use args here.
  const keys = args.toLowerCase().normalize("NFKC").replace(/[‘’]/g, "'");
  // Compare a lone comma with its key name even if the parser rejects
  // the spelling. Within a list, commas still separate tokens.
  if (keys === ",") return [","];
  const chord =
    verb === "press" && keys.includes("+")
      ? keys
          .replace(/[\s\u0085\u001c-\u001f]/g, "")
          .replace(/^\+{1,2}$/, "plus")
          .replace(/\+\+$/, "+plus")
          .split("+")
      : [/[^\p{White_Space}\u001c-\u001f,]+/u.exec(keys)?.[0] ?? ""];
  // The Mac planner combines modifier flags, then presses each main key
  // independently. Repeated aliases do not add another modifier.
  const modifiers = new Set<string>();
  const mains: string[] = [];
  for (const token of chord) {
    const key = keyNames.get(token) ?? token;
    if (/^(?:cmd|ctrl|alt|shift|fn)$/.test(key)) modifiers.add(key);
    else mains.push(key);
  }
  const flags = [...modifiers].sort();
  return mains.length ? mains.map((key) => [...flags, key].join("+")) : [flags.join("+")];
}

/** Retain the existing conservative shortcut check for decorated lines too. */
export function documentShortcut({
  verb,
  args,
  shortcut,
}: ReturnType<typeof parseScreenCommandLine>) {
  if (verb !== "press") return;
  const presses = physicalKeys(verb, args);
  if (shortcut === "cmd+n" || presses.includes("cmd+n")) return "cmd+n";
  if (shortcut === "cmd+shift+t" || presses.includes("cmd+shift+t")) return "cmd+shift+t";
}
