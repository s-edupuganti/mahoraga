/** A `\` before a line end is as good as nothing, also inside `<<`. */
const REDIRECT = /&>>?|\d*(?:<(?:\\\n)*<(?:\\\n)*[<-]?|<>|<&|<|>>|>&|>\||>)/y;
const HEREDOC = /^\d*<<-?$/;
const HEREDOC_SIGN = /<(?:\\\n)*</;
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
/** Nobody writes a line nested deeper than this. Deeper text is only searched. */
const MAX_DEPTH = 40;

type Commands = readonly (readonly string[])[];

interface Reading {
  readonly commands: (readonly string[])[];
  readonly redirectTargets: string[];
  readonly heredocs: string[];
  isPlain: boolean;
  /** How many characters may still be read twice, so that no text takes forever. */
  spare: number;
}

interface Heredoc {
  /** Undefined when it is not known. */
  readonly endWord: string | undefined;
  readonly isQuoted: boolean;
  readonly dropsTabs: boolean;
}

/**
 * The simple commands a shell line runs, each as its words without quotes. Commands inside
 * `$(…)`, backticks and `(…)` are included, also those in a heredoc that bash fills in; quoted
 * text, comments, other heredoc text and redirect targets are not commands. Where it is not certain
 * that something is text, it is read as commands too. A best guess: use it to find a command, never
 * to rule one out.
 */
export function shellCommands(source: string): Commands {
  return readShell(source).commands;
}

/**
 * The same commands when these are certain to be all that runs, word for word; otherwise
 * undefined. Expansions, globs that could become an option, unclosed quotes, nested shells,
 * background jobs and redirects other than to `/dev/null` are not certain.
 */
export function plainShellCommands(source: string): Commands | undefined {
  const { commands, isPlain } = readShell(source);
  return isPlain ? commands : undefined;
}

/** All text a shell line holds, each piece without its quotes: words, redirect targets, heredocs. */
export function shellTexts(source: string): readonly string[] {
  const { commands, redirectTargets, heredocs } = readShell(source);
  return [...commands.flat(), ...redirectTargets, ...heredocs];
}

function newReading(source: string): Reading {
  return {
    commands: [],
    redirectTargets: [],
    heredocs: [],
    isPlain: true,
    spare: 20 * source.length,
  };
}

