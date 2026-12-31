import { wasHeldBack } from "./held-step";
import { displayOnlyStep, freefallStepOf, screenOutcomeOf } from "./screen-outcome";
import {
  SCREEN_LOOK_TOOLS,
  SCREEN_WORK,
  screenModeEffect,
  screenModeOf,
  screenToolName,
} from "./screen-tools";
import { readShellLine, shellTexts, type ShellStep } from "./shell-commands";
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

const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "{", "!"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const STANDARD_INPUT = /^\/dev\/(?:stdin|fd\/0)$/;
/** A script of which nothing is on the line: `"$(cat steps)"`, `$STEPS`, or the `{}` of `xargs`. */
const FILLED_IN = /^\s*"?(?:\$(?:\w+|[@*]|\{[^}]*\})|\{\})?"?\s*$/;
/**
 * `bash|zsh)` in a `case` reads like two commands and is none. It can have quotes in it, and a
 * comment before it.
 */
const CASE_CHOICE =
  /(?:\bcase\s[^\n;]{0,200}?\sin|;[;&]&?)(?:\s|#[^\n]*\n)*\(?(?:[^\s'"`\\$();&|<>#]|'[^'\n]*'|"[^"\n]*")+(?:\s*\|\s*(?:[^\s'"`\\$();&|<>#]|'[^'\n]*'|"[^"\n]*")+)*\s*\)/g;
/** Nobody nests shells deeper than this. */
const MAX_DEPTH = 20;

/** A shell line, and what the command in question can read there. */
interface Line {
  readonly text: string;
  readonly depth: number;
  /** What the command reads itself, or what the shell around it reads. */
  readonly input: ShellStep["input"];
  /** Whether it can get other input. Pi itself gives a line none. */
  readonly isFed: boolean;
  /** Whether a shell reads all of this as its input. A command that is filled in there is unknown. */
  readonly isInput: boolean;
  /** Whether it has `eval "$(curl …)"` or `source <(curl …)`. */
  readonly runsDownload: boolean;
  /** What the texts of all heredocs and `<<<` on it do, when a shell runs them. */
  readonly givenReasons: () => Args;
  /** How many characters of scripts in scripts may still be read. What is beyond is unknown. */
  readonly budget: { spare: number };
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

function wrappedReason(name: string, args: Args, line: Line): string | undefined {
  if (name === "command" && hasFlag(args, "vV")) return undefined;
  const rest = skipOptions(args, WRAPPERS[name] ?? []);
  const isShell = name === "sudo" && rest.length === 0 && hasFlag(args, "si", "--shell", "--login");
  const inner = { ...line, depth: line.depth + 1 };
  if (name === "xargs") {
    // What it reads becomes words of the command, so a shell in it gets scripts of any name.
    const filled = args.find((arg) => /^-I./.test(arg))?.slice(2) ?? optionValue(args, "-I", "-J");
    const words = rest.map((word) => (word === filled ? "{}" : word));
    return commandReason(words, { ...inner, input: null });
  }
  const reason = isShell
    ? shellReason([], line)
    : commandReason(name === "timeout" ? rest.slice(1) : rest, inner);
  return reason ?? (name === "sudo" ? AS_ADMINISTRATOR : undefined);
}

function screenUseReason(name: string, args: Args, line: Line): string | undefined {
  const use = commandScreenUse(name, args, () => shellTexts(line.text));
  return use && (use === "acts" ? ACTS_IN_APP : CAPTURES_SCREEN);
}

function shellReason(args: Args, line: Line): string | undefined {
  // Options after the script belong to it. Never read or run the file to decide whether to ask.
  let hasCommands = false;
  let readsInput = false;
  let syntaxOnly = false;
  let at = 0;
  for (; /^[-+]./.test(args[at] ?? "") && args[at] !== "--"; at++) {
    const option = args[at] ?? "";
    if (option === "--version" || option === "--help") return undefined;
    if (option.startsWith("--")) {
      if (option === "--noexec") syntaxOnly = true;
      if (option === "--rcfile" || option === "--init-file") at++;
      continue;
    }
    if (option.includes("n")) syntaxOnly = option.startsWith("-");
    hasCommands ||= /^-.*c/.test(option);
    readsInput ||= /^-.*s/.test(option);
    // Each `o` takes the name of an option from the words that follow.
    at += option.replace(/[^oO]/g, "").length;
  }
  if (args[at] === "-" || args[at] === "--") at++;
  const script = args[at];
  // A script that can be read is checked, whatever other options say.
  if (hasCommands && !FILLED_IN.test(script ?? "")) return joined(bashReasons(script ?? "", line));
  if (syntaxOnly) return undefined;
  if (hasCommands) return UNKNOWN_SCRIPT;
  if (!readsInput && script !== undefined && !STANDARD_INPUT.test(script)) return UNKNOWN_SCRIPT;
  return joined(inputReasons(line));
}

/** What a shell does that takes its commands from its input. */
function inputReasons(line: Line): Args {
  const { input, isFed, givenReasons } = line;
  if (typeof input === "string") return bashReasons(input, asInput(line));
  if (input === undefined && !isFed) return [];
  // It comes from somewhere else, which can also be one of the texts on the line.
  return [...givenReasons(), UNKNOWN_SCRIPT];
}

/** For a script that a shell reads. Another shell in it would go on reading, so that is unknown. */
function asInput(line: Line): Line {
  return { ...line, input: null, isInput: true };
}

function pythonReason(args: Args, { text: line }: Line): string | undefined {
  const inline = optionValue(args, "-c");
  const scripts = inline === undefined && line.includes("<<") ? shellTexts(line) : [inline ?? ""];
  return scripts.some((text) => /\b(?:rmtree|unlink|remove|rmdir|removedirs)\s*\(/.test(text))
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

/** `line` is the whole shell line the command is in. */
function commandReason(words: Args, line: Line): string | undefined {
  const start = words.findIndex((word) => !SHELL_KEYWORDS.has(word) && !/^\w+\+?=/.test(word));
  if (start === -1) return undefined;
  if (line.depth > MAX_DEPTH) return UNKNOWN_SCRIPT;
  const name = (words[start] ?? "").replace(/^.*\//, "");
  if (line.isInput && /^(?:\$|$)/.test(name)) return UNKNOWN_SCRIPT;
  const args = words.slice(start + 1);
  if (Object.hasOwn(WRAPPERS, name)) return wrappedReason(name, args, line);
  if (SHELLS.has(name)) return shellReason(args, line);
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(name)) return pythonReason(args, line);
  if (name === "mkfs" || name.startsWith("mkfs.")) return "Overwrites a disk or file";
  switch (name) {
    case "rm":
    case "rmdir":
    case "unlink":
    case "shred":
      return DELETES_FILES;
    case "eval": {
      const script = args.join(" ");
      if (line.isInput && script.trim() && FILLED_IN.test(script)) return UNKNOWN_SCRIPT;
      if (script.trim()) return joined(bashReasons(script, line));
      // `eval "$(…)"` and `source <(…)` set up many tools, so only a download is judged.
      return line.runsDownload ? UNKNOWN_SCRIPT : undefined;
    }
    case "source":
    case ".":
      if (args[0] === undefined) return line.runsDownload ? UNKNOWN_SCRIPT : undefined;
      return STANDARD_INPUT.test(args[0]) ? shellReason([], line) : undefined;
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
    case "osascript": {
      const use = screenUseReason(name, args, line);
      const scripts = args.includes("-e")
        ? args.filter((_, i) => args[i - 1] === "-e")
        : shellTexts(line.text);
      return scripts.some((text) => /(?:^\s*|\b(?:to|then)\s+|\.)send\b/im.test(text))
        ? joined(use ? [use, SENDS_MESSAGE] : [SENDS_MESSAGE])
        : use;
    }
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
      return screenUseReason(name, args, line);
  }
}

function joined(reasons: Args): string | undefined {
  return reasons.length > 0 ? reasons.join("; ") : undefined;
}

/** `outer` is the line that starts this one, as `bash -c` does. */
function bashReasons(command: string, outer?: Line): Args {
  const depth = (outer?.depth ?? 0) + 1;
  // Each script inside is read once more, but two readings that differ can double at each level.
  const budget = outer?.budget ?? { spare: 40 * command.length };
  budget.spare -= command.length;
  if (depth > MAX_DEPTH || budget.spare < 0) return [UNKNOWN_SCRIPT];
  const text = command.replace(CASE_CHOICE, (choice) => choice.replace(/\b(?:ba|z|da)?sh\b/g, "*"));
  const { steps, given, isFed } = readShellLine(text);
  let ofGiven: Args | undefined;
  const line: Line = {
    text,
    depth,
    budget,
    input: outer?.input,
    isFed: isFed || (outer?.isFed ?? false),
    isInput: outer?.isInput ?? false,
    runsDownload:
      /(?:\beval[\s\\]+"?(?:\$\(|`)|(?:\bsource|\.)[\s\\]+<\()[\s\\]*(?:[\w./]*\/)?(?:curl|wget)\b/.test(
        text,
      ),
    givenReasons: () => (ofGiven ??= given.flatMap((part) => bashReasons(part, asInput(line)))),
  };
  const reasons = steps.flatMap(({ words, input, isPiped }) => {
    // What the shell around it reads only gets here if nothing on this line comes first.
    const isOwn = input !== undefined || isPiped || isFed;
    const step = { ...line, isFed: line.isFed || isPiped, input: isOwn ? input : line.input };
    return commandReason(words, step)?.split("; ") ?? [];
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
