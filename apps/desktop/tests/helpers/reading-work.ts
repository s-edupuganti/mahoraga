/**
 * How much text a function goes over, counted and not timed, so it is the same on every computer:
 * the characters that patterns, searches and splits pass or give back, plus one for each time they
 * start, and one for each time that something is looked up in a set.
 * What a pattern tries in vain at one place is not seen, except for a run of digits.
 */
export function readingWork(run: () => unknown): number {
  let work = 0;
  const patterns = RegExp.prototype;
  const texts = String.prototype;
  const { exec } = patterns;
  const { includes, indexOf, slice, split } = texts;
  const { has } = Set.prototype;
  patterns.exec = function (this: RegExp, text: string) {
    const from = this.sticky || this.global ? this.lastIndex : 0;
    const found = exec.call(this, text);
    const end = found ? found.index + found[0].length : this.sticky ? from : text.length;
    work += 1 + Math.max(0, end - from);
    if (!found && this.sticky && includes.call(this.source, "\\d*")) {
      for (let at = from; text.charCodeAt(at) >= 48 && text.charCodeAt(at) <= 57; at += 1)
        work += 1;
    }
    return found;
  };
  texts.indexOf = function (this: string, wanted: string, from = 0) {
    const at = indexOf.call(this, wanted, from);
    work += 1 + (at === -1 ? this.length : at) - from;
    return at;
  };
  texts.includes = function (this: string, wanted: string, from = 0) {
    work += this.length - from;
    return includes.call(this, wanted, from);
  };
  texts.slice = function (this: string, from?: number, to?: number) {
    const part = slice.call(this, from, to);
    work += 1;
    return part;
  };
  texts.split = function (this: string, ...how: Parameters<string["split"]>) {
    work += 1 + this.length;
    return split.apply(this, how);
  };
  Set.prototype.has = function (this: Set<unknown>, wanted: unknown) {
    work += 1;
    return has.call(this, wanted);
  };
  try {
    run();
  } finally {
    Object.assign(patterns, { exec });
    Object.assign(texts, { includes, indexOf, slice, split });
    Object.assign(Set.prototype, { has });
  }
  return work;
}

const repeated = (piece: string) => (length: number) =>
  piece.repeat(Math.ceil(length / piece.length));
/** Pieces that all differ: each `#` is their number. */
const numbered = (piece: string) => (length: number) =>
  Array.from({ length: Math.ceil(length / (piece.length + 4)) }, (_, n) =>
    piece.replaceAll("#", `${n}`),
  ).join("");
const around = (before: string, text: (length: number) => string, after: string) => (n: number) =>
  before + text(n) + after;

/** Texts with many shells that all read input, so that each could look through the line again. */
export const LONG_SHELL_INPUTS: Readonly<Record<string, (length: number) => string>> = {
  "shells behind a pipe": around("cat a | sh\n", repeated("sh;"), ""),
  "choices of a case": around("cat a | sh\n", repeated("case a in b) ;; "), ""),
  "choices without a case": around("cat a | sh\n", repeated(";;a|a"), ""),
  "choices with gaps": around("cat a | sh\n;;a", repeated("|  "), "\n"),
  "strings for shells": around("cat a | sh\n", repeated("bash <<< 'a b'\n"), ""),
  "strings with a shell in them": repeated("bash <<< 'sh'\n"),
  "evals of nothing": around("cat a | sh\n", repeated('eval "";'), ""),
  "scripts of nothing": repeated("bash -c '';"),
  "full stops": around("cat a | sh\n", repeated(".;"), ""),
  "files that are filled in": repeated(". <(a);"),
  "a long script": around("bash <<'EOF'\n", repeated("echo a\n"), "rm x\nEOF"),
  "texts beside shells": (length) =>
    repeated("cat <<< 'rm a'\n")(length / 2) + repeated("cat a | sh;")(length / 2),
  "texts that differ beside shells": (length) =>
    numbered("cat <<< 'rm #'\n")(length / 2) + repeated("cat a | sh;")(length / 2),
  "texts for a group of shells": (length) =>
    `{ ${repeated("sh;")(length / 2)}} ${numbered("<<< 'rm #' ")(length / 2)}`,
  "texts for shells": numbered("cat <<< 'rm #' | sh;"),
  "texts and shells in one pipe": numbered("cat <<< 'rm #' | sh | "),
  "inputs for all that follows": numbered("exec <<< 'rm #';sh;"),
  "groups in groups": repeated("{ sh;"),
  "groups that end twice": repeated("{ sh; } <<< 'rm a'; } <<< 'rm b';"),
  "functions and groups": numbered("f() { sh; }; { f; } <<< 'rm #';"),
  "commands before evals": (length) =>
    `${repeated("cat a | ")(length / 2)}{ ${repeated('eval "$(a)";')(length / 2)}}`,
  "commands with ${ in their names": around("bash -c '", repeated("${a/"), "'"),
  "Python and texts": numbered("python3 <<< 'a #';"),
  "AppleScript and texts": numbered("osascript <<< 'a #';"),
  "functions with their calls": numbered("f#() { sh; };f# <<< 'rm #';"),
  "one function and its calls": numbered("f() { sh; };f <<< 'rm #';"),
  "functions that nobody can tell apart": numbered('f#() { sh; };"$X" <<< a#;'),
  "a function that runs many words": around('f() { shift; "$@"; };f ', repeated("a "), ""),
  "functions that run their words": repeated('f() { shift; "$@"; };f a b c;'),
  "variables before a command": repeated("$a -x A=1 "),
  "a variable in many others": around("bash -c '", repeated("${a:-"), "'"),
  "variables for shells": repeated("export BASH_ENV=a;bash -c ls;"),
  "texts for later": repeated("trap 'rm a' 0;alias a='b';"),
  "input for the shell in many groups": repeated("{ { sh; } < /dev/null; };coproc { sh; };"),
};

/** Shell texts of any length that could make a reader look through the same text again and again. */
export const LONG_SHELL_TEXTS: Readonly<Record<string, (length: number) => string>> = {
  words: repeated("echo some words\n"),
  digits: repeated("7"),
  "a word of stars": around("a", repeated("*"), ""),
  "pairs of braces": repeated("{}"),
  "a quoted heredoc": around("cat <<'E'\n", repeated("it's text; rm x\n"), "E\n"),
  "an unquoted heredoc": around("cat <<E\n", repeated("it's \\$text \\\n"), "E\n"),
  "heredocs without an end": numbered("cat <<E#x\n"),
  "heredocs with an indented end": repeated("cat <<E\n E\n"),
  "heredocs on one line": repeated("<<E "),
  "heredocs in open $(…)": numbered("$(cat <<E#\n"),
  sums: repeated("$((1<<2))\n"),
  "open ((": repeated("((a "),
  "open ${": repeated("${x "),
  'open "$(': repeated('"$('),
  "open $(": repeated("$("),
  "lines in backticks": around("`", repeated("a\n"), "`"),
  "an open quote": around("'", repeated("a; b\n"), ""),
  "a heredoc of backslashes": around("cat <<E\n", repeated("\\"), ""),
};