function readShell(source: string): Reading {
  const found = newReading(source);
  const doubtFrom = readInto(found, source);
  // Bash 3, the one on every Mac, sees another end of a `$(…)` with a heredoc in it.
  if (found.heredocs.length > 0 && /[$<>](?:\\\n)*\(/.test(source)) {
    readInto(found, source, { isBash3: true });
  }
  if (doubtFrom !== undefined) {
    found.isPlain = false;
    const rest = source.slice(doubtFrom);
    found.heredocs.push(rest);
    for (const line of rest.split("\n")) readInto(found, line);
    for (const words of wordsBetweenSeparators(rest)) found.commands.push(words);
  }
  return found;
}

/** Every stretch of text that could be a command if none of the quotes counted. */
function wordsBetweenSeparators(text: string): Commands {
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
  { depth = 0, isHeredoc = false, isBash3 = false } = {},
): number | undefined {
  if (depth > MAX_DEPTH) return 0;
  let out = found;
  let at = 0;
  const hasHeredoc = HEREDOC_SIGN.test(text);
  const noBrackets = () => ({ closers: [] as string[], start: 0, heredoc: Infinity });
  /**
   * The open brackets in which `<<` is no heredoc: `${…}`, `$[…]`, `a[…]` and `((…))`. What closes
   * them, where the first one starts, and the first `<<` in them.
   */
  let brackets = noBrackets();
  /** How many double quotes and `<(…)` are open. */
  let commentless = 0;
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
    readPart(start, `:${text.slice(start, at - 1)}`);
  };

  const closeBrackets = (count: number) => {
    brackets.closers.length = count;
    if (count === 0) brackets.heredoc = Infinity;
  };

  const endBrackets = () => {
    if (brackets.closers.length > 0 && hasHeredoc) doubt(brackets.start);
  };

  const readPart = (from: number, part: string, isHeredoc = false) => {
    const inDoubt = readInto(out, part, { depth: depth + 1, isHeredoc, isBash3 });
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
    readPart(start, inner);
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
      const part = text.slice(start, at - 1);
      readPart(start, isSum ? `(${part})` : part);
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
    const start = at;
    at += 1;
    openBracket("))");
    readCommands("(", heredocs);
    const isSum = text[at] === ")";
    if (isSum) at += 1;
    // `((a) b)` is a subshell in another, and bash can take the text of a heredoc in it from below.
    else if (HEREDOC_SIGN.test(text.slice(start, at))) doubt(start);
    closeBrackets(count);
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
        readSubstitution();
      } else if (text[at] === "`") {
        at += 1;
        readBackticks(close ? /[$`\\"]/ : /[$`\\]/);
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
      if (!heredoc.isQuoted) readPart(at, body, true);
      at = end[1];
    }
  };

  /** Reads up to the `)` that closes `place`, or to the end. */
  const readCommands = (place?: "(" | "$(", heredocs: Heredoc[] = []) => {
    if (depth > MAX_DEPTH) return doubt(at);
    depth += 1;
    let words: string[] = [];
    let word: string | undefined;
    let hasGlob = false;
    let redirect = "";
    let targetStart = 0;
    const endWord = (isWhole = true) => {
      if (word === undefined) return;
      if (hasGlob && word.startsWith("-")) out.isPlain = false;
      if (HEREDOC.test(redirect)) {
        const target = text.slice(targetStart, at).replaceAll("\\\n", "");
        heredocs.push({
          endWord: isWhole && !UNKNOWN_END_WORD.test(target) ? word : undefined,
          isQuoted: /[\\'"]/.test(target),
          dropsTabs: redirect.endsWith("-"),
        });
      } else if (redirect) {
        out.redirectTargets.push(word);
        if (word !== "/dev/null") out.isPlain = false;
      } else {
        words.push(word);
      }
      redirect = "";
      word = undefined;
      hasGlob = false;
    };
    const endCommand = () => {
      endWord();
      redirect = "";
      if (words.length > 0) out.commands.push(words);
      words = [];
    };

    while (at < text.length) {
      const process = matchHere(PROCESS);
      if (process) {
        out.isPlain = false;
        // An end word right before it is longer than what was read.
        endWord(false);
        endCommand();
        at += process.length;
        commentless += 1;
        readSubstitution();
        commentless -= 1;
        continue;
      }
      const isDigitInWord = word !== undefined && /\d/.test(text[at] ?? "");
      const operator = isDigitInWord ? undefined : matchHere(REDIRECT);
      if (operator) {
        if (operator.includes("<")) out.isPlain = false;
        endWord();
        const isInBrackets = brackets.closers.length > 0;
        if (isInBrackets) brackets.heredoc = Math.min(brackets.heredoc, at);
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
        word ??= "";
        readBackticks(/[$`\\]/);
      } else if (char === "$") {
        skipJoins();
        const next = text[at] ?? "";
        if (next === "(") {
          word ??= "";
          at += 1;
          readSubstitution();
        } else if (next === "'") {
          const start = at + 1;
          for (at = start; at < text.length && text[at] !== "'"; at += 1) {
            if (text[at] === "\\") at += 1;
          }
          if (at >= text.length) doubt();
          word = (word ?? "") + text.slice(start, at);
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
        endCommand();
        skipJoins();
        if (text[at] !== "(" || !readSum(heredocs)) readCommands("(", heredocs);
      } else if (char === ")") {
        endCommand();
        if (!place) continue;
        if (place === "$(" && heredocs.length > 0) doubt(at);
        depth -= 1;
        return;
      } else if (/[\n;|&]/.test(char)) {
        if (char === "&" && text[at] === "&") at += 1;
        else if (char === "&") out.isPlain = false;
        endCommand();
        if (char === "\n" && brackets.closers.length === 0) {
          readHeredocs(heredocs, place === "$(");
        }
      } else if (/[ \t]/.test(char) || (/\s/.test(char) && !HEREDOC.test(redirect))) {
        endWord();
      } else {
        const closer = brackets.closers.at(-1);
        if (char === closer || (char === "]" && closer === "] perhaps")) {
          if (char !== closer && brackets.heredoc < Infinity) doubt(brackets.heredoc);
          closeBrackets(brackets.closers.length - 1);
        } else if (char === "{" && closer === "}") {
          openBracket("}");
        } else if (char === "[" && closer?.startsWith("]")) {
          openBracket("]");
        } else if (char === "[" && !hasGlob && /^\w+$/.test(word ?? "")) {
          // An index of a variable, but for certain only where bash expects one.
          if (words.length === 0) enterBracket("]");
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
    depth -= 1;
  };

  if (isHeredoc) readText();
  else readCommands();
  endBrackets();
  return doubtFrom;
}
