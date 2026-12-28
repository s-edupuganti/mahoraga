type Args = readonly string[];

/** AppleScript text that runs nothing: what is in quotes, and comments. */
const QUOTED_OR_COMMENT = /"(?:\\[\s\S]|[^"\\])*"|\(\*[\s\S]*?\*\)|(?:--|#).*/g;
const NAMES_AN_APP = /(?<!\bcurrent )\bapp(?:lication)?\b/i;
/** A command where one can start: on a new line, after `to` or `then`, or as a JavaScript method. */
const CLICKS_OR_TYPES =
  /(?:^[ \t]*|\b(?:to|then)\s+|\.)(?:click|keystroke|key ?code|key (?:down|up)|perform|select|make|close)\b/im;
/** `set text of document 1 to …`, but not `set found to …`, which only fills a variable. */
const SETS_SOMETHING_IN_AN_APP =
  /\bset\s+(?:(?!(?:the\s+)?(?:end|beginning|item|text item delimiters)\b)(?:(?!\bto\b).){0,200}?(?:\bof\b|'s\b)|(?:its\s+)?(?:frontmost|visible|focused|bounds|value|text)\s+to\b)/i;
const CLICLICK_ACTS = /^(?:(?:c|dc|rc|tc|m|dd|dm|du|kd|kp|ku|t):|-f)/;

function scriptActs(texts: Args): boolean {
  const script = texts.map((text) => text.replace(QUOTED_OR_COMMENT, " ")).join("\n");
  return (
    NAMES_AN_APP.test(script) &&
    (CLICKS_OR_TYPES.test(script) || SETS_SOMETHING_IN_AN_APP.test(script))
  );
}

/**
 * Whether a shell command clicks, types or changes something in another app, or captures the
 * screen. It knows a few commands and AppleScript's usual words, so it can miss one: a script in a
 * file of its own, or another program that moves the mouse, is not seen.
 *
 * `lineTexts` gives all text of the line the command is in, for a script that is not in `-e`.
 */
export function commandScreenUse(
  name: string,
  args: Args,
  lineTexts: () => Args,
): "acts" | "captures" | undefined {
  switch (name) {
    case "screencapture":
      return "captures";
    case "cliclick":
      return args.some((arg) => CLICLICK_ACTS.test(arg)) ? "acts" : undefined;
    case "osascript": {
      // One that is empty or starts with `$` is filled in from elsewhere on the line.
      const inline = args.filter(
        (arg, index) => args[index - 1] === "-e" && /^\s*[^\s$]/.test(arg),
      );
      const script = inline.length > 0 ? inline : lineTexts().filter((text) => /\s/.test(text));
      return scriptActs(script) ? "acts" : undefined;
    }
    default:
      return undefined;
  }
}
