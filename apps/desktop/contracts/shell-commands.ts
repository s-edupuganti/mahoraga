const HEREDOC =
  /(?<!<)<<-?[ \t]*(["']?)\\?([\w.-]+)\1([^\n]*)\n((?:[\s\S]*?\n)?)[ \t]*\2(?=[ \t]*(?:\n|\)|$))/g;
const REDIRECT = /&>>?|\d*(?:<<<|<<-?|<>|<&|<|>>|>&|>\||>)/y;
/** Unquoted text that bash turns into other words, or that starts a nested shell. */
const EXPANSION = /[`$()]|\{(?![\w-]*\}[^\s,'"\\]*(?:\s|$))|[^\S \t\n]/y;
/** Inside double quotes, a `$` before one of these stands for itself. */
const EXPANSION_IN_QUOTES = /`|\$(?!["\s|)])/y;

type Commands = readonly (readonly string[])[];

/**
 * The simple commands a shell line runs, each as its words without quotes. Commands inside
 * `$(…)`, backticks and `(…)` are included; quoted text, comments, heredoc bodies and redirect
 * targets are not commands. A best guess: use it to find a command, never to rule one out.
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
  const { commands, redirectTargets } = readShell(source);
  const heredocs = [...source.matchAll(HEREDOC)].map((match) => match[4] ?? "");
  return [...commands.flat(), ...redirectTargets, ...heredocs];
}

function readShell(source: string): {
  readonly commands: Commands;
  readonly redirectTargets: readonly string[];
  readonly isPlain: boolean;
} {
  const text = source.replace(HEREDOC, "$3");
  const commands: (readonly string[])[] = [];
  const redirectTargets: string[] = [];
  let isPlain = text === source;
  let at = 0;

  const matchHere = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    return pattern.exec(text)?.[0];
  };

  const readBackticks = () => {
    let inner = "";
    while (at < text.length && text[at] !== "`") {
      if (text[at] === "\\") at += 1;
      inner += text[at] ?? "";
      at += 1;
    }
    at += 1;
    commands.push(...shellCommands(inner));
  };

  const readDoubleQuotes = (): string => {
    let value = "";
    while (at < text.length && text[at] !== '"') {
      if (matchHere(EXPANSION_IN_QUOTES)) isPlain = false;
      if (text[at] === "\\") {
        const escaped = text[at + 1] ?? "";
        value += /[$`"\\]/.test(escaped) ? escaped : escaped === "\n" ? "" : `\\${escaped}`;
        at += 2;
      } else if (text.startsWith("$(", at)) {
        at += 2;
        readCommands(true);
      } else if (text[at] === "`") {
        at += 1;
        readBackticks();
      } else {
        value += text[at];
        at += 1;
      }
    }
    if (at >= text.length) isPlain = false;
    at += 1;
    return value;
  };

  const readCommands = (nested: boolean) => {
    let words: string[] = [];
    let word: string | undefined;
    let isRedirectTarget = false;
    const endWord = () => {
      if (word === undefined) return;
      (isRedirectTarget ? redirectTargets : words).push(word);
      if (isRedirectTarget && word !== "/dev/null") isPlain = false;
      isRedirectTarget = false;
      word = undefined;
    };
    const endCommand = () => {
      endWord();
      isRedirectTarget = false;
      if (words.length > 0) commands.push(words);
      words = [];
    };

    while (at < text.length) {
      const redirect = matchHere(REDIRECT);
      if (redirect && (word === undefined || !/^\d/.test(redirect))) {
        if (redirect.includes("<")) isPlain = false;
        endWord();
        isRedirectTarget = true;
        at += redirect.length;
        continue;
      }
      if (matchHere(EXPANSION)) isPlain = false;
      const char = text[at] ?? "";
      at += 1;
      if (char === "\\") {
        if (at === text.length) isPlain = false;
        const escaped = text[at] ?? "";
        at += 1;
        if (escaped !== "\n") word = (word ?? "") + escaped;
      } else if (char === "'") {
        const close = text.indexOf("'", at);
        if (close === -1) isPlain = false;
        const end = close === -1 ? text.length : close;
        word = (word ?? "") + text.slice(at, end);
        at = end + 1;
      } else if (char === '"') {
        word = (word ?? "") + readDoubleQuotes();
      } else if (char === "`") {
        word ??= "";
        readBackticks();
      } else if (char === "$" && text[at] === "(") {
        word ??= "";
        at += 1;
        readCommands(true);
      } else if (char === "#" && word === undefined) {
        const lineEnd = text.indexOf("\n", at);
        at = lineEnd === -1 ? text.length : lineEnd;
      } else if (char === "(") {
        endCommand();
        readCommands(true);
      } else if (char === ")") {
        endCommand();
        if (nested) return;
      } else if (/[\n;|&]/.test(char)) {
        if (char === "&" && text[at] === "&") at += 1;
        else if (char === "&") isPlain = false;
        endCommand();
      } else if (/\s/.test(char)) {
        endWord();
      } else {
        if (/[*?[]/.test(char) && (!word || word.startsWith("-"))) isPlain = false;
        word = (word ?? "") + char;
      }
    }
    endCommand();
  };

  while (at < text.length) readCommands(false);
  return { commands, redirectTargets, isPlain };
}
