// Freefall 07f94626, commands.py (_clean, _parse_cut), Commands.swift and Draw.swift.
// These names are for comparison only. Never send reconstructed lines to Freefall.
const ALIASES = new Map(
  Object.entries({
    doubleclick: "double",
    double_click: "double",
    dblclick: "double",
    rightclick: "click",
    right_click: "click",
    mouse_move: "move",
    hover: "move",
    key: "press",
    hotkey: "press",
    keypress: "press",
    sleep: "wait",
    finish: "done",
    write: "type",
    rect: "box",
    rectangle: "box",
    oval: "ellipse",
    polyline: "stroke",
    highlighter: "marker",
    badge: "step",
    eraser: "erase",
    callout: "card",
  }),
);
const DRAWINGS = new Set([
  "box",
  "highlight",
  "circle",
  "ellipse",
  "line",
  "arrow",
  "stroke",
  "step",
  "label",
  "card",
  "text",
  "pen",
  "marker",
  "erase",
  "answer",
  "clear",
]);
const LOCATION = /^(?:#\d+|-?\d+(?:\.\d+)?[ \t,]+-?\d+(?:\.\d+)?)(?:[ \t]|$)/;

// Right and left modifiers have the same effect on the document shortcuts we guard.
function shortcut(args: string): string {
  // Keep the original safety holds even for punctuation Freefall may reject.
  return args
    .toLowerCase()
    .replace(/[\s();`]/g, "")
    .split("+", 4)
    .map((key) => {
      if (/^(?:command|meta|super|win|⌘|rightcmd|rightwin)$/.test(key)) return "cmd";
      return key === "⇧" || key === "rightshift" ? "shift" : key;
    })
    .sort()
    .join("+");
}

function displayKind(verb: string, args: string) {
  if (DRAWINGS.has(verb) || (verb === "point" && LOCATION.test(args))) return "points";
  if (verb === "wait") return "waits";
  if (verb === "inspect" || verb === "say" || verb === "done" || verb === "note") return "tells";
  return undefined;
}

// Python's str.strip and re \s include NEL and four ASCII separators, but not a BOM.
const SPACE = /[\p{White_Space}\u001c-\u001f]/u;
function strip(text: string) {
  let start = 0;
  let end = text.length;
  while (start < end && SPACE.test(text.charAt(start))) start++;
  while (end > start && SPACE.test(text.charAt(end - 1))) end--;
  return text.slice(start, end);
}

function cleanCommand(line: string) {
  // Remove just one list prefix or run of backticks, then unwrap click(10,20).
  const unlisted = strip(line).replace(
    /^(?:[-*•>]+|\p{Nd}+[.)](?=[\p{White_Space}\u001c-\u001f])|`+)/u,
    "",
  );
  // A suffix regex can rescan a long run inside a quoted text payload for every backtick.
  let end = unlisted.length;
  while (end > 0 && unlisted[end - 1] === "`") end--;
  const source = strip(unlisted.slice(0, end));
  // Freefall rejects CR and LF in a batch, but accepts Unicode line separators as spaces.
  const unwrapped = source.replace(
    /^([A-Za-z_]+)\(([^\r\n]*)\)[\p{White_Space}\u001c-\u001f]*;?$/u,
    "$1 $2",
  );
  return { source, unwrapped };
}

/** Freefall 0.4 commands.py _clean translates quotes and retains comments.
 * Apply only to the issued line, never to the received acknowledgement. */
export function expectedScreenCommandEcho(line: string) {
  return cleanCommand(line.replace(/[“”„]/g, '"').replace(/[‘’]/g, "'")).unwrapped;
}

/** Read one leading command. Freefall validates the arguments. Text is never another command. */
export function parseScreenCommandLine(line: string) {
  const { source, unwrapped } = cleanCommand(line);
  let echo = unwrapped;
  const word = /^[a-z_]+\b/i.exec(echo)?.[0] ?? "";
  const raw = word.toLowerCase();
  let verb = ALIASES.get(raw) ?? raw;
  // Only strip trailing comments on non-text commands that need an exact acknowledgement.
  if (verb === "press" || verb === "click" || verb === "double" || verb === "right") {
    // Freefall lets the first argument be a Unicode element id (click #٣).
    // Only later words can start a comment, where # protects ASCII digits alone.
    let first = word.length;
    while (first < echo.length && SPACE.test(echo.charAt(first))) first++;
    const comment = echo.slice(first).search(/[\p{White_Space}\u001c-\u001f](?:#(?!\d)|\/\/)/u);
    if (comment >= 0 && !/[\r\n]/.test(echo)) {
      echo = strip(echo.slice(0, first + comment));
    }
  }
  let args = strip(echo.slice(word.length));
  if (verb === "double" || verb === "right") {
    const second = /^[\s-]*click\b/i.exec(args);
    if (second) {
      args = args.slice(second[0].length).trim();
      if (verb === "right") verb = "click";
    }
  }
  if (verb === "press" || verb === "click" || verb === "double") {
    // Freefall unwraps through the last ")" even if it ends a comment. Keep its
    // echo intact but compare the argument inside the command's own parentheses.
    if (args.startsWith("(")) args = strip(args.replace(/^\((.*)\)\s*;?$/, "$1"));
    else if (source !== unwrapped && echo !== unwrapped) args = strip(args.replace(/\)\s*;?$/, ""));
  }
  if (verb === "ink") {
    const shape = /^([a-z_]+)(?:[ \t]|$)/i.exec(args)?.[1]?.toLowerCase() ?? "";
    const name = ALIASES.get(shape) ?? shape;
    if (DRAWINGS.has(name)) verb = name;
  }
  // Recognising a decorated line for safety checks must not lower the required permission.
  // Consume one separator, then trim the rest once. A multiline input can fail at the end.
  const direct = /^[ \t]*[a-z_]+(?:[ \t](.*))?$/i.exec(line);
  const originalArgs = direct?.[1]?.replace(/^[ \t]+/, "") ?? "";
  const plain =
    direct !== null &&
    (raw !== "point" || LOCATION.test(originalArgs)) &&
    (raw !== "ink" || /^[a-z_]+(?:[ \t]|$)/i.test(originalArgs));
  const display = /^[a-z_]+(?:[ \t].*)?$/i.test(echo) ? displayKind(verb, args) : undefined;
  return {
    verb,
    args,
    echo,
    plain,
    display,
    shortcut: verb === "press" ? shortcut(args) : undefined,
  };
}
