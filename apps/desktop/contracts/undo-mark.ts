import { wasHeldBack } from "./held-step";
import { builtInScreenStepKind, builtInScreenTool } from "./screen-driver-tools";
import { displayOnlyStep, freefallStepOf, screenOutcomeOf } from "./screen-outcome";
import {
  SCREEN_LOOK_TOOLS,
  SCREEN_WORK,
  screenModeEffect,
  screenModeOf,
  screenToolName,
} from "./screen-tools";
import {
  ASSIGNMENT,
  PROCESS_FILE,
  shellSteps,
  shellTexts,
  type ShellSource,
  type ShellStep,
} from "./shell-commands";
import { commandScreenUse } from "./shell-screen";
import type { TimelineToolCall } from "./timeline-types";
import { surfaceOf } from "./tool-surface";

type Args = readonly string[];
type Step = Pick<TimelineToolCall, "toolName" | "input"> &
  Partial<Pick<TimelineToolCall, "output" | "status">>;

const DELETES_FILES = "Deletes files";
const DISCARDS_CHANGES = "Discards uncommitted changes";
const MAY_OVERWRITE = "May overwrite files";
const SENDS_MESSAGE = "May send a message";
const SENDS_DATA = "Sends data to a server";
const STOPS_PROGRAMS = "Stops running programs";
const ANOTHER_COMPUTER = "Acts on another computer";
const AS_ADMINISTRATOR = "Runs as administrator";
const ACTS_IN_APP = "Acts in a live app";
/** Found on the same walk through a command, but nothing that needs undoing. */
const CAPTURES_SCREEN = "Captures the screen";
const UNKNOWN_SCRIPT = "Runs a shell script with unknown effects";

/** These undo marks do not by themselves require a fresh approval. */
const ASKED_ONCE: ReadonlySet<string> = new Set([
  MAY_OVERWRITE,
  STOPS_PROGRAMS,
  AS_ADMINISTRATOR,
  ACTS_IN_APP,
  CAPTURES_SCREEN,
]);

