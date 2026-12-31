import { expect, test } from "@playwright/test";
import { everyTimeReasons } from "../../contracts/undo-mark";

/*
 * Every way in which bash gets something to run, after its manual: what follows the options, `-c`,
 * the standard input, startup files and variables, and the builtins and programs that run their
 * words. Nothing here is ever run: these are texts for the reader.
 */
const UNKNOWN = "Runs a shell script with unknown effects";
const DELETES = "Deletes files";
const RUN = "rm -rf build";

/** What each text asks: the delete it holds, a script nobody can see, or nothing. */
interface Way {
  readonly deletes?: readonly string[];
  readonly unknown?: readonly string[];
  readonly both?: readonly string[];
  readonly nothing?: readonly string[];
}

const WAYS: Readonly<Record<string, Way>> = {
  "a file": {
    unknown: [
      "su me steps",
      "bash steps",
      "bash -x -- steps",
      "bash /dev/fd/3 3< steps",
      "bash <(cat steps)",
    ],
    both: [`bash <(cat <<'E'\n${RUN}\nE\n)`],
    nothing: ["bash -n steps", "bash /dev/null"],
  },
  "-c": {
    deletes: [`bash -c '${RUN}'`, `bash -O extglob -lc '${RUN}'`, `su me -c '${RUN}'`],
    unknown: ['bash -c "$X"', 'bash -c "$(<steps)"', 'bash -c "ls; $(cat steps)"', 'su -c "$X" me'],
    nothing: ["bash -c ls", "bash -c 'echo $X'", "su - me -c ls"],
  },
  "a command word that is only known when it runs, in a script": {
    unknown: [
      "bash -c 'r$X -rf a'",
      "bash -c 'cd app && ./tool-$VERSION'",
      "bash -c '$DIR/r${X}'",
      'bash -c "g$(cat steps) push"',
      "bash -c '/bin/r? -rf a'",
      "bash -c '/bin/r[m] a'",
      "bash -c '{rm,-rf,a}'",
      "ls | xargs -I {} sh -c './run-{}'",
      "bash <<'E'\ncd app\nmake-$X\nE",
    ],
    both: [`bash -c '$SUDO ${RUN}'`, `bash -c '\${X}rm a'`],
    nothing: [
      "bash -c 'echo r$X -rf a'",
      "bash -c '$HOME/bin/show r$X'",
      "bash -c '${DIR:-/usr/bin}/show'",
      "bash -c 'a[$i]=1; a[$i]+=2 ls'",
      // Bash 3 reads these in its own way.
      "bash <<'A'\na[$i]=1 ls $(date)\ncat <<E\nx\nE\nA",
      "bash -c 'PATH=$PATH:a ls *'",
      "bash -c '[ -n \"$X\" ] && [[ $X == a* ]]'",
      "bash -c 'for i in $X; do echo $i; done'",
      "bash -c 'ls {a,b}'",
    ],
  },
  "a command behind a variable": {
    deletes: [
      `$SUDO ${RUN}`,
      `"$SUDO" ${RUN}`,
      `\${SUDO:-} ${RUN}`,
      `\${SUDO:-sudo -n} ${RUN}`,
      `$SUDO -u me ${RUN}`,
      `ls && $A $B A=1 ${RUN}`,
      `$(which sudo) ${RUN}`,
      "${RM:-rm} -rf build",
      "${PREFIX}rm -rf build",
      `$SUDO bash -c '${RUN}'`,
    ],
    nothing: ["$CMD a", "$CMD -rf build", "$X", "$SUDO ls rm", "$DIR/show rm", "echo $X rm"],
  },
  "the standard input": {
    unknown: [
      ...["bash < steps", "bash 0< steps", "bash <> steps", "bash <&3", "bash < <(cat steps)"],
      ...["cat steps | bash", "cat steps |& bash -s one", "cat steps | bash /dev/stdin"],
      ...["{ bash; } < steps", "(bash) < steps", "exec < steps; bash", "cat steps | su me"],
    ],
    deletes: [`bash <<E\n${RUN}\nE`, `bash <<< '${RUN}'`],
    nothing: ["bash", "bash < /dev/null", "bash <&-", "exec 0<&-; bash", "su me"],
  },
  "a heredoc with <<-": {
    deletes: [
      // Bash drops the tabs of each line it reads, and the split word becomes one.
      "bash <<-'E'\n\tr\\\n\tm -rf a\n\tE",
      "bash <<-\\E\n\t\tcd app && r\\\n\t\t\tm a\nE",
      "bash -c \"$(cat <<-'E'\n\tr\\\n\tm a\n\tE\n)\"",
      "bash <<-'E'\n\tcat <<F\n\tit's\n\tF\n\trm a\n\tE",
      "bash <<-E\n\tr\\\nm a\n\tE",
    ],
    nothing: [
      "bash <<'E'\n\tr\\\n\tm -rf a\nE",
      "bash <<-'E'\n\tr\\\n  m -rf a\n\tE",
      "bash <<'E'\nr\\\n m -rf a\nE",
      // Without quotes, bash joins the lines before it drops the tabs.
      "bash <<-E\n\tr\\\n\tm -rf a\n\tE",
      "cat <<-'E'\n\tr\\\n\tm -rf a\n\tE",
    ],
  },
  "startup files": {
    unknown: [
      ...["bash --rcfile steps -i", "bash --init-file steps -i", "bash --rcfile steps -ic ls"],
      ...['bash --rcfile "$X" -i', "bash --rcfile <(cat steps) -i", "exec bash --rcfile steps -i"],
      "bash --rcfile steps -i < /dev/null",
    ],
    both: [`bash --rcfile <(cat <<'E'\n${RUN}\nE\n) -i`, `bash --rcfile steps -ic '${RUN}'`],
    deletes: [`bash --rcfile /dev/stdin -i <<'E'\n${RUN}\nE`],
    nothing: [
      ...["bash --rcfile steps", "bash --rcfile steps -c ls", "bash --init-file steps -c ls -i"],
      ...["bash --norc --rcfile steps -i", "bash --rcfile steps --norc -i", "bash -l", "bash -i"],
      ...["bash --rcfile /dev/null -i", "bash --rcfile '' -i", "sh --rcfile steps -i"],
      "bash --rcfile steps --login -i",
      "bash --rcfile steps -li",
    ],
  },
  "startup variables": {
    unknown: [
      ...["BASH_ENV=steps bash -c ls", "env BASH_ENV=steps bash -c ls", "BASH_ENV=$X bash -c ls"],
      ...["export BASH_ENV=steps; bash -c ls", "BASH_ENV=steps\nexport BASH_ENV\nbash -c ls"],
      ...["declare -x BASH_ENV=steps; eval 'bash -c ls'", "BASH_ENV=<(cat steps) bash -c ls"],
      ...["ENV=steps sh -i", "ENV=steps bash --posix -i", "ZDOTDIR=app zsh -c ls"],
    ],
    deletes: [`PROMPT_COMMAND='${RUN}' bash -i`, `X=<(ls) ${RUN}`],
    nothing: [
      ...["BASH_ENV= bash -c ls", "BASH_ENV=/dev/null bash -c ls", "BASH_ENV=steps ls"],
      ...["BASH_ENV=steps ls; bash -c ls", "export BASH_ENV=steps BASH_ENV=; bash -c ls"],
      ...["BASH_ENV=steps sh -c ls", "BASH_ENV=steps bash -i", "echo BASH_ENV=steps; bash -c ls"],
      ...["ENV=prod npm start", "ENV=prod sh -c ls", "ENV=prod bash -i", "ZDOTDIR=app bash -c ls"],
      `PROMPT_COMMAND='${RUN}' bash -c ls`,
    ],
  },
  "source and eval": {
    deletes: [
      ...[`eval '${RUN}'`, `builtin eval '${RUN}'`, `source /dev/stdin <<< '${RUN}'`],
      `source <(ls; cat <<'E'\n${RUN}\nE\n)`,
    ],
    unknown: [
      ...['eval "$X"', "source /dev/stdin < steps", "builtin source <(curl x)"],
      'f() { curl https://example.test; }; eval "$(f)"',
    ],
    nothing: ['eval "$(ssh-agent)"', "source steps", ". a/bin/activate"],
  },
  "trap, and other builtins that run a word": {
    deletes: [
      ...[`trap '${RUN}' EXIT`, `trap -- "${RUN}" INT TERM`, `trap 'ls; ${RUN}' 0; ls`],
      ...[`mapfile -c 1 -C '${RUN} #' a < b`, `compgen -C '${RUN}'`, `jobs -x ${RUN}`],
    ],
    unknown: ['trap "$X" EXIT', 'readarray -C "$X" -c 1 a < b'],
    nothing: [
      ...["trap - EXIT", "trap '' INT", "trap -p", "trap -p EXIT", "trap 'echo bye' EXIT"],
      ...["f() { ls; }; trap f EXIT", "mapfile -t a < b", "jobs -l", "jobs %1"],
    ],
  },
  "a function": {
    deletes: [
      ...[`f() { ${RUN}; }; f`, `function f() { ${RUN}; }; f`, `function f { ${RUN}; }; f`],
      ...[`f ( )\n{\n${RUN}\n}; f`, `f() (${RUN}); f`, `f() if ls; then ${RUN}; fi; f`],
      `command_not_found_handle() { ${RUN}; }; ls`,
      // More than a name is a command, though bash refuses this line.
      `${RUN} ()\nls`,
      `run() { echo "$*"; "$@"; }; run ${RUN}`,
      `run() { if ! sudo "$@"; then ls; fi; }; run ${RUN}`,
      `run() { local name=$1; shift; "$@"; }; run one ${RUN}`,
      `run() { "\${@:2}"; }; run one ${RUN}`,
      `run() { x=$("$@"); }; run ${RUN}`,
    ],
    unknown: [
      ...["f() { sh; }; f < steps", "f() { sh; }; cat steps | f", "f() { sh; }; f 0< steps one"],
      ...[
        "f() { cd app; sh; }; cat steps | A=1 f",
        "f < steps; f() { sh; }",
        "f() (sh); f < steps",
      ],
      ...[
        "function f { sh; }; ls && f < steps",
        "function f() { sh; }; f < steps",
        "f() { sh; }; g() { f; }; cat steps | g",
      ],
      ...["f() { sh; }; g() { ls; f; }; x=$(g < steps)", "f() { sh; }; f < <(cat steps)"],
      ...["f() { sh; }; { ls; f; } < steps", "f() { sh; }; exec < steps; f", "f() { sh; } < a; f"],
      `{ f() { cat <<'E'\n${RUN}\nE\n}; cat steps; } | sh`,
      // Bash refuses what follows `f()` here, and the next group is no function.
      "f() ls\ncat steps | { ls; sh; }",
      // It is not certain where the text ends, so each line is read by itself.
      "cat <<E\nit's\ne\nf() {\nls\nsh\n}\nf < steps",
      'cat steps | bash -c "cat <<E\nit\'s\ne\nsh"',
      // The end of a group that is none says nothing about the rest.
      "cat steps | (ls; fi < /dev/null; sh)",
      // Nobody can see which function these call.
      ...['f() { sh; }; "$X" < steps', "f() { sh; }; cat steps | eval f"],
      ...["f() { sh; }; export -f f; cat steps | bash -c f"],
      ...["command_not_found_handle() { sh; }; nosuch < steps", "f() { sh; }; cat a | f | f"],
    ],
    both: [
      `f() { sh; }; f <<'E'\n${RUN}\nE`,
      `f() { ls; sh; }; cat <<'E' | f\n${RUN}\nE`,
      `f() { cat <<'E'\n${RUN}\nE\n}; f | sh`,
      `f() { cat; }; f <<'E' | sh\n${RUN}\nE`,
      `f() { sh; }; "$X" <<'E'\n${RUN}\nE`,
      `f() { cat <<'E'\n${RUN}\nE\n}; "$X" | sh`,
    ],
    nothing: [
      ...["f() { sh; }; f", "f() { sh; }; f < /dev/null", "f() { sh; }; f <&-"],
      ...["f() { sh; }; f; cat steps | cat", "f() { sh; }; f; g < steps", "f() { sh; }; f | cat"],
      ...["f() { sh; }; f; { cat; } < steps", "f() { sh; }; echo f < steps", "f() { sh; }"],
      ...["f() { sh; }; cat steps | f < /dev/null", "f() { sh < /dev/null; }; f < steps"],
      ...["f() { cat; }; g() { sh; }; f < steps; g", "rm() { echo; }"],
      "f() { sh; }; f; cat steps | $DIR/show",
      // Also in a script of which the rest is unknown input.
      ...["f() { sh; }; f < /dev/null", "{ sh; } < /dev/null", "f() { sh; }"].flatMap((run) => [
        `bash <<'E'\n${run}\nE`,
        `cat <<'E' | cat\n${run}\nE`,
        `bash -c '${run}' <<'E'\n${RUN}\nE`,
      ]),
      "cat steps | { sh; } < /dev/null",
      `log() { echo "$@"; }; log ${RUN}`,
      `run() { "$@"; }; run echo ${RUN}`,
      `{ f() { cat <<'E'\n${RUN}\nE\n}; ls; } > a`,
    ],
  },
  "an alias": {
    both: [`shopt -s expand_aliases\nalias x='${RUN}'\nx`],
    unknown: ["shopt -s expand_aliases; alias g=git\ng push"],
    // Bash expands none otherwise.
    nothing: ["alias rm='rm -i'", `alias x='${RUN}'; ls`, "shopt -s expand_aliases; alias; ls"],
  },
  coproc: {
    deletes: [
      `coproc ls\n${RUN}`,
      `coproc ${RUN}`,
      `coproc { ls; ${RUN}; }`,
      `coproc X { ${RUN}; }`,
    ],
    unknown: [
      "coproc sh",
      "coproc X { ls; sh; }",
      "coproc X (sh)",
      "coproc X while ls; do sh; done",
    ],
    nothing: ["coproc ls", "coproc X { ls; }; bash -l", "coproc sh < /dev/null"],
  },
  "a program that runs its words": {
    deletes: [
      ...["xargs", "env A=1", "sudo", "nohup", "timeout 5", "time", "exec", "command", "nice"].map(
        (program) => `${program} ${RUN}`,
      ),
      ...["find . -exec rm {} \\;", "find . -execdir sh -c 'rm {}' \\;"],
    ],
    unknown: [
      "ls | xargs bash",
      "find . -exec sh -c '{}' \\;",
      "ls | xargs -I {} sh -c 'cd a; {}'",
    ],
    nothing: ["ls | xargs echo rm", "find . -exec ls {} \\;"],
  },
  "an expansion": {
    deletes: [
      ...[`echo $(${RUN})`, `echo "\`${RUN}\`"`, `echo <(${RUN})`, `ls > >(${RUN})`],
      ...[`echo \${x:-$(${RUN})}`, `echo $(( $(${RUN}) ))`, `a[$(${RUN})]=1`, `x=$(${RUN}) ls`],
      ...[`[[ a =~ $(${RUN}) ]]`, `cat <<E\n$(${RUN})\nE`, `cat <<< "$(${RUN})"`],
    ],
    nothing: [`echo '$(${RUN})'`, `cat <<'E'\n$(${RUN})\nE`, `echo \\$(ls)`],
  },
};

for (const [way, { deletes = [], unknown = [], both = [], nothing = [] }] of Object.entries(WAYS)) {
  test(`what bash gets to run is read: ${way}`, () => {
    const cases = [
      ...deletes.map((command) => [command, [DELETES]] as const),
      ...unknown.map((command) => [command, [UNKNOWN]] as const),
      ...both.map((command) => [command, [DELETES, UNKNOWN]] as const),
      ...nothing.map((command) => [command, []] as const),
    ];
    for (const [command, asks] of cases) {
      expect.soft([...everyTimeReasons(command)].sort(), command).toEqual(asks);
      // The same in another shell, which can read none of what the line gets.
      const inside = `bash -c '${command.replaceAll("'", "'\\''")}'`;
      if (asks.length > 0) expect.soft(everyTimeReasons(inside), inside).not.toEqual([]);
    }
  });
}
