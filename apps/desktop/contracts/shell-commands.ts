const HEREDOC =
  /(?<!<)<<-?[ \t]*(["']?)\\?([\w.-]+)\1([^\n]*)\n(?:[\s\S]*?\n)?[ \t]*\2(?=[ \t]*(?:\n|\)|$))/g;
const REDIRECT = /(?:&>>?|<<<|<<-?|<>|<&|<|>>|>&|>\||>)/y;

/**
 * The simple commands a shell line runs, each as its words without quotes. Commands inside
 * `$(…)`, backticks and `(…)` are included; quoted text, comments, heredoc bodies and redirect
 * targets are not commands.
 */
export function shellCommands(source: string): readonly (readonly string[])[] {
  const text = source.replace(HEREDOC, "$3");
  const commands: (readonly string[])[] = [];
  let at = 0;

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
      if (text[at] === "\\") {
        value += text[at + 1] ?? "";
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
    at += 1;
    return value;
  };

  const readCommands = (nested: boolean) => {
    let words: string[] = [];
    let word: string | undefined;
    let isRedirectTarget = false;
    const endWord = () => {
      if (word === undefined) return;
      if (!isRedirectTarget) words.push(word);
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
      REDIRECT.lastIndex = at;
      const redirect = REDIRECT.exec(text)?.[0];
      if (redirect) {
        if (word !== undefined && /^\d+$/.test(word)) word = undefined;
        endWord();
        isRedirectTarget = true;
        at += redirect.length;
        continue;
      }
      const char = text[at] ?? "";
      at += 1;
      if (char === "\\") {
        const escaped = text[at] ?? "";
        at += 1;
        if (escaped !== "\n") word = (word ?? "") + escaped;
      } else if (char === "'") {
        const close = text.indexOf("'", at);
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
        endCommand();
      } else if (/\s/.test(char)) {
        endWord();
      } else {
        word = (word ?? "") + char;
      }
    }
    endCommand();
  };

  while (at < text.length) readCommands(false);
  return commands;
}
