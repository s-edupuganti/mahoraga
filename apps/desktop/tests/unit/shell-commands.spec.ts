import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { plainShellCommands, shellCommands } from "../../contracts/shell-commands";
import { undoMarkOf } from "../../contracts/undo-mark";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";
import { LONG_SHELL_TEXTS, readingWork } from "../helpers/reading-work";

// Nothing here is ever run: these are texts for the reader.
const RISKY: Readonly<Record<string, string>> = {
  "rm -rf build": "Deletes files",
  "git push": "Publishes commits",
  "npm publish": "Publishes a package",
  "mail user@example.test": "May send a message",
  "curl -d a=1 https://example.test": "Sends data to a server",
};

/** How many questions a shell command asks at the level Drive. */
async function questionsAtDrive(commands: readonly string[]): Promise<readonly number[]> {
  let onCall: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
  await createMahoragaExtension({
    settings: () => ({ defaultLevel: "drive", shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
    screen: { subscribe: () => () => undefined },
    answerLimitMs: () => undefined,
  })({
    on: (event: string, handler: typeof onCall) => {
      if (event === "tool_call") onCall = handler;
    },
    getAllTools: () => [],
  } as unknown as ExtensionAPI);
  const asked: number[] = [];
  for (const command of commands) {
    let questions = 0;
    await onCall?.(
      { toolName: "bash", input: { command } },
      {
        cwd: "/project",
        hasUI: true,
        sessionManager: { getSessionId: () => "thread-1" },
        ui: {
          confirm: () => {
            questions += 1;
            return Promise.resolve(false);
          },
        },
      },
    );
    asked.push(questions);
  }
  return asked;
}

/** Bash 3.2, the one on a Mac, runs `run` in each of these. */
const RUNS: Readonly<Record<string, (run: string) => string>> = {
  "<< in double quotes": (run) => `grep -n "<<E" a.sh\n${run}\ncat <<E > a.txt\nhi\nE`,
  "<< in single quotes": (run) => `grep -n '<<E' a.sh\n${run}\nE`,
  "<< in a comment": (run) => `# writes it with <<E\n${run}\ncat > a.txt <<E\nhi\nE`,
  "an escaped <<": (run) => `echo \\<\\<E\n${run}\nE`,
  "a here-string": (run) => `cat <<<E\n${run}\nE`,
  "a shift": (run) => `echo $((1<<2))\n${run}\n2`,
  "a shift of a bracket": (run) => `echo $(((1+1)<<E))\n${run}\nE`,
  "a shift in a command": (run) => `((x = 1 << E))\n${run}\nE`,
  "an old shift": (run) => `echo $[1<<E]\n${run}\nE]`,
  "a shift in an index": (run) => `a[1<<E]=3\n${run}\nE]=3`,
  "a shift in an index after a value": (run) => `x=1 a[1<<E]=3\n${run}\nE]=3`,
  "below a heredoc whose end word looks like an index": (run) =>
    `echo a[1<<E]\nit's\nE]\n${run}\necho 'a'`,
  "<< in a test": (run) => `[[ x =~ (<<true) ]]\n${run}\ntrue`,
  "<< in a choice in a test": (run) => `if [[ x =~ (a|<<true) ]]; then :; fi\n${run}\ntrue`,
  "<< deep in a test": (run) => `! [[ (x =~ (<<true)) ]]\n${run}\ntrue`,
  "<< in a test over two lines": (run) => `[[ a == b ||\n  x =~ (<<true) ]]\n${run}\ntrue`,
  "below a heredoc after a test": (run) => `[[ -n $a ]] && cat <<E\nit's\nE\n${run}`,
  "below a heredoc for a command named like a test": (run) => `echo [[ a <<E\nit's\nE\n${run}`,
  "below a heredoc between words named like a test": (run) => `echo [[ a <<E ]]\nit's\nE\n${run}`,
  "<< in a list": (run) => `a=(<<true)\n${run}\ntrue`,
  "<< in a list over two lines": (run) => `a=(x\n  <<true)\n${run}\ntrue`,
  "in a list that is none": (run) => `a=(x;\n${run}\n)`,
  "below a heredoc after a list": (run) => `a=(x y); cat <<E\nit's\nE\n${run}`,
  "<< in an expansion": (run) => `echo \${x:-<<E}\n${run}\nE}`,
  "below a heredoc": (run) => `cat <<E\nit's\nE\n${run}`,
  "below one with an odd end word": (run) => `cat > a.txt <<'!!'\nit's\n!!\n${run}`,
  "below an end word of two words": (run) => `cat <<'the end'\nit's\nthe end\n${run}`,
  "below an end word with quotes in it": (run) => `cat <<E"N"'D'\nit's\nEND\n${run}`,
  "below an escaped end word": (run) => `cat <<\\E\nit's\nE\n${run}`,
  "below an end word with an accent": (run) => `cat <<é+\nit's\né+\n${run}`,
  "below an end word with a dollar": (run) => `cat <<$x\nit's\n$x\n${run}`,
  "below $'E'": (run) => `cat <<$'E'\nit's\nE\n${run}`,
  'below $"E"': (run) => `cat <<$"E"\nit's\nE\n${run}`,
  "below an end word with $(…) in it": (run) => `cat <<$(echo a)\n\nit's\n$(echo a)\n${run}`,
  "below an empty end word": (run) => `cat <<''\nit's\n\n${run}`,
  "below <<-": (run) => `cat <<-E\n\tit's\n\t\tE\n${run}`,
  "below <<--": (run) => `cat <<--E\nit's\n-E\n${run}`,
  "below two heredocs": (run) => `cat <<A <<'B'\nit's\nA\nthat's\nB\n${run}`,
  "below a split <<": (run) => `cat <\\\n<E\nit's\nE\n${run}`,
  "below a split end word": (run) => `cat <<E\\\nF\nit's\nEF\n${run}`,
  "below a split end line": (run) => `cat <<EF\nit's\nE\\\nF\n${run}`,
  "below carriage returns": (run) => `cat <<E\r\nit's\r\nE\r\n${run}`,
  "below a heredoc before a string over two lines": (run) =>
    `cat <<E; echo "a\nb"\nit's\nE\n${run}`,
  "beside a heredoc": (run) => `cat <<E && ${run}\nit's\nE`,
  "beside a heredoc on a split line": (run) => `cat <<E \\\n && ${run}\nit's\nE`,
  "in a subshell": (run) => `(cat <<E\nit's\nE\n${run})`,
  "in a function": (run) => `f() { cat <<E\nit's\nE\n${run}\n}\nf`,
  "in $(…)": (run) => `x=$(cat <<E\nhi\nE\n${run})`,
  'in "$(…)"': (run) => `x="$(cat <<E\nhi\nE\n${run})"`,
  "in backticks": (run) => `x=\`cat <<E\nit's\nE\n${run}\``,
  "below an end word right before )": (run) => `x=$(cat <<E\nhi\nE)\n${run}`,
  // Bash takes the text of this one from below the brackets.
  "in brackets that are no sum": (run) => `(((: <<'')\n${run})\n\n)`,
  "in quotes, below a comment that is none for bash 3": (run) =>
    `echo "$( #'\n)"<<\\E\n$(${run})')\nE\n"\n# "`,
  "in <(…), below a comment that is none for bash 3": (run) =>
    `cat <(cat <<'E' #'\n( #'\n)$(${run})\nE\n)`,
  "in the text, in $(…)": (run) => `cat <<E\nit's $(${run})\nE`,
  "in the text, in backticks": (run) => `cat <<E\nit's \`${run}\`\nE`,
  "in the text, in an expansion": (run) => `cat <<E\n\${x:-"$(${run})"}\nE`,
  "in the text of a heredoc in the text": (run) => `cat <<A\n$(cat <<B\n$(${run})\nB\n)\nA`,
  "in the text, in a split $(…)": (run) => `cat <<E\n$\\\n(${run})\nE`,
  "in the text, in a split $(…) after an escaped backslash": (run) =>
    `cat <<E\n\\\\$\\\n\\\n(${run})\nE`,
  "in the text, below an escaped backslash at a line end": (run) => `cat <<E\na\\\\\n$(${run})\nE`,
  "in double quotes, in a split $(…)": (run) => `echo "$\\\n(${run})"`,
  "a shift in a sum that starts split": (run) => `echo $(\\\n(1<<E))\n${run}\nE`,
  "a shift in a sum that ends split": (run) => `echo $((1<<E)\\\n)\n${run}\nE`,
  "a shift in a split ((…))": (run) => `(\\\n(x = 1 << E))\n${run}\nE`,
  "<< in a split expansion": (run) => `echo $\\\n{x:-<<E}\n${run}\nE}`,
  "in a split <(…)": (run) => `cat <\\\n(cat <<E\nhi\nE\n${run})`,
  "below $'…' with a code in it": (run) => `cat <<$'\\x45'\nit's\nE\n${run}\n\\x45`,
  // Bash 3.2 does not know this code and leaves it as it is, and newer ones make an E of it.
  "below $'…' with a code that not every bash knows": (run) =>
    `cat <<$'\\u0045'\nit's\n\\u0045\n${run}\nE`,
  "below $'…' with an octal code in it": (run) => `cat <<A$'\\105'\nit's\nAE\n${run}\nA\\105`,
  "below $'…' with an escaped quote in it": (run) => `cat <<$'E\\'F'\nit's\nE'F\n${run}\nE\\'F`,
  "below an end word with a blank in ${…}": (run) =>
    `cat <<\${x:-a b}\nit's\n\${x:-a b}\n${run}\n\${x:-a`,
  "below an end word with <(…) in it": (run) => `cat <<E<(:)\nit's\nE<(:)\n${run}\nE`,
  "below a heredoc in an expansion": (run) => `echo \${x:-$(cat <<'E'\nit's } Bob's\nE\n)}\n${run}`,
  "in an unquoted heredoc in an expansion": (run) => `echo \${x:-$(cat <<E\n$(${run})\nE\n)}`,
  "in a text without an end line": (run) => `cat <<E\nit's $(${run})\n`,
  // Bash 3.2 looks for the `)` first and ends the text there.
  "in the text, below a } that ends ${…}": (run) => `echo \${x:-$(cat <<'E'\na }\n${run}\nE\n)}`,
  "in the text, below a pair of brackets in ${…}": (run) =>
    `echo \${x:-$(cat <<'E'\n{ a }\n${run}\nE\n)}`,
  "in the text, below a ) that ends a split $(…)": (run) =>
    `x=$\\\n(cat <<'E'\n1) foo\n${run}\nE\n)`,
  "in the text, below a ] that ends $[…]": (run) => `echo $[1 $(cat <<'E'\n1 ]\n${run}\nE\n)]`,
  "in the text, below a ] that ends an index": (run) => `a[$(cat <<'E'\n1 ]\n${run}\nE\n)]=1`,
  // In its `$(…)`, `<(…)` and backticks bash 3.2 joins split lines before it looks for the end word.
  "below an end word split over two lines, in $(…)": (run) =>
    `x=$(cat <<'EF'\na\nE\\\nF\n${run}\nEF\n)`,
  "below an escaped end word split over two lines, in $(…)": (run) =>
    `x=$(cat <<E\\OF\na\nE\\\nOF\n${run}\nEOF\n)`,
  "below an end word split over two lines, in <(…)": (run) =>
    `cat <(cat <<'EF'\na\nE\\\nF\n${run}\nEF\n)`,
  "below an end word split over two lines, in backticks": (run) =>
    `x=\`cat <<'EF'\na\nE\\\nF\n${run}\nEF\n\``,
  "in the text, below a ) that ends $(…)": (run) => `x=$(cat <<'E'\n1) foo\n${run}\nE\n)`,
  "below $'…' with an apostrophe": (run) => `echo $'it\\'s'\n${run}`,
  "below an escaped quote in backticks": (run) => `echo \`echo \\'; ${run} # '\``,
};

/** A quote that was opened by mistake is closed by these, and for bash they are only comments. */
const COMMENTS = ["", "\n# '", '\n# "'];

test("what bash runs near a heredoc, or near what looks like one, asks and is marked", async () => {
  for (const [place, commandWith] of Object.entries(RUNS)) {
    for (const [run, mark] of Object.entries(RISKY)) {
      for (const command of COMMENTS.map((comment) => commandWith(run) + comment)) {
        const message = `${place}: ${command}`;
        expect.soft(await questionsAtDrive([command]), message).toEqual([1]);
        expect.soft(undoMarkOf({ toolName: "bash", input: { command } }), message).toBe(mark);
      }
    }
  }
});

/** Bash 3.2 runs `run` in none of these, but a newer bash may, or a misread quote could hide it. */
const IN_DOUBT: Readonly<Record<string, (run: string) => string>> = {
  "an apostrophe in $(…)": (run) => `x=$(cat <<E\nit's\nE\n${run})`,
  'an apostrophe in "$(…)"': (run) => `x="$(cat <<E\nit's\nE\n${run})"`,
  "an apostrophe above an end word right before )": (run) => `x=$(cat <<E\nit's\nE)\n${run}\nE`,
  "a split end word right before )": (run) => `x=$(cat <<EF\nit's\nE\\\nF)\n${run}\nEF`,
  "<< after a bracket in a $(…) of its own": (run) => `echo \${x:-$(echo })<<E}\n${run}\nE}`,
  "a heredoc in brackets that end split": (run) => `((cat <<E)\\\n)\nit's\nE\n${run}\n# '`,
  "a heredoc cut off by )": (run) => `x=$(cat <<E)\nit's\n${run}\necho don't`,
  "a heredoc in brackets that are no sum": (run) => `((cat <<E)\nit's\nE\n${run})\n# '`,
  "no end line in backticks": (run) => `x=\`cat <<E\nit's\n${run}\nit's\``,
  "no end line": (run) => `cat <<E\nit's\n${run}\nit's`,
  "an end line in other letters": (run) => `cat <<E\nit's\ne\n${run}`,
  "an open quote": (run) => `echo 'a\n${run}`,
  "an open double quote": (run) => `echo "a\n${run}`,
};

const RISKY_IN_QUOTES: Readonly<Record<string, string>> = {
  "python3 -c \"import shutil; shutil.rmtree('old')\"": "May delete files from Python",
  "osascript -e 'tell application \"Mail\" to send draft'": "May send a message",
};

test("when it is not certain where a text ends, the rest is checked", async () => {
  for (const [doubt, commandWith] of Object.entries(IN_DOUBT)) {
    for (const [run, mark] of Object.entries({ ...RISKY, ...RISKY_IN_QUOTES })) {
      const command = commandWith(run);
      const message = `${doubt}: ${command}`;
      expect.soft(await questionsAtDrive([command]), message).toEqual([1]);
      expect.soft(undoMarkOf({ toolName: "bash", input: { command } }), message).toBe(mark);
    }
  }
});

/** Bash takes `run` for text in each of these. */
const WRITES: Readonly<Record<string, (run: string) => string>> = {
  "a script": (run) => `cat > a.sh <<'EOF'\n#!/bin/bash\n${run}\nEOF\nchmod +x a.sh`,
  "two scripts": (run) => `cat > a.sh <<'A'\n${run}\nA\ncat > b.sh <<"B"\nit's\n${run}\nB`,
  "an unquoted end word": (run) => `cat > a.txt <<EOF\nDon't:\n${run}\nEOF`,
  "escaped backticks": (run) => `cat > a.md <<EOF\nRun \\\`${run}\\\` or \\$(${run})\nEOF`,
  "backticks below a quoted end word": (run) => `cat > a.md <<'EOF'\nRun \`${run}\` $(${run})\nEOF`,
  "a commit message": (run) =>
    `git commit -m "$(cat <<'EOF'\nDon't (yet)\n${run}\n\nIt's (done)\nEOF\n)"`,
  "a commit message with a list": (run) =>
    `git commit -m "$(cat <<'EOF'\n${run}\n1) a list\n${run}\nEOF\n)"`,
  "a commit message from standard input": (run) => `git commit -F - <<'EOF'\nit's\n${run}\nEOF`,
  tabs: (run) => `if true; then\n\tcat > a.sh <<-EOF\n\t${run}\n\tEOF\nfi`,
  "an indented end word": (run) => `cat > a.sh <<EOF\n  ${run}\n  EOF\necho done`,
  "an end word with blanks after it": (run) => `cat > a.sh <<EOF\n${run}\nEOF \necho done`,
  "a line that only starts with the end word": (run) => `cat <<E\nEE\nE \n E\n${run}\nE`,
  "a heredoc before a subshell": (run) => `cat <<E; (echo a\n${run}\nE\necho b)`,
  "two heredocs on a line": (run) => `cat <<A <<B\n${run}\nA\n${run}\nB`,
  "a tab, the end word and a blank": (run) => `cat <<-E\n\tE \n${run}\n\tE`,
  "a split <<": (run) => `cat <\\\n<E\nit's\n${run}\nE`,
  "an end line joined to the line before it": (run) => `cat <<E\na\\\nE\n${run}\nE`,
  "an escaped end word": (run) => `cat <<\\E\n$(${run})\nE`,
  "an end word in double quotes": (run) => `cat <<"E"\n$(${run})\nE`,
  "an end word in $'…'": (run) => `cat <<$'E'\n$(${run})\nE`,
  'an end word in $"…"': (run) => `cat <<$"E"\n$(${run})\nE`,
  "an end word with a carriage return": (run) => `cat <<E\r\nE\n${run}\nE\r`,
  "a split $(…) after a second backslash": (run) => `cat <<E\n$\\\\\n(${run})\nE`,
  "a split $(…) below a quoted end word": (run) => `cat <<'E'\n$\\\n(${run})\nE`,
  "a quoted heredoc in an expansion": (run) =>
    `echo \${x:-$(cat <<'E'\n$(${run}) '}'\n${run}\nE\n)}`,
  "a quoted heredoc in quotes in an expansion": (run) =>
    `echo \${x:-"$(cat <<'E'\n$(${run})\nE\n)"}`,
  "a quoted heredoc in a sum": (run) => `echo $((1+$(cat <<'E'\n${run}\nE\n)))`,
  "a quoted heredoc in ((…))": (run) => `((x = $(cat <<'E'\n${run}\nE\n)))`,
  "a quoted heredoc in an old sum": (run) => `echo $[1+$(cat <<'E'\n${run}\nE\n)]`,
  "a quoted heredoc with brackets in an old sum": (run) =>
    `echo $[1 $(cat <<'E'\n[1]\n${run}\nE\n)]`,
  "a quoted heredoc in an index": (run) => `a[$(cat <<'E'\n${run}\nE\n)]=1`,
  "a quoted heredoc in <(…) in an expansion": (run) => `echo \${x:-<(cat <<'E'\n${run}\nE\n)}`,
  "a heredoc after a closed expansion": (run) => `cat \${x:-(a} > a.sh <<'E'\nit's\n${run}\nE`,
  "a subshell with E) in the text": (run) => `(cat <<E\nE)\n${run}\nE\n)`,
  "a loop": (run) => `while read -r l; do echo "$l"; done <<E\n${run}\nE`,
  "a heredoc in the text": (run) => `cat > a.sh <<'A'\ncat > b <<'B'\n${run}\nB\n${run}\nA`,
  "HTML with <<": (run) => `cat > a.html <<'EOF'\n<p title="<<E">&lt;<<b>it's</b>\n${run}\nEOF`,
  "conflict marks": (run) =>
    `cat > a.txt <<'EOF'\n<<<<<<< HEAD\n${run}\n=======\nit's\n>>>>>>> main\nEOF`,
  "a shift before it": (run) => `n=$((1 << 4))\ncat > a.sh <<'EOF'\nit's\n${run}\nEOF`,
  "a split shift before it": (run) => `n=$(\\\n(1 << 4))\ncat > a.sh <<'EOF'\nit's\n${run}\nEOF`,
  "a test before it": (run) =>
    `if [[ $a =~ (b|c) && -n $d ]]; then\ncat > a.sh <<'EOF'\nit's\n${run}\nEOF\nfi`,
  "a list before it": (run) => `a=(x\n  y)\ncat > a.sh <<'EOF'\nit's\n${run}\nEOF`,
  "an index before it": (run) => `a[1<<4]=1\ncat > a.sh <<'EOF'\nit's\n${run}\nEOF`,
  "a name in the redirect": (run) => `cat > "\${dir}/\${a[1]}.sh" <<'EOF'\nit's\n${run}\nEOF`,
  "backticks around it": (run) => `x=\`cat <<'E'\nit's\n${run}\nE\n\``,
  "quoted <<": (run) => `grep -rn "<<EOF" . | grep '${run}'`,
};

test("a heredoc that only writes text asks nothing and is not marked", async () => {
  for (const [text, commandWith] of Object.entries(WRITES)) {
    for (const run of Object.keys(RISKY)) {
      const command = commandWith(run);
      const message = `${text}: ${command}`;
      expect.soft(await questionsAtDrive([command]), message).toEqual([0]);
      expect.soft(undoMarkOf({ toolName: "bash", input: { command } }), message).toBeUndefined();
    }
  }
});

test("a variable is no command, whatever its name", async () => {
  // Bash 3 reads a line with a heredoc and a `$(…)` in a way of its own, and that counts too.
  for (const heredoc of ["cat <<E\n$(date)\nE", "cat > a.txt <<'E'\n$(date)\nE"]) {
    for (const line of [
      "echo ${rm}",
      "echo ${rm} ${git} push",
      "echo ${rm:-none} ${#rm} ${!rm} ${rm[0]}",
      'echo "${rm}" ${rm:-"a b"}',
      "echo $[rm] $[1 + rm]",
      "a[rm]=1",
      "echo ${x:-rm} ${x:-rm -rf build}",
      "echo ${x:-'$(rm -rf build)'}",
    ]) {
      const command = `${line}\n${heredoc}`;
      expect.soft(await questionsAtDrive([command]), command).toEqual([0]);
      expect.soft(undoMarkOf({ toolName: "bash", input: { command } }), command).toBeUndefined();
    }
    for (const [run, mark] of Object.entries(RISKY)) {
      for (const line of [
        `echo \${rm:-$(${run})}`,
        `echo \${#x[$(${run})]}`,
        `echo \${x:-"a $(${run})"}`,
        `echo \${x:-\`${run}\`}`,
        `echo $[1 + $(${run})]`,
        `a[$(${run})]=1`,
      ]) {
        const command = `${line}\n${heredoc}`;
        expect.soft(await questionsAtDrive([command]), command).toEqual([1]);
        expect.soft(undoMarkOf({ toolName: "bash", input: { command } }), command).toBe(mark);
      }
    }
  }
});

test("$'…' is read with its escapes", () => {
  for (const [text, word] of [
    ["$'a\\tb\\nc'", "a\tb\nc"],
    ["$'it\\'s \\\"a\\\" \\\\ b\\?'", 'it\'s "a" \\ b?'],
    ["$'\\x72m \\162\\155 \\u0072m \\U00000072m'", "rm rm rm rm"],
    ["$'\\e[0m\\a\\cA'", "\x1b[0m\x07\x01"],
    ["$'\\q \\8'", "\\q \\8"],
  ] as const) {
    expect(shellCommands(`echo ${text}`), text).toEqual([["echo", word]]);
  }
  for (const command of ["$'rm' -rf a", "$'\\x72m' a", "echo $'foo\\'bar'; rm a"]) {
    expect(undoMarkOf({ toolName: "bash", input: { command } }), command).toBe("Deletes files");
  }
});

test("the words of a sum and of a list are no commands, but a $(…) in them is one", () => {
  const mark = (command: string) => undoMarkOf({ toolName: "bash", input: { command } });
  for (const command of [
    "echo $(( rm + 1 ))",
    "(( rm = 1 ))",
    "echo $(((rm) + 1))",
    "files=(rm mail)",
    "declare -a files=(rm git push)",
    "files+=(rm)",
    "[[ $a =~ ^(git|rm)$ ]] && ls",
    "if [[ -n $a && ( $b == rm ||\n rm ) ]]; then ls; fi",
    "ls | [[ $a =~ (bash|sh) ]]",
  ]) {
    expect(mark(command), command).toBeUndefined();
  }
  for (const command of [
    "echo $(( $(rm a) + 1 ))",
    "(( x = $(rm a) ))",
    "files=(a $(rm a))",
    "[[ $a =~ (b|$(rm a)) ]]",
    "[[ ( $a == b ) ]] && (rm a)",
    "if [[ ( $a == b ) ]]; then rm a; fi",
    "files=(a); rm a",
    "x= (rm a)",
    "((rm a) && ls)",
    "( (rm a) )",
    "echo $((rm a); ls)",
    // Bash 3 can see the end of these somewhere else.
    "((1 # )\nrm a\n))",
    "echo $(( 'x' +\nrm a\n))",
  ]) {
    expect(mark(command), command).toBe("Deletes files");
  }
});

test("each command comes once, also when bash 3 reads the line in its own way", () => {
  const line = "x=$(date)\ncat <<'E'\na\nE\nbash <<'F'\nls\nF";
  expect(shellCommands(line)).toEqual([["date"], ["x="], ["cat"], ["bash"]]);
});

test("a Python script in a heredoc is read as Python gets it", () => {
  const mark = (command: string) => undoMarkOf({ toolName: "bash", input: { command } });
  expect(mark("python3 <<E\nshutil.rm\\\ntree('old')\nE")).toBe("May delete files from Python");
  expect(mark("python3 <<'E'\nshutil.rm\\\ntree('old')\nE")).toBeUndefined();
});

test("a command below an open quote is found, wherever the quotes on its line are", () => {
  for (const command of ["echo \"a\nb'; rm x", "echo 'a\nb\"; rm x", 'echo "a\n"rm\' x']) {
    expect(undoMarkOf({ toolName: "bash", input: { command } }), command).toBe("Deletes files");
  }
});

test("a command with a heredoc is never certain to be all that runs", () => {
  for (const command of ["cat <<E\nx\nE", "cat <<'E'\nx\nE", "echo $((1<<2))", "echo 'a"]) {
    expect(plainShellCommands(command), command).toBeUndefined();
  }
  expect(plainShellCommands("grep '<<E' a.sh\nls")).toEqual([["grep", "<<E", "a.sh"], ["ls"]]);
});

// Each has the time limit of a test for itself. How long they take is measured by hand, with
// tests/perf/shell-reading-profile.spec.ts, as it also depends on what else the computer does.
for (const [name, textOf] of Object.entries(LONG_SHELL_TEXTS)) {
  test(`a command below a megabyte is found: ${name}`, () => {
    const found = shellCommands(`${textOf(1_000_000)}\nrm x`).some(([command]) => command === "rm");
    expect(found).toBe(true);
  });
}

test("the work of reading a text grows with its length, and not faster", () => {
  for (const [name, textOf] of Object.entries(LONG_SHELL_TEXTS)) {
    const workPerCharacter = (length: number) => {
      const text = textOf(length);
      return readingWork(() => shellCommands(text)) / text.length;
    };
    // Twice the work per character for four times the length would be a second look at it all.
    expect.soft(workPerCharacter(20_000) / workPerCharacter(5_000), name).toBeLessThan(1.2);
  }
});

test("a long chain of braces is given up as uncertain and not followed to its end", () => {
  expect(plainShellCommands(`echo ${"{}".repeat(100)}`)).toHaveLength(1);
  expect(plainShellCommands(`echo ${"{}".repeat(1_000)}`)).toBeUndefined();
});
