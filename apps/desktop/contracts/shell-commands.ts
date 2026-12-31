/** A `\` before a line end is as good as nothing, also inside `<<`. */
const REDIRECT = /&>>?|\d*(?:<(?:\\\n)*<(?:\\\n)*[<-]?|<>|<&|<|>>|>&|>\||>)/y;
const HEREDOC = /^\d*<<-?$/;
const FROM_INPUT = /^0?</;
const HEREDOC_SIGN = /<(?:\\\n)*</;
/** A sum whose end cannot be somewhere else, because of a quote or a comment. */
const PLAIN_SUM = /^[^\n'"`\\]*$/;
/** What can stand before a `[[`. */
const TEST_START = /^(?:(?:if|elif|while|until|then|else|do|time|!|\{) )*\[\[$/;
/** A line of a heredoc. Unless its end word is quoted, a `\` before a line end joins two lines. */
const LINE = /[^\n]*/y;
const JOINED_LINE = /[^\\\n]*(?:\\[^][^\\\n]*)*/y;
/** Line ends after a `\`. Bash drops them before it looks at what they split. */
const JOINS = /(?:\\\n)*/y;
const SUBSTITUTION = /\$(?:\\\n)*\(/y;
const PROCESS = /[<>](?:\\\n)*\(/y;
/** An end word that bash reads in another way than it is written here. */
const UNKNOWN_END_WORD = /`|\$[([]|\$\{(?!\w+\})|\$'[^'\\]*\\/;
/** A redirect after which a command writes to a file, and no longer prints. */
const TO_FILE = /^(?:1?>[>|]?|&>>?)$/;
/** What bash 3 sees when it looks for the end of a bracket. */
const BRACKET_PART = /\\[^]|'[^']*'|"[^"\\]*(?:\\[^][^"\\]*)*"|[[\]}]|[^\\'"[\]}]+/y;
/** Unquoted text that bash turns into other words, or that starts a nested shell. */
const EXPANSION = /[`$()]|\{(?![\w-]{0,999}\}[^\s,'"\\]{0,999}(?:\s|$))|[^\S \t\n]/y;
/** Inside double quotes, a `$` before one of these stands for itself. */
const EXPANSION_IN_QUOTES = /`|\$(?!["\s|)])/y;
/** The words that start a group of commands, each with the one that ends it. */
const GROUP_ENDS: ReadonlyMap<string, string> = new Map([
  ...(["while", "until", "for", "select"] as const).map((word) => [word, "done"] as const),
  ...([
    ["{", "}"],
    ["if", "fi"],
    ["case", "esac"],
  ] as const),
]);
const ENDS_GROUP: ReadonlySet<string> = new Set(GROUP_ENDS.values());
/** After one of these, the next word is still where a command can start. */
const BEFORE_COMMAND = /^(?:[{}!]|if|while|until|then|else|elif|do|done|fi|esac|time|coproc)$/;
/** A value for a variable, `a=1` or `a[$i]+=1`, which can stand before a command. */
export const ASSIGNMENT = /^\w+(?:\[[^=]*\])?\+?=/;
/** What a function got to run: `$1`, `"$@"` or `"${@:2}"`. */
const PARAMETER = /^\$\{?(?:([1-9])|[@*])(?::([1-9]))?\}?$/;
/** Commands that run their words, or a text of which nobody can see which function it calls. */
const RUNS_WORDS = /^(?:sudo|env|command|exec|nohup|nice|timeout|xargs)$/;
const CALLS_UNKNOWN = /^(?:[^/$]*\$[^/]*|eval|source|\.|trap|builtin)$/;
/** Other shells get the functions too, or bash calls one for a command that it does not find. */
const HANDLER = "command_not_found_handle";
const SHARES_FUNCTIONS = /^(?:(?:export|declare|typeset) -\w*f|set -\w*a)/;
/** What follows the `(` of `f()`. */
const NO_COMMANDS = /[ \t\n]*\)/y;
/** What prints the functions that the line defines, and these are read where they stand. */
const PRINTS_FUNCTIONS = /^(?:declare|typeset) -f\b/;
/** What bash puts in the place of a `<(…)`. */
export const PROCESS_FILE = "/dev/fd/63";
/** Stands in a word for what is filled in there and not known. No command line can hold it. */
const FILLED_IN = "\0";
const ANSI_ESCAPE =
  /\\(?:([0-7]{1,3})|x([\dA-Fa-f]{1,2})|u([\dA-Fa-f]{1,4})|U([\dA-Fa-f]{1,8})|c([^])|([^]))/g;
const ANSI_LETTERS: Readonly<Record<string, string>> = {
  ...{ a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" },
  ...{ "\\": "\\", "'": "'", '"': '"', "?": "?" },
};
/** Nobody writes a line nested deeper than this. Deeper text is only searched. */
const MAX_DEPTH = 40;

type Commands = readonly (readonly string[])[];

/** Where text comes from: the redirects of a command, a pipe, a group, or what a command prints. */
export interface ShellSource {
  /** The texts of heredocs and `<<<` that stand here, and the sources that go through here. */
  readonly from: readonly (string | ShellSource)[];
  /** The words of the command that prints it, if one does. */
  readonly words?: readonly string[];
  /** Whether what it prints goes to a file and not on. */
  readonly isWritten?: boolean;
}

/** A simple command, with its own words and its own input. */
export interface ShellStep extends ShellSource {
  readonly words: readonly string[];
  /** The same words for a shell that takes one as a script: `$()` is for what is not known. */
  readonly scripts: readonly string[];
  /** What fills in the word at the same place, if a `$(…)` or `<(…)` does. */
  readonly fills: readonly (ShellSource | undefined)[];
  /** The text it reads; null when that is not known, and undefined when it is given none. */
  readonly input?: string | null;
  /** Where its input can come from. */
  readonly source: ShellSource;
  /** Whether it is no command but a choice of a `case`, `a` in `case $x in a)`, or `f` in `f()`. */
  readonly isLabel?: boolean;
  /** For a function that runs its own words: at which of them the command can start. */
  readonly runsFrom?: ReadonlySet<number>;
}

interface Source extends ShellSource {
  readonly from: (string | Source)[];
  /** Whether a command that reads from here gets something. */
  isFed?: boolean;
  /** Whether it goes on with what the shell itself reads, which this line does not tell. */
  isOpen?: boolean;
  /** Whether `/dev/null` takes the place of all that comes from around it. */
  isClosed?: boolean;
  isWritten?: boolean;
}

interface Step extends Source {
  readonly words: string[];
  scripts: string[];
  readonly fills: (Source | undefined)[];
  /** What fills in the word that is read now. */
  fill?: Source | undefined;
  input?: string | null;
  /** The heredoc its input comes from, unless another redirect follows. */
  heredoc?: Heredoc | undefined;
  readonly source: Source;
  /** What it reads unless a redirect gives it something else. */
  readsFrom: Source;
  /** The group that ended right before it, which its redirects are for. */
  ended?: Group | undefined;
  /** Whether only words such as `then` stand before the word that is read now. */
  isAtStart: boolean;
  /** Which of the words is a `case` or `function` that gets a word of its own. */
  headAt?: number;
  isLabel?: boolean;
  runsFrom?: ReadonlySet<number>;
}

/** All functions of one name: what their calls read and print. */
interface Calls {
  readonly reads: Source;
  readonly prints: Source;
  /** At which words of a call a command starts that the function runs. */
  readonly runsFrom: Set<number>;
  /** How many words it dropped so far. */
  shifted: number;
}

/** Commands that read the same input, and what they print together. */
interface Group {
  readonly reads: Source;
  readonly prints: Source;
  /** The word that ends it, unless a bracket does. */
  readonly end?: string | undefined;
  /** What is read where the group stands. */
  readonly around?: Source;
  /** The function it is in, and whether it is all of it. That only runs when it is called. */
  readonly calls?: Calls | undefined;
  readonly isFunction?: boolean;
}

interface Reading {
  readonly steps: Step[];
  readonly redirectTargets: string[];
  readonly heredocs: string[];
  isPlain: boolean;
  /** Each input with one that it gets something from. */
  readonly inherited: (readonly [inner: Source, outer: Source])[];
  /** What any group is given, for lines of which it is not certain in which group they are. */
  readonly anyGroup: Source;
  readonly functions: Map<string, Calls>;
  /** How many of the steps and redirects stand in the text of a heredoc. */
  inTexts: { readonly steps: number; readonly targets: number };
  /** How many characters may still be read twice, so that no text takes forever. */
  spare: number;
  /** For how many heredocs without an end the rest may still be read as their text. */
  openTexts: number;
}

interface Heredoc {
  /** Undefined when it is not known. */
  readonly endWord: string | undefined;
  readonly isQuoted: boolean;
  readonly dropsTabs: boolean;
  readonly step: Step;
}

/**
 * The simple commands a shell line runs, each as its words without quotes. Commands inside
 * `$(…)`, backticks and `(…)` are included, also those in a heredoc that bash fills in; quoted
 * text, comments, other heredoc text and redirect targets are not commands. Where it is not certain
 * that something is text, it is read as commands too. A best guess: use it to find a command, never
 * to rule one out.
 */
export function shellCommands(source: string): Commands {
  return readShell(source).steps.flatMap(({ words, isLabel }) => (isLabel ? [] : [words]));
}

/** The same commands, each with what it reads, and what only names a choice or a function. */
export function shellSteps(source: string): readonly ShellStep[] {
  return readShell(source).steps;
}

/**
 * The same commands when these are certain to be all that runs, word for word; otherwise
 * undefined. Expansions, globs that could become an option, unclosed quotes, nested shells,
 * background jobs and redirects other than to `/dev/null` are not certain.
 */
export function plainShellCommands(source: string): Commands | undefined {
  const { steps, isPlain } = readShell(source);
  return isPlain ? steps.map(({ words }) => words) : undefined;
}

/** All text a shell line holds, each piece without its quotes: words, redirect targets, heredocs. */
export function shellTexts(source: string): readonly string[] {
  const { steps, redirectTargets, heredocs } = readShell(source);
  return [...steps.flatMap(({ words }) => words), ...redirectTargets, ...heredocs];
}

function newReading(source: string): Reading {
  return {
    steps: [],
    redirectTargets: [],
    heredocs: [],
    isPlain: true,
    inherited: [],
    anyGroup: { from: [] },
    functions: new Map(),
    inTexts: { steps: 0, targets: 0 },
    spare: 20 * source.length,
    openTexts: 3,
  };
}

function newStep(readsFrom: Source, words: string[] = []): Step {
  return {
    ...{ words, scripts: words, fills: [], from: [], source: { from: [] }, readsFrom },
    isAtStart: true,
  };
}

function newCalls(): Calls {
  return { reads: { from: [] }, prints: { from: [] }, runsFrom: new Set(), shifted: 0 };
}

/** For a group in the one that reads `outer`. */
function newInput(found: Reading, outer: Source): Source {
  const inner: Source = { from: [outer] };
  found.inherited.push([inner, outer]);
  return inner;
}

function readShell(source: string): Reading {
  const found = newReading(source);
  const doubtFrom = readInto(found, source);
  // Bash 3, the one on every Mac, sees another end of a `$(…)` with a heredoc in it.
  const isOther = found.heredocs.length > 0 && /[$<>](?:\\\n)*\(|`/.test(source);
  if (doubtFrom !== undefined) {
    found.isPlain = false;
    const rest = source.slice(doubtFrom);
    found.heredocs.push(rest);
    // A group can start on one line and get its input on another, so that counts for all.
    const reads = newInput(found, found.anyGroup);
    reads.isOpen = true;
    for (const line of rest.split("\n")) {
      readInto(found, line, { group: { reads: newInput(found, reads), prints: { from: [] } } });
    }
    for (const words of wordsBetweenSeparators(rest)) found.steps.push(newStep(reads, words));
  }
  passInputs(found);
  if (isOther) {
    const other = newReading(source);
    readInto(other, source, { isBash3: true });
    passInputs(other);
    addNew(found, other);
  }
  return found;
}

/** The word that is run, as a script has it. */
function commandWord({ scripts }: Step): string {
  return scripts.find((word) => !BEFORE_COMMAND.test(word) && !ASSIGNMENT.test(word)) ?? "";
}

/** Links each call of a function with the function. */
function linkCalls({ steps, functions, inherited, anyGroup }: Reading): void {
  if (functions.size === 0) return;
  const any = newCalls();
  for (const { reads, prints } of functions.values()) {
    reads.from.push(any.reads);
    any.prints.from.push(prints);
    inherited.push([reads, any.reads], [anyGroup, reads]);
  }
  const isShared =
    functions.has(HANDLER) || steps.some(({ words }) => SHARES_FUNCTIONS.test(words.join(" ")));
  for (const step of steps) {
    if (step.isLabel) continue;
    const name = commandWord(step);
    const isUnknown = isShared || CALLS_UNKNOWN.test(name);
    const calls = functions.get(name) ?? (isUnknown ? any : undefined);
    if (!calls) continue;
    const { source, input, readsFrom } = step;
    calls.reads.from.push(source);
    if (input === undefined) inherited.push([calls.reads, readsFrom]);
    else if (input !== "") inherited.push([calls.reads, { from: [], isFed: true }]);
    step.from.push(calls.prints);
    step.runsFrom = calls.runsFrom;
  }
}

/** Gives the steps in a group the input that the group gets, which can stand behind them. */
function passInputs(found: Reading): void {
  linkCalls(found);
  const { steps, inherited } = found;
  const inner = new Map<Source, Source[]>();
  for (const [to, from] of inherited) {
    const all = inner.get(from);
    if (all) all.push(to);
    else inner.set(from, [to]);
  }
  for (const key of ["isFed", "isOpen"] as const) {
    const next = [...inner.keys()].filter((source) => source[key]);
    for (let from = next.pop(); from; from = next.pop()) {
      for (const to of inner.get(from) ?? []) {
        if (to[key] || to.isClosed) continue;
        to[key] = true;
        next.push(to);
      }
    }
  }
  for (const step of steps) {
    if (step.input !== undefined) continue;
    if (step.readsFrom.isFed) step.input = null;
    else if (!step.readsFrom.isOpen) step.input = "";
  }
}

/** Adds what only the other reading found. A step in both would make each script on it count twice. */
function addNew(found: Reading, other: Reading): void {
  const keyOf = ({ scripts, input, isLabel }: Step) => JSON.stringify({ scripts, input, isLabel });
  const steps = new Map<string, Step[]>();
  for (const step of [...found.steps].reverse()) {
    const key = keyOf(step);
    const same = steps.get(key);
    if (same) same.push(step);
    else steps.set(key, [step]);
  }
  for (const step of other.steps) {
    // Of commands with the same words, the first here is the first there.
    const alike = steps.get(keyOf(step));
    const same = alike && alike.length > 1 ? alike.pop() : alike?.[0];
    if (!same) {
      found.steps.push(step);
      continue;
    }
    same.source.from.push(step.source);
    same.runsFrom = new Set([...(same.runsFrom ?? []), ...(step.runsFrom ?? [])]);
    step.fills.forEach((fill, at) => fill && (same.fills[at] ??= { from: [] }).from.push(fill));
  }
  for (const key of ["redirectTargets", "heredocs"] as const) {
    const texts = new Set(found[key]);
    for (const text of other[key]) if (!texts.has(text)) found[key].push(text);
  }
}

/** What `$'…'` stands for. */
function unescapeAnsi(text: string): string {
  return text.replace(
    ANSI_ESCAPE,
    (
      all,
      octal?: string,
      x?: string,
      u?: string,
      U?: string,
      control?: string,
      letter?: string,
    ) => {
      if (octal) return String.fromCharCode(parseInt(octal, 8) % 256);
      const code = x ?? u ?? U;
      if (code) return String.fromCodePoint(Math.min(parseInt(code, 16), 0x10ffff));
      if (control) return String.fromCharCode(control.charCodeAt(0) % 32);
      return ANSI_LETTERS[letter ?? ""] ?? all;
    },
  );
}

/** A `$(…)` as bash 3 takes it from the line: without the line ends that a `\` escapes. */
function dropJoins(text: string): string {
  return text.replace(/'[^']*'|\\[^]/g, (part) => (part === "\\\n" ? "" : part));
}

function withoutLineEnds(text: string): string {
  let end = text.length;
  while (text[end - 1] === "\n") end -= 1;
  return text.slice(0, end);
}

/** Every stretch of text that could be a command if none of the quotes counted. */
function wordsBetweenSeparators(text: string): string[][] {
  return text
    .replace(/[\\'"]/g, "")
    .replace(/[<>]+[ \t]*[^\s;|&()<>`]*/g, " ")
    .split(/[\n;|&()`]/)
    .map((part) => part.split(/\s+/).filter(Boolean))
    .filter((words) => words.length > 0);
}

/**
 * Adds what is in `text` to `found`. Returns from where on it is not certain that all commands were
 * found, or undefined when it is.
 */
function readInto(
  found: Reading,
  text: string,
  {
    depth = 0,
    isHeredoc = false,
    isBash3 = false,
    group = { reads: { from: [], isOpen: true }, prints: { from: [] } } as Group,
  } = {},
): number | undefined {
  if (depth > MAX_DEPTH) return 0;
  let out = found;
  let at = 0;
  const hasHeredoc = HEREDOC_SIGN.test(text);
  const noBrackets = () => ({
    closers: [] as string[],
    start: 0,
    heredoc: Infinity,
    isList: false,
    /** Whether a `(…)` in a test is read: `[[ $x =~ (a|b) ]]` holds no commands either. */
    isTest: false,
    /** How many `((…` are open, and the steps in them, which are none if these are sums. */
    sums: 0,
    held: [] as Step[],
  });
  /**
   * The open brackets in which `<<` is no heredoc: `${…}`, `$[…]`, `a[…]` and `((…))`. What closes
   * them, where the first one starts, and the first `<<` in them. A list, `a=(…)`, holds no commands.
   */
  let brackets = noBrackets();
  /** How many double quotes and `<(…)` are open. */
  let commentless = 0;
  /** Whether bash 3 finds no end of a `$(…)`, and refuses the command it stands in. */
  let isRefused = false;
  /** Whether the last `$(…)` or `(…)` that was read has its end. */
  let isClosed = false;
  /** The command that is read now, and the function it is in. */
  let step = newStep(group.reads);
  let calls = group.calls;
  let doubtFrom: number | undefined;

  /** Whether only the end of a `$(…)` is looked for. */
  const isSearching = () => out !== found;

  /** With a quote left open that is from the start, as any quote before it may be misread. */
  const doubt = (from = 0) => {
    doubtFrom = Math.min(from, doubtFrom ?? from);
  };

  const matchHere = (pattern: RegExp, from = at): string | undefined => {
    pattern.lastIndex = from;
    return pattern.exec(text)?.[0];
  };

  /** What bash does after a sign that cannot stand in a list is not certain. */
  const endList = (from: number) => {
    doubt(from);
    brackets.isList = false;
  };

  const addStep = (added: Step) => {
    if (isRefused || brackets.isList || brackets.isTest) return;
    (brackets.sums > 0 ? brackets.held : out.steps).push(added);
  };

  /** The group of a `$(…)` in the word that is read now. */
  const fillingGroup = (): Group => {
    const prints: Source = { from: [] };
    (step.fill ??= { from: [] }).from.push(prints);
    return { reads: newInput(out, step.readsFrom), prints, calls };
  };

  const feed = (reads: Source, source: Source) => {
    reads.isFed = true;
    reads.from.push(source);
  };

  /** Gives a whole group an input. */
  const feedGroup = ({ reads }: Group, source: Source) => {
    feed(reads, source);
    feed(out.anyGroup, source);
  };

  const skipJoins = () => {
    at += (matchHere(JOINS) ?? "").length;
  };

  const openBracket = (closer: string) => {
    if (brackets.closers.length === 0) brackets.start = at;
    brackets.closers.push(closer);
  };

  /** Reads `${…}`, `$[…]` or `a[…]` after its first bracket. */
  const enterBracket = (closer: "}" | "]") => {
    if (!isBash3 || isSearching()) return openBracket(closer);
    // Bash 3 takes the first `}` or the matching `]`, even one in the text of a heredoc.
    const start = at;
    for (let open = 1; open > 0;) {
      const part = matchHere(BRACKET_PART);
      at = part === undefined ? text.length : at + part.length;
      if (part === undefined) return;
      if (part === closer) open -= 1;
      else if (part === "[" && closer === "]") open += 1;
    }
    // After a `:`, so that the name of a variable is no command. A `$(…)` in it still is one.
    readPart(start, `:${dropJoins(text.slice(start, at - 1))}`, fillingGroup());
  };

  const closeBrackets = (count: number) => {
    brackets.closers.length = count;
    if (count === 0) brackets.heredoc = Infinity;
  };

  /** Ends the last bracket that is open. */
  const endBracket = () => {
    const isUncertain = brackets.closers.at(-1)?.endsWith("perhaps") ?? false;
    if (isUncertain && brackets.heredoc < Infinity) doubt(brackets.heredoc);
    closeBrackets(brackets.closers.length - 1);
  };

  const endBrackets = () => {
    if (brackets.closers.length > 0 && hasHeredoc) doubt(brackets.start);
  };

  const readPart = (from: number, part: string, group: Group, isHeredoc = false) => {
    const inDoubt = readInto(out, part, { depth: depth + 1, isHeredoc, isBash3, group });
    if (inDoubt !== undefined) doubt(from);
  };

  const readBackticks = (escapable: RegExp, group: Group) => {
    const start = at;
    let inner = "";
    while (at < text.length && text[at] !== "`") {
      if (text[at] === "\\") {
        if (!escapable.test(text[at + 1] ?? "")) inner += "\\";
        at += 1;
      }
      inner += text[at] ?? "";
      at += 1;
    }
    at += 1;
    readPart(start, isBash3 ? dropJoins(inner) : inner, group);
  };

  /** Reads a `$(…)` or backticks. Gives its text if that is certain: of a `cat` with a heredoc. */
  const readFilledIn = (read: (group: Group) => unknown): string => {
    // What the text of a heredoc fills in for itself does not count.
    const count = () => ({
      steps: out.steps.length - out.inTexts.steps,
      targets: out.redirectTargets.length - out.inTexts.targets,
    });
    const before = count();
    const at = out.steps.length;
    read(fillingGroup());
    const after = count();
    const first = out.steps[at];
    if (!first || after.steps !== before.steps + 1 || after.targets !== before.targets) {
      return FILLED_IN;
    }
    const command = first.words.join(" ");
    if (PRINTS_FUNCTIONS.test(command)) return "";
    return command === "cat" && first.input ? withoutLineEnds(first.input) : FILLED_IN;
  };

  /** Reads what follows a `$(` or `<(`, up to its `)`. Returns whether it is a sum, `$((…))`. */
  const readSubstitution = (group: Group): boolean => {
    const start = at;
    if (isBash3 && !isSearching()) {
      // Bash 3 first looks for the `)`. While it does, it knows no heredoc, and no comment inside
      // double quotes or `<(…)`.
      out = newReading("");
      const isSum = readSubstitution({ reads: { from: [] }, prints: { from: [] } });
      out = found;
      const isWhole = isClosed;
      const part = dropJoins(text.slice(start, at - 1));
      readPart(start, isSum ? `(${part})` : part, group);
      isRefused ||= !isWhole;
      return isSum;
    }
    const outer = brackets;
    brackets = noBrackets();
    const heredocs: Heredoc[] = [];
    skipJoins();
    const isSum = text[at] === "(" && readSum(group, heredocs);
    if (!isSum) readCommands(group, "$(", heredocs);
    endBrackets();
    brackets = outer;
    return isSum;
  };

  /** Reads from the second bracket of `((`. Returns false when it is no sum and the first is open. */
  const readSum = (group: Group, heredocs: Heredoc[]): boolean => {
    const count = brackets.closers.length;
    const held = brackets.held.length;
    brackets.sums += 1;
    const start = at;
    at += 1;
    openBracket("))");
    readCommands(group, "(", heredocs);
    const isSum = text[at] === ")";
    if (isSum) at += 1;
    // `((a) b)` is a subshell in another, and bash can take the text of a heredoc in it from below.
    else if (HEREDOC_SIGN.test(text.slice(start, at))) doubt(start);
    closeBrackets(count);
    brackets.sums -= 1;
    const steps = brackets.held.splice(held);
    if (!isSum || !PLAIN_SUM.test(text.slice(start, at))) steps.forEach(addStep);
    return isSum;
  };

  /** Text in which only `$(…)` and backticks run: in double quotes, or in a heredoc. */
  const readText = (close?: string): string => {
    let value = "";
    if (close) commentless += 1;
    while (at < text.length && text[at] !== close) {
      if (matchHere(EXPANSION_IN_QUOTES)) out.isPlain = false;
      const substitution = matchHere(SUBSTITUTION);
      if (text[at] === "\\") {
        const escaped = text[at + 1] ?? "";
        value += /[$`"\\]/.test(escaped) ? escaped : escaped === "\n" ? "" : `\\${escaped}`;
        at += 2;
      } else if (substitution) {
        at += substitution.length;
        value += readFilledIn(readSubstitution);
      } else if (text[at] === "`") {
        at += 1;
        const escapable = close ? /[$`\\"]/ : /[$`\\]/;
        value += readFilledIn((group) => readBackticks(escapable, group));
      } else {
        value += text[at];
        at += 1;
      }
    }
    if (close) commentless -= 1;
    if (close && at >= text.length) doubt();
    at += 1;
    return value;
  };

  /** Where the text of a heredoc that starts here ends, and where reading goes on. */
  const findEnd = (
    { endWord, isQuoted, dropsTabs }: Heredoc,
    isInSubstitution: boolean,
  ): readonly [number, number] | undefined => {
    if (endWord === undefined || found.spare <= 0) return undefined;
    let almost: readonly [number, number] | undefined;
    for (let from = at; from < text.length;) {
      const line = matchHere(isQuoted ? LINE : JOINED_LINE, from) ?? "";
      const next = from + line.length + 1;
      const joined = isQuoted ? line : line.replaceAll("\\\n", "");
      const bare = dropsTabs ? joined.replace(/^\t+/, "") : joined;
      if (joined === endWord || bare === endWord) return [from, next];
      const indent = line.length - line.trimStart().length;
      const isWhole = line.startsWith(endWord, indent);
      const wordEnd = indent + endWord.length;
      if (isInSubstitution && bare.startsWith(`${endWord})`)) {
        return isWhole ? [from, from + wordEnd] : undefined;
      }
      if (isWhole && /^[ \t]*(?:\)|$)/.test(line.slice(wordEnd))) {
        almost ??= [from, from + wordEnd];
      }
      from = next;
    }
    found.spare -= text.length - at;
    // Then bash takes all the rest for text, so it is safe to go on after an indented end word.
    return isBash3 ? [text.length, text.length] : almost;
  };

  /** Reads what bash fills in in the text of a heredoc, for the command that gets the text. */
  const readBody = (body: string, { isQuoted, step: { source, readsFrom } }: Heredoc) => {
    if (isQuoted) return;
    const { inTexts, steps, redirectTargets } = out;
    const before = { steps: steps.length, targets: redirectTargets.length };
    readPart(at, body, { reads: newInput(out, readsFrom), prints: source }, true);
    out.inTexts = {
      steps: inTexts.steps + steps.length - before.steps,
      targets: inTexts.targets + redirectTargets.length - before.targets,
    };
  };

  /** Passes the texts of the heredocs that the line before this one started. */
  const readHeredocs = (heredocs: Heredoc[], isInSubstitution: boolean) => {
    for (const heredoc of heredocs.splice(0)) {
      const end = findEnd(heredoc, isInSubstitution);
      if (!end) {
        // Bash takes all the rest for its text, with everything that seems to start further down.
        out.openTexts -= 1;
        if (out.openTexts >= 0) readBody(text.slice(at), heredoc);
        return doubt(at);
      }
      const written = text.slice(at, end[0]);
      // Bash joins split lines before it drops the tabs, but in quoted text no line is split.
      const joined = heredoc.isQuoted
        ? written
        : written.replace(/\\[^]/g, (pair) => (pair === "\\\n" ? "" : pair));
      const body = heredoc.dropsTabs ? joined.replace(/(^|\n)\t+/g, "$1") : joined;
      out.heredocs.push(body);
      heredoc.step.source.from.push(body);
      if (heredoc.step.heredoc === heredoc) heredoc.step.input = body;
      readBody(body, heredoc);
      at = end[1];
    }
  };

  /** Reads the commands of a group, up to the `)` that closes `place`, or to the end. */
  const readCommands = (whole: Group, place?: "(" | "$(", heredocs: Heredoc[] = []) => {
    if (depth > MAX_DEPTH) return doubt(at);
    depth += 1;
    const outer = { step, calls };
    calls = whole.calls;
    /** The groups that are open here: the whole, and those between words such as `if` and `fi`. */
    const groups = [whole];
    const group = () => groups.at(-1) ?? whole;
    /** What prints into the next pipe, or for the group. */
    let printed: Source[] = [];
    /** What can be a choice of a `case` so far. Undefined where none can stand. */
    let choices: Step[] | undefined;
    /** The name of a function, when the next group is what it does. */
    let functionName: string | undefined;
    let word: string | undefined;
    let hasGlob = false;
    let redirect = "";
    let targetStart = 0;

    /** Whether the command is so far a `case` and what follows it, `count` words together. */
    const isInCase = (count: number) =>
      step.headAt === step.words.length - count && step.words[step.headAt] === "case";

    const openGroup = (end?: string): Group => {
      if (step.readsFrom.isFed) feed(out.anyGroup, step.readsFrom);
      const prints: Source = { from: [] };
      const place = { prints, end, around: step.readsFrom };
      if (functionName === undefined) {
        return { ...place, reads: newInput(out, step.readsFrom), calls };
      }
      // It does not read what stands here, but what its calls get.
      const own = out.functions.get(functionName) ?? newCalls();
      out.functions.set(functionName, own);
      functionName = undefined;
      own.prints.from.push(prints);
      own.shifted = 0;
      return { ...place, reads: newInput(out, own.reads), calls: own, isFunction: true };
    };

    const endPipe = () => {
      for (const source of printed) group().prints.from.push(source);
      printed = [];
    };

    /** Follows words that start or end a group, where a command can start. */
    const readKeyword = (name: string) => {
      const end = GROUP_ENDS.get(name);
      if (end) {
        const opened = openGroup(end);
        groups.push(opened);
        step.readsFrom = opened.reads;
        ({ calls } = opened);
      } else if (ENDS_GROUP.has(name)) {
        endPipe();
        // With an end that does not fit, it is not clear what the redirects behind it are for.
        step.ended = group().end === name ? groups.pop() : whole;
        step.readsFrom = step.ended?.around ?? group().reads;
        ({ calls } = group());
      }
      if (/^(?:case|function|coproc)$/.test(name)) step.headAt = step.words.length - 1;
      // The shell can write to it at any time.
      if (name === "coproc") step.readsFrom = { from: [], isFed: true };
      if (!end) functionName = undefined;
      step.isAtStart = BEFORE_COMMAND.test(name);
    };

    const endWord = (isWhole = true) => {
      if (word === undefined) return;
      const { headAt = Infinity } = step;
      const isNamed = step.words[headAt] === "coproc" && step.words.length === headAt + 2;
      if (isNamed && !redirect && GROUP_ENDS.has(word)) {
        // `coproc NAME {` starts a group.
        const start = word;
        word = undefined;
        endStep();
        word = start;
      }
      const script = word.replaceAll(FILLED_IN, "$()");
      const bare = word.replaceAll(FILLED_IN, "");
      const { fill } = step;
      if (hasGlob && bare.startsWith("-")) out.isPlain = false;
      if (HEREDOC.test(redirect)) {
        const target = text.slice(targetStart, at).replaceAll("\\\n", "");
        const heredoc = {
          endWord: isWhole && !UNKNOWN_END_WORD.test(target) ? bare : undefined,
          isQuoted: /[\\'"]/.test(target),
          dropsTabs: redirect.endsWith("-"),
          step,
        };
        heredocs.push(heredoc);
        // Null until its text is read, and for good if that has no end.
        if (FROM_INPUT.test(redirect)) Object.assign(step, { input: null, heredoc });
      } else if (redirect) {
        out.redirectTargets.push(bare);
        if (bare !== "/dev/null") out.isPlain = false;
        const isString = redirect.endsWith("<<<");
        if (isString) step.source.from.push(script);
        if (FROM_INPUT.test(redirect)) {
          const isKnown = isString && !word.includes(FILLED_IN);
          const isEmpty = bare === "/dev/null" || (bare === "-" && redirect.endsWith("&"));
          const input = isKnown ? bare : isEmpty ? "" : null;
          Object.assign(step, { input, heredoc: undefined });
          if (fill) step.source.from.push(fill);
        }
        step.isWritten ||= TO_FILE.test(redirect);
      } else {
        if (script !== bare && step.scripts === step.words) step.scripts = [...step.words];
        step.words.push(bare);
        if (step.scripts !== step.words) step.scripts.push(script);
        if (fill) {
          step.fills[step.words.length - 1] = fill;
          step.from.push(fill);
        }
        // Two groups can end in a row, as in `} }`.
        if (step.ended && !step.ended.isFunction) printed.push(step.ended.prints);
        step.ended = undefined;
        // A choice can have any name, and only an `esac` can stand there instead.
        if (choices?.length === 0 && bare === "esac") choices = undefined;
        else if (choices) step.isAtStart = false;
        if (step.isAtStart) readKeyword(bare);
        // In a test, `[[ … ]]`, there is no heredoc either, also not in its `(…)`.
        const isLast = brackets.closers.at(-1)?.startsWith("]]") ?? false;
        if (bare === "]]" && isLast) endBracket();
        else if (bare === "[[" && !isLast) {
          openBracket(TEST_START.test(step.words.slice(0, 9).join(" ")) ? "]]" : "]] perhaps");
        }
      }
      redirect = "";
      word = undefined;
      hasGlob = false;
      step.fill = undefined;
      if (step.words[headAt] === "function" && step.words.length === headAt + 2) {
        endStep();
        functionName = bare;
      } else if (bare === "in" && isInCase(3)) {
        endStep();
        choices = [];
      }
    };

    /** Adds what fills in a word outside quotes. Where bash splits that into words, this does too. */
    const addFilledIn = (value: string) => {
      const parts = value.split(/[ \t\n]+/);
      if (redirect || choices || isInCase(1) || (parts.length > 1 && /^\w+\+?=/.test(word ?? ""))) {
        word = (word ?? "") + value;
        return;
      }
      for (const [index, part] of parts.entries()) {
        if (index > 0) endWord();
        if (part) word = (word ?? "") + part;
      }
    };

    /** Whether nothing of a command was read yet. */
    const isBlank = () =>
      word === undefined &&
      !redirect &&
      step.words.length === 0 &&
      step.input === undefined &&
      !step.ended;

    /** Notes at which of its own words a function runs a command. */
    const noteParameters = () => {
      if (!calls) return;
      const name = commandWord(step);
      if (name === "shift") calls.shifted += Number(step.words[1] ?? 1) || 1;
      const words = RUNS_WORDS.test(name) ? step.scripts : [name];
      for (const script of words) {
        const parameter = PARAMETER.exec(script);
        const at = Number(parameter?.[1] ?? parameter?.[2] ?? 1);
        if (parameter && calls.runsFrom.size < 10) calls.runsFrom.add(calls.shifted + at - 1);
      }
    };

    /** Ends a command, but not the pipe it stands in. The next one reads the same. */
    const endStep = () => {
      endWord();
      redirect = "";
      if (isBlank()) return;
      const { ended, source, words } = step;
      if (choices) {
        if (words.length === 1 && step.input === undefined) choices.push(step);
        else choices = undefined;
      }
      if (step.input === undefined) source.from.push(step.readsFrom);
      // `/dev/null` gives nothing.
      const isGiven = step.input !== undefined && step.input !== "";
      const isExec = words.at(-1) === "exec" && BEFORE_COMMAND.test(words.at(-2) ?? "!");
      if (isGiven && ended) feedGroup(ended, source);
      // Only a group with an end that fits is sure to get nothing else.
      else if (step.input === "" && ended && ended !== whole) ended.reads.isClosed = true;
      else if (isGiven && isExec) {
        // From here on, and in a loop also before it.
        if (groups[1]) feedGroup(groups[1], source);
        groups[0] = { ...whole, reads: newInput(out, groups[0]?.reads ?? whole.reads) };
        feedGroup(groups[0], source);
      }
      step.from.push(source);
      printed.push(step);
      noteParameters();
      if (ended && !ended.isFunction) {
        // What it writes to a file goes no further.
        printed.push(step.isWritten ? { from: [ended.prints], isWritten: true } : ended.prints);
      }
      if (words.length > 0) addStep(step);
      step = newStep(step.readsFrom);
    };

    /** Ends a command and what it prints into: the next one reads that, or what the group reads. */
    const endCommand = (goesIntoPipe = false) => {
      endStep();
      if (goesIntoPipe) {
        step = newStep({ from: printed, isFed: true });
        printed = [];
        return;
      }
      endPipe();
      step = newStep(group().reads);
      if (choices && choices.length > 0) choices = undefined;
    };

    const leave = () => {
      ({ step, calls } = outer);
      depth -= 1;
    };

    step = newStep(whole.reads);
    while (at < text.length) {
      const process = matchHere(PROCESS);
      if (process) {
        out.isPlain = false;
        // An end word right before it is longer than what was read, and a value goes on.
        if (redirect || !ASSIGNMENT.test(word ?? "")) endWord(false);
        at += process.length;
        commentless += 1;
        if (process.startsWith("<")) readSubstitution(fillingGroup());
        else {
          // It gets what the command prints, or the group that ended before it.
          const { from: printing, words, ended } = step;
          const from = [{ from: printing, words }, ...(ended ? [ended.prints] : [])];
          const prints: Source = { from: [] };
          readSubstitution({ reads: { from, isFed: true }, prints, calls });
          printed.push(prints);
        }
        commentless -= 1;
        word = (word ?? "") + PROCESS_FILE;
        continue;
      }
      const isDigitInWord = word !== undefined && /\d/.test(text[at] ?? "");
      const operator = isDigitInWord ? undefined : matchHere(REDIRECT);
      if (operator) {
        if (operator.includes("<")) out.isPlain = false;
        endWord();
        const isInBrackets = brackets.closers.length > 0;
        if (isInBrackets) brackets.heredoc = Math.min(brackets.heredoc, at);
        // Bash refuses it in a list, and goes on with the next line.
        if (brackets.isList) endList(at);
        redirect = isInBrackets || isSearching() ? "<" : operator.replaceAll("\\\n", "");
        at += operator.length;
        targetStart = at;
        continue;
      }
      if (matchHere(EXPANSION)) out.isPlain = false;
      const char = text[at] ?? "";
      at += 1;
      if (char === "\\") {
        if (at === text.length) out.isPlain = false;
        const escaped = text[at] ?? "";
        at += 1;
        if (escaped !== "\n") word = (word ?? "") + escaped;
      } else if (char === "'") {
        const close = text.indexOf("'", at);
        if (close === -1) doubt();
        const end = close === -1 ? text.length : close;
        word = (word ?? "") + text.slice(at, end);
        at = end + 1;
      } else if (char === '"') {
        word = (word ?? "") + readText('"');
      } else if (char === "`") {
        addFilledIn(readFilledIn((group) => readBackticks(/[$`\\]/, group)));
      } else if (char === "$") {
        skipJoins();
        const next = text[at] ?? "";
        if (next === "(") {
          at += 1;
          addFilledIn(readFilledIn(readSubstitution));
        } else if (next === "'") {
          const start = at + 1;
          for (at = start; at < text.length && text[at] !== "'"; at += 1) {
            if (text[at] === "\\") at += 1;
          }
          if (at >= text.length) doubt();
          word = (word ?? "") + unescapeAnsi(text.slice(start, at));
          at += 1;
        } else if (next === "{" || next === "[") {
          const closer = next === "{" ? "}" : "]";
          word = `${word ?? ""}$${next}`;
          at += 1;
          enterBracket(closer);
          if (isBash3 && !isSearching()) word += closer;
        } else if (next !== '"') {
          // `$"…"` is `"…"`, translated.
          word = `${word ?? ""}$`;
        }
      } else if (char === "#" && word === undefined && !(isSearching() && commentless > 0)) {
        const lineEnd = text.indexOf("\n", at);
        at = lineEnd === -1 ? text.length : lineEnd;
      } else if (char === "(") {
        // One before the choices of a `case` starts no group.
        if (choices?.length === 0 && isBlank() && group().end === "esac") continue;
        const isList = /^\w+\+?=$/.test(word ?? "");
        endWord();
        skipJoins();
        // `f()` only names a function, but nothing with more words does.
        const last = step.scripts.at(-1);
        const name = functionName ?? (last && commandWord(step) === last ? last : undefined);
        const canName = name !== undefined && !isList && brackets.closers.length === 0;
        const empty = canName ? matchHere(NO_COMMANDS) : undefined;
        if (empty) {
          functionName = name;
          at += empty.length;
          if (step.words.length > 0) step.isLabel = true;
          endStep();
          continue;
        }
        endStep();
        const around = brackets;
        if (isList) brackets = { ...noBrackets(), isList };
        else if (brackets.closers.at(-1) === "]]") brackets = { ...brackets, isTest: true };
        const inner = openGroup();
        if (text[at] !== "(" || !readSum(inner, heredocs)) readCommands(inner, "(", heredocs);
        brackets = around;
        step.ended = inner;
      } else if (char === ")") {
        endStep();
        if (choices && choices.length > 0) {
          for (const choice of choices) choice.isLabel = true;
          choices = undefined;
          printed = [];
          step = newStep(group().reads);
          // Bash 3 takes it for the end of a `$(…)`.
          if (group().end === "esac" && place !== "$(") continue;
        }
        endCommand();
        if (!place) {
          step.ended = whole;
          continue;
        }
        if (place === "$(" && heredocs.length > 0) doubt(at);
        isClosed = true;
        return leave();
      } else if (/[\n;|&]/.test(char)) {
        if (char !== "\n" && brackets.isList) endList(at);
        endWord();
        const next = char === "\n" ? "" : (text[at] ?? "");
        const isPipe = char === "|" && next !== "|";
        const isChoiceNext = char === ";" && (next === ";" || next === "&");
        // `&&`, `||`, `|&`, `;;` and `;&` are one sign.
        if (next === char || isChoiceNext || (isPipe && next === "&")) at += 1;
        if ((char === "&") !== (next === "&")) out.isPlain = false;
        // A line may end after a pipe, after `case $x` and before a choice.
        if (char !== "\n" || !(isBlank() || isInCase(2))) {
          const isChoice = isPipe && choices !== undefined;
          endStep();
          // The `|` between the choices of a `case` is no pipe.
          if (isChoice && choices) step = newStep(group().reads);
          else endCommand(isPipe);
        }
        if (isChoiceNext) {
          if (text[at] === "&") at += 1;
          choices = [];
        }
        if (char === "\n" && brackets.closers.length === 0) {
          readHeredocs(heredocs, place === "$(");
        }
      } else if (/[ \t]/.test(char) || (/\s/.test(char) && !HEREDOC.test(redirect))) {
        endWord();
      } else {
        const closer = brackets.closers.at(-1);
        if (char === closer || (char === "]" && closer === "] perhaps")) {
          endBracket();
        } else if (char === "{" && closer === "}") {
          openBracket("}");
        } else if (char === "[" && closer?.startsWith("]")) {
          openBracket("]");
        } else if (char === "[" && !hasGlob && /^\w+$/.test(word ?? "")) {
          // An index of a variable, but for certain only where bash expects one.
          if (step.words.length === 0) {
            word = `${word ?? ""}[`;
            enterBracket("]");
            if (isBash3 && !isSearching()) word += "]";
            continue;
          }
          openBracket("] perhaps");
        }
        if (/[*?[]/.test(char)) {
          if (word) hasGlob = true;
          else out.isPlain = false;
        }
        word = (word ?? "") + char;
      }
    }
    endCommand();
    isClosed = false;
    leave();
  };

  if (isHeredoc) {
    readText();
    if (step.fill) group.prints.from.push(step.fill);
  } else readCommands(group);
  endBrackets();
  return doubtFrom;
}