const SHELL_KEYWORDS = new Set([
  ...["if", "then", "elif", "else", "while", "until", "do", "{", "!", "coproc"],
]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const STANDARD_INPUT = /^\/dev\/(?:stdin|fd\/0)$/;
/**
 * The name of a command of which a part is only known when it runs: `$STEPS`, `a-$(…)`, `r?`,
 * `{a,b}`, or the `{}` of `xargs`.
 */
const UNRESOLVED = /[$*?]|[^[]\[|\{\}|\{[^{}]*,/;
/** `$X`, `${X:-a}`, or the `$()` of what is filled in. A blank in the braces can end the word. */
const VARIABLE = /\$(?:\(\)|\w+|[@*#?!$-]|\{([^{}]*)(?:\}|$))/g;
/** What stands in `${X:-a}` for when `X` has no value. */
const DEFAULT = /^\w+(?:\[[^\]]*\])?:?[-=]([^]*)$/;
/** Variables that make a shell run a file or a text when it starts. */
const STARTUP = /^(BASH_ENV|ENV|ZDOTDIR|PROMPT_COMMAND)=/;
const EXPORTS = new Set(["export", "declare", "typeset", "local", "readonly"]);
const PYTHON_DELETE = /\b(?:rmtree|unlink|remove|rmdir|removedirs)\s*\(/;
const APPLESCRIPT_SEND = /(?:^\s*|\b(?:to|then)\s+|\.)send\b/im;
/** Nobody nests shells deeper than this. */
const MAX_DEPTH = 20;

/** A shell line, and the command in question with what it can read there. */
interface Line {
  readonly depth: number;
  /** Whether a shell runs all of this as a script. A command that is filled in there is unknown. */
  readonly isScript: boolean;
  /** How many characters of scripts in scripts may still be read. What is beyond is unknown. */
  readonly budget: { spare: number };
  /** All text on it, and what a program does that may run one of these texts. */
  readonly texts: () => Args;
  readonly pythonFromTexts: () => string | undefined;
  readonly appleScriptFromTexts: () => string | undefined;
  readonly expandsAliases: () => boolean;
  /** What a shell does that reads this text as its input. */
  readonly inputReasons: (script: string) => Args;
  /** What the texts do that come from here. Each is only told once for a line. */
  readonly sourceReasons: (source: ShellSource) => Args;
  /** Whether what comes from here can be a download. Also only told once. */
  readonly isDownload: (source: ShellSource) => boolean;
  /** What the command reads, or the shell around it: null when unknown, undefined when nothing. */
  readonly input: ShellStep["input"];
  /** What the texts do that can be in an unknown input. */
  readonly unknownInputReasons: () => Args;
  /** What the variables of `STARTUP` are, for all that follows on the line. */
  readonly variables: Map<string, string>;
  /** The words of the command as scripts, and what fills them in. Its arguments are the last ones. */
  readonly scripts: Args;
  readonly fills: ShellStep["fills"];
}

/** Commands that run the command after them, with their options that take a value. */
const WRAPPERS: Readonly<Record<string, Args>> = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T"],
  env: ["-u", "-C"],
  xargs: ["-n", "-I", "-P", "-L", "-s", "-d", "-E", "-a", "-J", "-R"],
  timeout: ["-s", "-k"],
  nice: ["-n"],
  exec: ["-a"],
  busybox: [],
  command: [],
  nohup: [],
  time: [],
  builtin: [],
  // Only `jobs -x` runs its words, and the others are no commands.
  jobs: [],
};

const GIT_VALUE_OPTIONS = ["-C", "-c", "--git-dir", "--work-tree"];
const GH_VALUE_OPTIONS = ["-R", "--repo"];
const PACKAGE_VALUE_OPTIONS = ["-F", "--filter", "-C", "--dir", "--prefix"];
const GH_CHANGES = new Set([
  "create",
  "merge",
  "comment",
  "review",
  "edit",
  "close",
  "reopen",
  "delete",
  "upload",
  "run",
]);

const CURL_VALUE_LETTERS = "AbcCdDeEFhHKmoPQrtTuUwxXyYz";
const CURL_DATA_LETTERS = "dFT";
const CURL_DATA_OPTION =
  /^--(?:data(?:-raw|-binary|-urlencode|-ascii)?|json|form(?:-string)?|upload-file)(?:=|$)/;
const WGET_DATA_OPTION = /^--(?:post|body)-(?:data|file)(?:=|$)/;
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function hasFlag(args: Args, letters: string, ...names: Args): boolean {
  const end = args.indexOf("--");
  return (end === -1 ? args : args.slice(0, end)).some(
    (arg) =>
      names.some((name) => arg === name || arg.startsWith(`${name}=`)) ||
      (/^-[A-Za-z]/.test(arg) && [...letters].some((letter) => arg.includes(letter))),
  );
}

function skipOptions(args: Args, valueOptions: Args): Args {
  let index = 0;
  while (args[index]?.startsWith("-")) {
    if (args[index] === "--") return args.slice(index + 1);
    index += valueOptions.includes(args[index] ?? "") ? 2 : 1;
  }
  return args.slice(index);
}

function positionals(args: Args, valueOptions: Args): Args {
  const found: string[] = [];
  let rest = skipOptions(args, valueOptions);
  while (rest[0] !== undefined) {
    found.push(rest[0]);
    rest = skipOptions(rest.slice(1), valueOptions);
  }
  return found;
}

function optionValue(args: Args, ...names: Args): string | undefined {
  for (const [index, arg] of args.entries()) {
    if (names.includes(arg)) return args[index + 1];
    const name = names.find((candidate) => arg.startsWith(`${candidate}=`));
    if (name) return arg.slice(name.length + 1);
  }
  return undefined;
}

function gitPushReason(args: Args): string | undefined {
  if (hasFlag(args, "n", "--dry-run")) return undefined;
  if (
    hasFlag(args, "f", "--force", "--force-with-lease", "--mirror") ||
    args.some((arg) => arg.startsWith("+"))
  ) {
    return "Rewrites pushed history";
  }
  if (hasFlag(args, "d", "--delete") || args.some((arg) => /^:./.test(arg))) {
    return "Deletes a pushed branch";
  }
  return "Publishes commits";
}

function gitReason(words: Args): string | undefined {
  const [subcommand, ...args] = skipOptions(words, GIT_VALUE_OPTIONS);
  switch (subcommand) {
    case "push":
      return gitPushReason(args);
    case "clean":
      return hasFlag(args, "n", "--dry-run") ? undefined : DELETES_FILES;
    case "reset":
      return hasFlag(args, "", "--hard") ? DISCARDS_CHANGES : undefined;
    case "checkout":
      return args.includes("--") || args.includes(".") || hasFlag(args, "f", "--force")
        ? DISCARDS_CHANGES
        : undefined;
    case "switch":
      return hasFlag(args, "f", "--force", "--discard-changes") ? DISCARDS_CHANGES : undefined;
    case "restore":
      return hasFlag(args, "S", "--staged") && !hasFlag(args, "W", "--worktree")
        ? undefined
        : DISCARDS_CHANGES;
    case "stash":
      return args[0] === "drop" || args[0] === "clear" ? "Deletes stashed changes" : undefined;
    case "branch":
      return hasFlag(args, "D") || (hasFlag(args, "d", "--delete") && hasFlag(args, "f", "--force"))
        ? "Deletes a branch"
        : undefined;
    default:
      return undefined;
  }
}

function findReason(args: Args, line: Line): string | undefined {
  if (args.includes("-delete")) return DELETES_FILES;
  const exec = args.findIndex((arg) => /^-(?:exec|ok)(?:dir)?$/.test(arg));
  if (exec === -1) return undefined;
  return commandReason(args.slice(exec + 1), { ...line, depth: line.depth + 1 });
}

function curlReason(args: Args): string | undefined {
  let method = optionValue(args, "--request");
  let sendsBody = args.some((arg) => CURL_DATA_OPTION.test(arg));
  let queryOnly = args.includes("--get");
  for (const [index, arg] of args.entries()) {
    if (!/^-[A-Za-z]/.test(arg)) continue;
    const letters = [...arg.slice(1)];
    const valueAt = letters.findIndex((letter) => CURL_VALUE_LETTERS.includes(letter));
    queryOnly ||= letters.slice(0, valueAt === -1 ? undefined : valueAt).includes("G");
    const option = letters[valueAt];
    if (option === undefined) continue;
    sendsBody ||= CURL_DATA_LETTERS.includes(option);
    if (option === "X") method = arg.slice(valueAt + 2) || args[index + 1];
  }
  const writes = method ? !READ_METHODS.has(method.toUpperCase()) : sendsBody && !queryOnly;
  return writes ? SENDS_DATA : undefined;
}

function wgetReason(args: Args): string | undefined {
  const method = optionValue(args, "--method")?.toUpperCase();
  return args.some((arg) => WGET_DATA_OPTION.test(arg)) || (method && !READ_METHODS.has(method))
    ? SENDS_DATA
    : undefined;
}

function ghReason(args: Args): string | undefined {
  const [group, verb] = positionals(args, GH_VALUE_OPTIONS);
  if (group === "api") {
    const attached = args.find((arg) => /^-X./.test(arg))?.slice(2);
    const method = attached ?? optionValue(args, "-X", "--method");
    const writes = method
      ? !READ_METHODS.has(method.toUpperCase())
      : hasFlag(args, "fF", "--field", "--raw-field", "--input");
    return writes ? "Changes something on GitHub" : undefined;
  }
  return verb !== undefined && GH_CHANGES.has(verb) ? "Changes something on GitHub" : undefined;
}

/** The words as scripts, with `$()` for what is not known. */
function scriptsOf(args: Args, { scripts }: Line): Args {
  return scripts.slice(scripts.length - args.length);
}

/** What fills in the words, if anything does. */
function fillsOf(args: Args, { fills, scripts }: Line): readonly ShellSource[] {
  return args.flatMap((_, at) => fills[scripts.length - args.length + at] ?? []);
}

/** The name of a command without its folder. A `/` inside `${…}` does not end a folder. */
function commandName(word: string): string {
  let start = 0;
  let open = 0;
  for (const { 0: part, index } of word.matchAll(/\$\{|\}|\//g)) {
    if (part === "${") open += 1;
    else if (part === "}") open = Math.max(0, open - 1);
    else if (open === 0) start = index + 1;
  }
  return word.slice(start);
}

/** The name of a command as if its variables had no value. */
function knownName(name: string): string {
  if (!name.includes("$")) return name;
  let known = name;
  // One can stand in another, but nobody nests them deeper than this.
  for (let depth = 0; depth < 3 && known.includes("$"); depth += 1) {
    known = known.replace(VARIABLE, (_, inner = "") => DEFAULT.exec(String(inner))?.[1] ?? "");
  }
  return commandName(known.trim().split(/\s/)[0] ?? "");
}

/** Whether a word can stand before a command: `then`, or a value such as `A=1`. */
function isBeforeCommand(word: string): boolean {
  return SHELL_KEYWORDS.has(word) || ASSIGNMENT.test(word);
}

/** The values for `STARTUP` in words such as `BASH_ENV=a`. */
function startupValues(scripts: Args): readonly (readonly [string, string])[] {
  return scripts.flatMap((script) => {
    const name = STARTUP.exec(script)?.[1];
    return name ? [[name, script.slice(name.length + 1)] as const] : [];
  });
}

/** Whether a command loads something from the internet. */
function loads(words: Args): boolean {
  const [name = "", ...args] = words.filter((word) => !isBeforeCommand(word)).map(commandName);
  const isLoader = (word: string) => word === "curl" || word === "wget";
  const isWrapper = Object.hasOwn(WRAPPERS, name) || !knownName(name);
  return isLoader(name) || (isWrapper && args.some(isLoader));
}

/** `source <(…)` and `eval "$(…)"` set up many tools, so only a download is judged. */
function setupReasons(sources: readonly ShellSource[], line: Line): Args {
  return sources.some(line.isDownload) ? [UNKNOWN_SCRIPT] : [];
}

function wrappedReason(name: string, args: Args, line: Line): string | undefined {
  if (name === "command" && hasFlag(args, "vV")) return undefined;
  const rest = skipOptions(args, WRAPPERS[name] ?? []);
  const isShell = name === "sudo" && rest.length === 0 && hasFlag(args, "si", "--shell", "--login");
  const inner = { ...line, depth: line.depth + 1 };
  if (name === "xargs") {
    // What it reads becomes words of the command, so a shell in it gets scripts of any name.
    const filled = args.find((arg) => /^-I./.test(arg))?.slice(2) ?? optionValue(args, "-I", "-J");
    const words = rest.map((word) => (word === filled ? "{}" : word));
    const scripts = filled
      ? line.scripts.map((script) => script.replaceAll(filled, "{}"))
      : line.scripts;
    return commandReason(words, { ...inner, scripts, input: null, unknownInputReasons: () => [] });
  }
  const reason = isShell
    ? shellReason("sh", [], line)
    : commandReason(name === "timeout" ? rest.slice(1) : rest, inner);
  return reason ?? (name === "sudo" ? AS_ADMINISTRATOR : undefined);
}

function screenUseReason(name: string, args: Args, texts: () => Args): string | undefined {
  const use = commandScreenUse(name, args, texts);
  return use && (use === "acts" ? ACTS_IN_APP : CAPTURES_SCREEN);
}

function appleScriptReason(args: Args, texts: () => Args): string | undefined {
  const use = screenUseReason("osascript", args, texts);
  const scripts = args.includes("-e") ? args.filter((_, i) => args[i - 1] === "-e") : texts();
  return scripts.some((text) => APPLESCRIPT_SEND.test(text))
    ? joined(use ? [use, SENDS_MESSAGE] : [SENDS_MESSAGE])
    : use;
}

function shellReason(name: string, args: Args, line: Line): string | undefined {
  // Options after the script belong to it. Never read or run the file to decide whether to ask.
  let hasCommands = false;
  let readsInput = false;
  let syntaxOnly = false;
  let isInteractive = false;
  let isPosix = name !== "bash" && name !== "zsh";
  /** At which word the file stands that an interactive shell runs first, unless it runs none. */
  let startupAt: number | undefined;
  let hasStartup = true;
  let at = 0;
  for (; /^[-+]./.test(args[at] ?? "") && args[at] !== "--"; at++) {
    const option = args[at] ?? "";
    if (option === "--version" || option === "--help") return undefined;
    if (option.startsWith("--")) {
      if (option === "--noexec") syntaxOnly = true;
      if (option === "--posix") isPosix = true;
      // A login shell has files of its own.
      if (option === "--norc" || option === "--login") hasStartup = false;
      if (option === "--rcfile" || option === "--init-file") startupAt = ++at;
      continue;
    }
    if (option.includes("n")) syntaxOnly = option.startsWith("-");
    hasCommands ||= /^-.*c/.test(option);
    readsInput ||= /^-.*s/.test(option);
    isInteractive ||= /^-.*i/.test(option);
    if (/^-.*l/.test(option)) hasStartup = false;
    // Each `o` takes the name of an option from the words that follow.
    at += option.replace(/[^oO]/g, "").length;
  }
  if (args[at] === "-" || args[at] === "--") at++;
  const reasons: string[] = [];
  const add = (more: Args) => reasons.push(...more);

  const variable = name === "zsh" ? "ZDOTDIR" : isPosix ? "ENV" : "BASH_ENV";
  const isRead = variable === "ZDOTDIR" || isInteractive === (variable === "ENV");
  const startup = isRead ? line.variables.get(variable) : undefined;
  if (startup && startup !== "/dev/null") add([UNKNOWN_SCRIPT]);
  if (isInteractive && name !== "zsh") {
    if (startupAt !== undefined && hasStartup && !isPosix) add(fileReasons(args, startupAt, line));
    add(scriptReasons(line.variables.get("PROMPT_COMMAND") ?? "", line));
  }

  if (hasCommands) {
    // A script on the line is checked, whatever other options say.
    const script = scriptsOf(args, line)[at];
    add(script === undefined ? [UNKNOWN_SCRIPT] : scriptReasons(script, line));
  } else if (!syntaxOnly) {
    add(readsInput || at >= args.length ? shellInputReasons(line) : fileReasons(args, at, line));
  }
  return joined(reasons);
}

/** What a shell does with a text on the line. */
function scriptReasons(script: string, line: Line): Args {
  return bashReasons(script, { ...line, isScript: true });
}

/** What a shell does that runs the file at one of its words. */
function fileReasons(args: Args, at: number, line: Line): Args {
  const file = args[at] ?? "";
  if (STANDARD_INPUT.test(file)) return shellInputReasons(line);
  if (file === "/dev/null" || !scriptsOf(args, line)[at]) return [];
  const fills = file === PROCESS_FILE ? fillsOf(args.slice(at), line).slice(0, 1) : [];
  return [...fills.flatMap(line.sourceReasons), UNKNOWN_SCRIPT];
}

function suReason(args: Args, line: Line): string | undefined {
  const at = args.findIndex((arg) => /^-\w*c$|^--command$/.test(arg));
  if (at !== -1) return joined(scriptReasons(scriptsOf(args, line)[at + 1] ?? "", line));
  // After the name of the user come words for the shell.
  const words = args.filter((arg) => !arg.startsWith("-"));
  return words.length > 1 ? UNKNOWN_SCRIPT : joined(shellInputReasons(line));
}

function aliasReason(args: Args, line: Line): string | undefined {
  const values = scriptsOf(args, line).filter((script) => script.includes("="));
  if (values.length === 0 || !line.expandsAliases()) return undefined;
  const reasons = values.flatMap((value) =>
    scriptReasons(value.slice(value.indexOf("=") + 1), line),
  );
  // Nobody can see where it is used, and with which words.
  return joined([...reasons, UNKNOWN_SCRIPT]);
}

/** What a shell does that takes its commands from its input. */
function shellInputReasons({ input, inputReasons, unknownInputReasons }: Line): Args {
  if (typeof input === "string") return inputReasons(input);
  if (input === undefined) return [];
  return [...unknownInputReasons().filter((reason) => reason !== UNKNOWN_SCRIPT), UNKNOWN_SCRIPT];
}

function pythonReason(scripts: Args): string | undefined {
  return scripts.some((text) => PYTHON_DELETE.test(text))
    ? "May delete files from Python"
    : undefined;
}

function deploymentReason(name: string, args: Args): string | undefined {
  switch (name) {
    case "aws": {
      const [service, action] = positionals(args, ["--profile", "--region", "--endpoint-url"]);
      return service === "s3" && action === "rm" && !args.includes("--dryrun")
        ? "Deletes S3 objects"
        : undefined;
    }
    case "kubectl": {
      const [verb] = skipOptions(args, [
        "-n",
        "--namespace",
        "--context",
        "--kubeconfig",
        "--cluster",
      ]);
      return verb === "delete" && !args.some((arg) => /^--dry-run=(client|server)$/.test(arg))
        ? "Deletes cluster resources"
        : undefined;
    }
    case "terraform":
      return skipOptions(args, ["-chdir"])[0] === "destroy" ? "Destroys infrastructure" : undefined;
    case "docker": {
      const [group, action] = skipOptions(args, ["--context", "-c", "--host", "-H", "--config"]);
      return group === "push" || (group === "image" && action === "push")
        ? "Publishes a container image"
        : undefined;
    }
    case "vercel": {
      const [verb] = skipOptions(args, ["--scope", "--token", "-t", "--cwd"]);
      return verb === "deploy" || (verb === undefined && args.includes("--prod"))
        ? "Deploys a site"
        : undefined;
    }
    default:
      return undefined;
  }
}

/** `words` are the last words of the command that `line` is about, or all. */
function commandReason(words: Args, line: Line): string | undefined {
  if (line.depth > MAX_DEPTH) return UNKNOWN_SCRIPT;
  const scripts = scriptsOf(words, line);
  let name = "";
  let isUnresolved = false;
  let at = 0;
  for (; at < words.length; at++) {
    if (isBeforeCommand(words[at] ?? "")) continue;
    const script = commandName(scripts[at] ?? "");
    isUnresolved ||= UNRESOLVED.test(script);
    name = knownName(script);
    if (name) break;
    // A variable can also be empty, or hold a command such as `sudo` that runs what follows.
    while (words[at + 1]?.startsWith("-")) {
      at += WRAPPERS.sudo?.includes(words[at + 1] ?? "") ? 2 : 1;
    }
  }
  const values = startupValues(scripts.slice(0, at));
  if (!name || EXPORTS.has(name)) {
    const exported = name ? startupValues(scripts.slice(at + 1)) : values;
    for (const [variable, value] of exported) line.variables.set(variable, value);
  }
  const variables = values.length > 0 ? new Map([...line.variables, ...values]) : line.variables;
  const reason = name && namedReason(name, words.slice(at + 1), { ...line, variables });
  const isUnknown = isUnresolved && line.isScript;
  return joined([...(reason ? [reason] : []), ...(isUnknown ? [UNKNOWN_SCRIPT] : [])]);
}

/** What a command does by its name and arguments. */
function namedReason(name: string, args: Args, line: Line): string | undefined {
  if (Object.hasOwn(WRAPPERS, name)) return wrappedReason(name, args, line);
  if (SHELLS.has(name)) return shellReason(name, args, line);
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(name)) {
    const inline = optionValue(args, "-c");
    return inline === undefined ? line.pythonFromTexts() : pythonReason([inline]);
  }
  if (name === "mkfs" || name.startsWith("mkfs.")) return "Overwrites a disk or file";
  switch (name) {
    case "rm":
    case "rmdir":
    case "unlink":
    case "shred":
      return DELETES_FILES;
    case "eval": {
      const script = scriptsOf(args, line).join(" ");
      if (!script.replaceAll("$()", "").trim()) {
        return joined(setupReasons(fillsOf(args, line), line));
      }
      return joined(scriptReasons(script, line));
    }
    case "trap":
      return joined(scriptReasons(scriptsOf(args, line)[args[0] === "--" ? 1 : 0] ?? "", line));
    case "mapfile":
    case "readarray":
    case "compgen":
      return joined(scriptReasons(optionValue(scriptsOf(args, line), "-C") ?? "", line));
    case "alias":
      return aliasReason(args, line);
    case "su":
      return suReason(args, line);
    case "source":
    case ".": {
      if (STANDARD_INPUT.test(args[0] ?? "")) return joined(shellInputReasons(line));
      if (args[0] !== PROCESS_FILE) return undefined;
      const fills = fillsOf(args, line).slice(0, 1);
      return joined([...fills.flatMap(line.sourceReasons), ...setupReasons(fills, line)]);
    }
    case "git":
      return gitReason(args);
    case "find":
      return findReason(args, line);
    case "mv":
      // The destination may already exist. Checking the filesystem now would race the move.
      if (hasFlag(args, "n", "--no-clobber") && !hasFlag(args, "f", "--force")) return undefined;
      return args.length >= 2 ? "May replace a destination file" : undefined;
    case "make":
    case "gmake":
      if (hasFlag(args, "n", "--dry-run", "--just-print")) return undefined;
      return positionals(args, ["-f", "--file", "-C", "--directory"]).some((target) =>
        /^(?:clean|distclean|realclean|clobber)$/.test(target),
      )
        ? "May remove build files"
        : undefined;
    case "aws":
    case "kubectl":
    case "terraform":
    case "docker":
    case "vercel":
      return deploymentReason(name, args);
    case "mail":
    case "mailx":
      return hasFlag(args, "fH") ? undefined : SENDS_MESSAGE;
    case "osascript":
      return args.includes("-e")
        ? appleScriptReason(args, line.texts)
        : line.appleScriptFromTexts();
    case "cp":
      return hasFlag(args, "f", "--force") ? MAY_OVERWRITE : undefined;
    case "truncate":
      return MAY_OVERWRITE;
    case "rsync":
      if (hasFlag(args, "n", "--dry-run")) return undefined;
      return args.some((arg) => arg.startsWith("--del")) ? DELETES_FILES : MAY_OVERWRITE;
    case "ssh":
    case "scp":
    case "sftp":
      return ANOTHER_COMPUTER;
    case "curl":
      return curlReason(args);
    case "wget":
      return wgetReason(args);
    case "gh":
      return ghReason(args);
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun": {
      const action = positionals(args, PACKAGE_VALUE_OPTIONS)[0];
      return (action === "publish" || action === "unpublish") && !args.includes("--dry-run")
        ? "Publishes a package"
        : undefined;
    }
    case "dd":
      return "Overwrites a disk or file";
    case "kill":
      return args[0] === "-0" || args[0] === "-l" ? undefined : STOPS_PROGRAMS;
    case "pkill":
    case "killall":
      return STOPS_PROGRAMS;
    default:
      return screenUseReason(name, args, line.texts);
  }
}

function joined(reasons: Args): string | undefined {
  return reasons.length > 0 ? reasons.join("; ") : undefined;
}

/** Makes it when it is first asked for, and only then. */
function once<T>(make: () => T): () => T {
  let made: { readonly value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

/** Everything that comes through `source` and was not `seen` yet, but nothing through a `barrier`. */
function follow(
  source: ShellSource,
  seen: Set<ShellSource>,
  barrier: (source: ShellSource) => boolean = () => false,
): readonly ShellSource[] {
  const found: ShellSource[] = [];
  const next = [source];
  for (let one = next.pop(); one; one = next.pop()) {
    if (seen.has(one) || barrier(one)) continue;
    seen.add(one);
    found.push(one);
    for (const part of one.from) if (typeof part !== "string") next.push(part);
  }
  return found;
}

/** `outer` is the line that starts this one, as `bash -c` does. */
function bashReasons(command: string, outer?: Line): Args {
  const depth = (outer?.depth ?? 0) + 1;
  // Each script inside is read once more, but two readings that differ can double at each level.
  const budget = outer?.budget ?? { spare: 40 * command.length };
  budget.spare -= command.length;
  if (depth > MAX_DEPTH || budget.spare < 0) return [UNKNOWN_SCRIPT];
  const inputs = new Map<string, Args>();
  const told = new Set<ShellSource>();
  const toldLoads = new Set<ShellSource>();
  const texts = once(() => shellTexts(command));
  const line: Line = {
    ...{ depth, budget, texts, scripts: [], fills: [], variables: new Map(outer?.variables) },
    isScript: outer?.isScript ?? false,
    input: outer?.input,
    unknownInputReasons: outer?.unknownInputReasons ?? (() => []),
    pythonFromTexts: once(() => pythonReason(command.includes("<<") ? texts() : [])),
    appleScriptFromTexts: once(() => appleScriptReason([], texts)),
    expandsAliases: once(() => texts().includes("expand_aliases")),
    inputReasons: (script) => {
      // Another shell in it would go on reading, so that is unknown.
      const rest = { input: null, unknownInputReasons: () => [] };
      const reasons =
        inputs.get(script) ?? bashReasons(script, { ...line, ...rest, isScript: true });
      inputs.set(script, reasons);
      return reasons;
    },
    sourceReasons: (source) => {
      const given = follow(source, told, ({ isWritten = false }) => isWritten);
      const reasons = given.flatMap(({ from }) =>
        from.flatMap((part) => (typeof part === "string" ? line.inputReasons(part) : [])),
      );
      return [...new Set(reasons)];
    },
    isDownload: (source) => follow(source, toldLoads).some(({ words }) => words && loads(words)),
  };
  const reasons = shellSteps(command).flatMap((step) => {
    if (step.isLabel) return [];
    const { words, scripts, fills, input, source, runsFrom = [] } = step;
    // What the shell around it reads only gets here if nothing on this line comes first.
    const own = { input, unknownInputReasons: () => line.sourceReasons(source) };
    const inLine = { ...line, scripts, fills, ...(input === undefined ? {} : own) };
    // A function can run its own words, as `run() { "$@"; }` does.
    const call = words.findIndex((word) => !isBeforeCommand(word));
    const runs = [...runsFrom].map((from) => words.slice(call + 1 + from));
    return [words, ...runs].flatMap((run) => commandReason(run, inLine)?.split("; ") ?? []);
  });
  return [...new Set(reasons)];
}

/** Recognised risks that need fresh approval, including scripts whose contents are unknown. */
export function everyTimeReasons(command: string): readonly string[] {
  return bashReasons(command).filter((reason) => !ASKED_ONCE.has(reason));
}

/** What a shell command does with the screen by itself, without Freefall, as far as can be told. */
export function shellScreenKind(command: string): "drive" | "capture" | undefined {
  const reasons = bashReasons(command);
  if (reasons.includes(ACTS_IN_APP)) return "drive";
  return reasons.includes(CAPTURES_SCREEN) ? "capture" : undefined;
}

function inputField(input: unknown, field: string): unknown {
  return typeof input === "object" && input !== null
    ? (input as Readonly<Record<string, unknown>>)[field]
    : undefined;
}

function screenReason(step: Step): string | undefined {
  // Its steps have rows and marks of their own.
  if (step.toolName === SCREEN_WORK) return undefined;
  const builtIn = builtInScreenTool(step.toolName);
  if (builtIn !== undefined) {
    const kind = builtInScreenStepKind(builtIn, step.input);
    if (kind !== "act" && kind !== "drive") return undefined;
  }
  const tool = screenToolName(step.toolName);
  if (tool !== undefined && (SCREEN_LOOK_TOOLS.has(tool) || tool === "set_mode")) {
    return undefined;
  }
  const outcome = screenOutcomeOf(step);
  if (outcome === "stopped" || outcome === "practised" || displayOnlyStep(step)) return undefined;
  const ownMode = tool === "run_task" ? inputField(step.input, "mode") : undefined;
  const effect = screenModeEffect(ownMode ?? screenModeOf(step.output));
  // An unclear reply to more than a drawing does not bear out a mode that never acts.
  if (effect === "points" && outcome !== "unclear") return undefined;
  if (effect === "acts") return "Acts in a live app";
  // The mode arrives with the result, so a running step is not marked on a guess.
  return step.status === "running" ? undefined : "May have acted in a live app";
}

/** Why rewinding the thread cannot undo this step, in a few words; undefined for any other step. */
export function undoMarkOf(asked: Step): string | undefined {
  const step = freefallStepOf(asked);
  if (step.status === "error" && wasHeldBack(step.output)) return undefined;
  if (surfaceOf(step.toolName) === "screen") return screenReason(step);
  if (step.toolName !== "bash") return undefined;
  const command = inputField(step.input, "command");
  if (typeof command === "string") {
    return joined(bashReasons(command).filter((reason) => reason !== CAPTURES_SCREEN));
  }
  // Only Pi's reopened nested rows can lack the whole input. Prefer a readable command above.
  if (
    step.input !== undefined ||
    typeof inputField(step, "parentCallId") !== "string" ||
    (step.status !== "success" && step.status !== "error")
  )
    return undefined;
  const saved = inputField(inputField(step.output, "details"), "shellUndoMark");
  return typeof saved === "string" &&
    saved.length <= 1024 &&
    /^[A-Z][A-Za-z0-9 ]*(?:; [A-Z][A-Za-z0-9 ]*)*$/.test(saved)
    ? saved
    : undefined;
}
