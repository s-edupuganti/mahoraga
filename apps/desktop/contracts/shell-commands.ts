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
/** What bash 3 sees when it looks for the end of a bracket. */
const BRACKET_PART = /\\[^]|'[^']*'|"[^"\\]*(?:\\[^][^"\\]*)*"|[[\]}]|[^\\'"[\]}]+/y;
/** Unquoted text that bash turns into other words, or that starts a nested shell. */
const EXPANSION = /[`$()]|\{(?![\w-]{0,999}\}[^\s,'"\\]{0,999}(?:\s|$))|[^\S \t\n]/y;
/** Inside double quotes, a `$` before one of these stands for itself. */
const EXPANSION_IN_QUOTES = /`|\$(?!["\s|)])/y;
/** A redirect after one of these is for the whole group, and after `exec` for all that follows. */
const GROUP_END = /^(?:[)}]|done|fi|esac|exec)$/;
const GROUP_START = /^(?:\{|if|while|until|for|select|case)$/;
const ANSI_ESCAPE =
  /\\(?:([0-7]{1,3})|x([\dA-Fa-f]{1,2})|u([\dA-Fa-f]{1,4})|U([\dA-Fa-f]{1,8})|c([^])|([^]))/g;
const ANSI_LETTERS: Readonly<Record<string, string>> = {
  ...{ a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" },
  ...{ "\\": "\\", "'": "'", '"': '"', "?": "?" },
};
/** Nobody writes a line nested deeper than this. Deeper text is only searched. */
const MAX_DEPTH = 40;

type Commands = readonly (readonly string[])[];

/** A simple command, and what it reads itself. */
export interface ShellStep {
  readonly words: readonly string[];
  /** The text of a heredoc or a `<<<`; null when it is not on the line, as the text of a file. */
  readonly input?: string | null;
  /** Whether it stands behind a pipe, and reads what comes through unless it has its own input. */
  readonly isPiped: boolean;
}

export interface ShellLine {
  readonly steps: readonly ShellStep[];
  /** The texts of all heredocs and `<<<`. */
  readonly given: readonly string[];
  /** Whether a whole group on it gets input, which any of the steps may read. */
  readonly isFed: boolean;
}

interface Step {
  readonly words: string[];
  readonly isPiped: boolean;
  input?: string | null;
  /** The heredoc its input comes from, unless another redirect follows. */
  heredoc?: Heredoc | undefined;
}

interface Reading {
  readonly steps: Step[];
  readonly redirectTargets: string[];
  readonly heredocs: string[];
  readonly strings: string[];
  isPlain: boolean;
  isFed: boolean;
  /** How many of the steps stand in the text of a heredoc. */
  stepsInTexts: number;
  /** How many characters may still be read twice, so that no text takes forever. */
  spare: number;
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
  return readShell(source).steps.map(({ words }) => words);
}

/** The same commands, each with what it reads. */
export function readShellLine(source: string): ShellLine {
  const { steps, strings, heredocs, isFed } = readShell(source);
  return { steps, given: [...strings, ...heredocs], isFed };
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
    strings: [],
    isPlain: true,
    isFed: false,
    stepsInTexts: 0,
    spare: 20 * source.length,
  };
}

function readShell(source: string): Reading {
  const found = newReading(source);
  const doubtFrom = readInto(found, source);
  // Bash 3, the one on every Mac, sees another end of a `$(…)` with a heredoc in it.
  if (found.heredocs.length > 0 && /[$<>](?:\\\n)*\(|`/.test(source)) {
    const other = newReading(source);
    readInto(other, source, { isBash3: true });
    addNew(found, other);
  }
  if (doubtFrom !== undefined) {
    found.isPlain = false;
    const rest = source.slice(doubtFrom);
    found.heredocs.push(rest);
    for (const line of rest.split("\n")) readInto(found, line);
    for (const words of wordsBetweenSeparators(rest)) found.steps.push({ words, isPiped: false });
  }
  return found;
}

/** Adds what only the other reading found. A step in both would make each script on it count twice. */
function addNew(found: Reading, other: Reading): void {
  const keyOf = ({ words, input, isPiped }: Step) => JSON.stringify([words, input, isPiped]);
  const steps = new Set(found.steps.map(keyOf));
  for (const step of other.steps) if (!steps.has(keyOf(step))) found.steps.push(step);
  for (const key of ["redirectTargets", "heredocs", "strings"] as const) {
    const texts = new Set(found[key]);
    for (const text of other[key]) if (!texts.has(text)) found[key].push(text);
  }
  found.isFed ||= other.isFed;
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
  { depth = 0, isHeredoc = false, isBash3 = false, isInPipe = false } = {},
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
  /** Whether what is read now stands behind a pipe. */
  let isPiped = isInPipe;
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

  const addStep = (step: Step) => {
    if (isRefused || brackets.isList) return;
    (brackets.sums > 0 ? brackets.held : out.steps).push(step);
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
    readPart(start, `:${dropJoins(text.slice(start, at - 1))}`);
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

  const readPart = (from: number, part: string, isHeredoc = false) => {
    const inDoubt = readInto(out, part, {
      ...{ depth: depth + 1, isHeredoc, isBash3 },
      isInPipe: isPiped,
    });
    if (inDoubt !== undefined) doubt(from);
  };

  const readBackticks = (escapable: RegExp) => {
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
    readPart(start, isBash3 ? dropJoins(inner) : inner);
  };

  /** Reads a `$(…)` or backticks. Gives its text if that is certain: of a `cat` with a heredoc. */
  const readFilledIn = (read: () => unknown): string => {
    const before = { ...out, steps: out.steps.length, targets: out.redirectTargets.length };
    read();
    const step = out.steps[before.steps];
    const added = out.steps.length - before.steps - (out.stepsInTexts - before.stepsInTexts);
    const isOnlyCat =
      added === 1 &&
      out.redirectTargets.length === before.targets &&
      step?.words.join(" ") === "cat";
    return isOnlyCat ? withoutLineEnds(step.input ?? "") : "";
  };

  /** Reads what follows a `$(` or `<(`, up to its `)`. Returns whether it is a sum, `$((…))`. */
  const readSubstitution = (): boolean => {
    const start = at;
    if (isBash3 && !isSearching()) {
      // Bash 3 first looks for the `)`. While it does, it knows no heredoc, and no comment inside
      // double quotes or `<(…)`.
      out = newReading("");
      const isSum = readSubstitution();
      out = found;
      const isWhole = isClosed;
      const part = dropJoins(text.slice(start, at - 1));
      readPart(start, isSum ? `(${part})` : part);
      isRefused ||= !isWhole;
      return isSum;
    }
    const outer = brackets;
    brackets = noBrackets();
    const heredocs: Heredoc[] = [];
    skipJoins();
    const isSum = text[at] === "(" && readSum(heredocs);
    if (!isSum) readCommands("$(", heredocs);
    endBrackets();
    brackets = outer;
    return isSum;
  };

  /** Reads from the second bracket of `((`. Returns false when it is no sum and the first is open. */
  const readSum = (heredocs: Heredoc[]): boolean => {
    const count = brackets.closers.length;
    const held = brackets.held.length;
    brackets.sums += 1;
    const start = at;
    at += 1;
    openBracket("))");
    readCommands("(", heredocs);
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
        value += readFilledIn(() => readBackticks(close ? /[$`\\"]/ : /[$`\\]/));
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

  /** Passes the texts of the heredocs that the line before this one started. */
  const readHeredocs = (heredocs: Heredoc[], isInSubstitution: boolean) => {
    for (const heredoc of heredocs.splice(0)) {
      const end = findEnd(heredoc, isInSubstitution);
      if (!end) return doubt(at);
      const written = text.slice(at, end[0]);
      const body = heredoc.isQuoted
        ? written
        : written.replace(/\\[^]/g, (pair) => (pair === "\\\n" ? "" : pair));
      out.heredocs.push(body);
      if (heredoc.step.heredoc === heredoc) heredoc.step.input = body;
      const steps = out.steps.length;
      if (!heredoc.isQuoted) readPart(at, body, true);
      out.stepsInTexts += out.steps.length - steps;
      at = end[1];
    }
  };

  /** Reads up to the `)` that closes `place`, or to the end. */
  const readCommands = (place?: "(" | "$(", heredocs: Heredoc[] = []) => {
    if (depth > MAX_DEPTH) return doubt(at);
    depth += 1;
    const isInPipe = isPiped;
    let step: Step = { words: [], isPiped };
    let word: string | undefined;
    let hasGlob = false;
    let redirect = "";
    let targetStart = 0;
    const endWord = (isWhole = true) => {
      if (word === undefined) return;
      if (hasGlob && word.startsWith("-")) out.isPlain = false;
      if (HEREDOC.test(redirect)) {
        const target = text.slice(targetStart, at).replaceAll("\\\n", "");
        const heredoc = {
          endWord: isWhole && !UNKNOWN_END_WORD.test(target) ? word : undefined,
          isQuoted: /[\\'"]/.test(target),
          dropsTabs: redirect.endsWith("-"),
          step,
        };
        heredocs.push(heredoc);
        // Null until its text is read, and for good if that has no end.
        if (FROM_INPUT.test(redirect)) Object.assign(step, { input: null, heredoc });
      } else if (redirect) {
        out.redirectTargets.push(word);
        if (word !== "/dev/null") out.isPlain = false;
        const isString = redirect.endsWith("<<<");
        if (isString) out.strings.push(word);
        const unquoted = text.slice(targetStart, at).replace(/'[^']*'/g, "");
        const isKnown = isString && !/`|\$\(/.test(unquoted);
        const input = isKnown ? word : word === "/dev/null" ? "" : null;
        if (FROM_INPUT.test(redirect)) Object.assign(step, { input, heredoc: undefined });
      } else {
        step.words.push(word);
        // In a test, `[[ … ]]`, there is no heredoc either, also not in its `(…)`.
        const isLast = brackets.closers.at(-1)?.startsWith("]]") ?? false;
        if (word === "]]" && isLast) endBracket();
        else if (word === "[[" && !isLast) {
          openBracket(TEST_START.test(step.words.slice(0, 9).join(" ")) ? "]]" : "]] perhaps");
        }
      }
      redirect = "";
      word = undefined;
      hasGlob = false;
    };
    const endCommand = (goesIntoPipe = false) => {
      endWord();
      redirect = "";
      const [name = ")"] = step.words;
      if (step.input !== undefined && GROUP_END.test(name)) out.isFed = true;
      if (step.isPiped && GROUP_START.test(name)) out.isFed = true;
      if (step.words.length > 0) addStep(step);
      isPiped = goesIntoPipe || isInPipe;
      step = { words: [], isPiped };
    };

    while (at < text.length) {
      const process = matchHere(PROCESS);
      if (process) {
        out.isPlain = false;
        // An end word right before it is longer than what was read.
        endWord(false);
        if (process.startsWith("<")) step.input ??= null;
        endCommand(step.isPiped);
        const wasPiped = isPiped;
        isPiped ||= process.startsWith(">");
        at += process.length;
        commentless += 1;
        readSubstitution();
        commentless -= 1;
        isPiped = wasPiped;
        continue;
      }
      const isDigitInWord = word !== undefined && /\d/.test(text[at] ?? "");
      const operator = isDigitInWord ? undefined : matchHere(REDIRECT);
      if (operator) {
        if (operator.includes("<")) out.isPlain = false;
        endWord();
        const isInBrackets = brackets.closers.length > 0 || brackets.isList;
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
        word = (word ?? "") + readFilledIn(() => readBackticks(/[$`\\]/));
      } else if (char === "$") {
        skipJoins();
        const next = text[at] ?? "";
        if (next === "(") {
          at += 1;
          word = (word ?? "") + readFilledIn(readSubstitution);
        } else if (next === "'") {
          const start = at + 1;
          for (at = start; at < text.length && text[at] !== "'"; at += 1) {
            if (text[at] === "\\") at += 1;
          }
          if (at >= text.length) doubt();
          word = (word ?? "") + unescapeAnsi(text.slice(start, at));
          at += 1;
        } else if (next === "{" || next === "[") {
          word = `${word ?? ""}$${next}`;
          at += 1;
          enterBracket(next === "{" ? "}" : "]");
        } else if (next !== '"') {
          // `$"…"` is `"…"`, translated.
          word = `${word ?? ""}$`;
        }
      } else if (char === "#" && word === undefined && !(isSearching() && commentless > 0)) {
        const lineEnd = text.indexOf("\n", at);
        at = lineEnd === -1 ? text.length : lineEnd;
      } else if (char === "(") {
        const outer = brackets;
        const isList = /^\w+\+?=$/.test(word ?? "");
        endCommand(step.isPiped);
        if (isList) brackets = { ...noBrackets(), isList };
        skipJoins();
        if (text[at] !== "(" || !readSum(heredocs)) readCommands("(", heredocs);
        brackets = outer;
      } else if (char === ")") {
        endCommand();
        if (!place) continue;
        if (place === "$(" && heredocs.length > 0) doubt(at);
        isPiped = isInPipe;
        isClosed = true;
        depth -= 1;
        return;
      } else if (/[\n;|&]/.test(char)) {
        if (char === "&" && text[at] === "&") at += 1;
        else if (char === "&") out.isPlain = false;
        if (char !== "\n" && brackets.isList) endList(at);
        const isPipe = char === "|" && text[at] !== "|" && text[at - 2] !== "|";
        // `|&` is one sign, and a line may end after a pipe.
        if (isPipe && text[at] === "&") {
          at += 1;
          out.isPlain = false;
        }
        const goesOn = char === "\n" && word === undefined && step.words.length === 0;
        endCommand(isPipe || (goesOn && step.isPiped));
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
          if (step.words.length === 0) enterBracket("]");
          else openBracket("] perhaps");
        }
        if (/[*?[]/.test(char)) {
          if (word) hasGlob = true;
          else out.isPlain = false;
        }
        word = (word ?? "") + char;
      }
    }
    endCommand();
    isPiped = isInPipe;
    isClosed = false;
    depth -= 1;
  };

  if (isHeredoc) readText();
  else readCommands();
  endBrackets();
  return doubtFrom;
}
