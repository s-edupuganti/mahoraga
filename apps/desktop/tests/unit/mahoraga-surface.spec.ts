import { expect, test } from "@playwright/test";
import { everyTimeReasons, undoMarkOf } from "../../contracts/undo-mark";
import { requiredLevel } from "../../electron/mahoraga/levels";
import {
  classifyBash,
  classifyToolCall,
  screenModeFromResult,
  type ScreenMode,
} from "../../electron/mahoraga/surface";

test("file tools are shell steps that read or write", () => {
  for (const toolName of ["read", "grep", "find", "ls"]) {
    expect(classifyToolCall(toolName, {})).toEqual({ surface: "shell", kind: "read" });
  }
  for (const toolName of ["edit", "write"]) {
    expect(classifyToolCall(toolName, {})).toEqual({ surface: "shell", kind: "write" });
  }
});

const READS = [
  "ls -la",
  "git status",
  "git log --oneline -5 | head -3",
  "cat package.json && wc -l README.md",
  "rg TODO src; pwd",
  "find . -name '*.ts' -newer package.json",
  "git diff HEAD~1 -- src",
  "ls;",
  "# what is here\nls\n",
  "ls || pwd",
  "'ls' \"-la\"",
  "grep 'a|b' f",
  'grep "a > b; rm x & c" f',
  "grep 'end$' f",
  'grep "end$" f',
  'grep "(a$|b$)" f',
  "grep '$HOME `x` $(y)' f",
  'grep "\\$HOME" f',
  "grep a\\|b f",
  "cat src/*.ts ~/notes.txt",
  "git show HEAD@{1} stash@{0}",
  "git log HEAD@{2}..HEAD@{1}; pwd",
  "ls 2>/dev/null",
  "ls > /dev/null 2>>/dev/null",
  "ls &>/dev/null",
  "find . -name x 2>'/dev/null' | wc -l",
  "cd x && ls",
  "rg --pretty -tts -g '*.tsx' foo src",
  "rg -tzig -g'*.zip' foo",
  "git log --format='%h %s'",
  "git log -p --no-ext-diff --no-textconv",
  "git ls-files --others --exclude-standard",
  "git diff --text --exit-code",
  "git log --extended-regexp --author='a|b'",
  "date",
  "date -u '+%F %T'",
  "date -v-1d +%F",
  "date -Iseconds",
  "file -b --mime-type a.png",
  "file -- a.png",
];

test("a shell command that only looks is a read", () => {
  for (const command of READS) {
    expect(classifyBash(command), command).toBe("read");
  }
});

const WRITES = [
  "rm -rf build",
  "npm install",
  "echo hi > notes.txt",
  "cat a >> b",
  "ls; rm x",
  "git status && git push",
  "git branch feature",
  "git checkout main",
  "find . -name '*.log' -delete",
  "find . -exec rm {} +",
  "cat $(which node)",
  "ls `pwd`",
  "FOO=1 ls",
  "sleep 5 & ls",
  "sed -i s/a/b/ file",
  "git diff --output=patch.diff",
  "sort -o names.txt names.txt",
  "uniq a.txt b.txt",
  "curl https://example.com",
  "unknowntool --help",
  "",
  "# only a comment",
];

test("a shell command that could change anything is a write", () => {
  for (const command of WRITES) {
    expect(classifyBash(command), command).toBe("write");
  }
});

const HIDDEN_WRITES = [
  'find . "-delete"',
  "find . -d\\elete",
  "find . -del\\\nete",
  "find . -'del'\"ete\"",
  "find . '-exec' touch x {} +",
  'git diff "--output=x"',
  "git diff '--output' x",
  "ls\n'rm' x",
  "'git' push",
];

test("quotes and backslashes do not hide a write", () => {
  for (const command of HIDDEN_WRITES) {
    expect(classifyBash(command), command).toBe("write");
  }
});

const UNCERTAIN = [
  "find . $X",
  'find . "$X"',
  "find . ${X}",
  "find . $'-delete'",
  'find . "$(cat x)"',
  'find . "`cat x`"',
  "find . -{delete,print}",
  "find . -{d..d}elete",
  "find . -{1},delete}",
  "find . -{1}' ',delete}",
  "find *",
  "find . -d*",
  "find . ''-d*",
  "find . ?delete",
  "find . [-]delete",
  "ls 'open",
  'ls "open',
  "ls \\",
  "(ls)",
  "ls &",
  "ls & pwd",
  "ls \\&& pwd",
  "ls |& cat",
  "ls > '/dev/null '",
  "ls > /dev/null > x",
  "ls >& x",
  "ls 2>&1",
  "ls 2>/dev/{null,x}",
  "cat < f",
  "cat <<< x",
  "cat <(rm x)",
  "ls >(rm x)",
  "cat <<EOF\n$(rm x)\nEOF",
  "ls # <<EOF\nrm x\nEOF",
  "find . -name \u00a0 -delete",
  "date\u00a0+%F",
];

test("a command that cannot be read plainly is a write", () => {
  for (const command of UNCERTAIN) {
    expect(classifyBash(command), command).toBe("write");
  }
});

const WRITING_OPTIONS = [
  "find . -execdir touch x ';'",
  "find . -ok touch x ';'",
  "find . -okdir touch x ';'",
  "find . -fprint x",
  "find . -fprint0 x",
  "find . -fprintf x %p",
  "find . -fls x",
  "git diff --ext-diff",
  "git log -p --ext-diff",
  "git show --textconv",
  "git blame --output=x f",
  "git log --show-signature",
  "git log --format=%G?",
  "git log '--pretty=format:%h %+GS'",
  "git show --remerge-diff",
  "git log -p --diff-merges=r",
  "git log --help",
  "git -C sub status",
  "git -c core.fsmonitor=./x.sh status",
  "git -p log",
  "cd sub && git status",
  "rg --pre ./x.sh foo",
  "rg --pre=./x.sh foo",
  "rg --hostname-bin x",
  "rg --hostname-bin=x foo",
  "rg --search-zip foo",
  "rg -iz foo",
  "rg -.z foo",
  "date -s 2020",
  "date --set=2020",
  "date --se 2020",
  "date 010112002027",
  "date '010112002027'>/dev/null",
  "date 010112002027&>/dev/null",
  "date -f %Y 2020",
  "file -C -m x",
  "file -bC -m x",
  "file --compile",
  "file --comp",
  "file -z a.gz",
  "file -p a",
];

test("an option that writes or starts another program makes a reading command a write", () => {
  for (const command of WRITING_OPTIONS) {
    expect(classifyBash(command), command).toBe("write");
  }
});

test("a command classed as a read has no undo mark", () => {
  const all = [...READS, ...WRITES, ...HIDDEN_WRITES, ...UNCERTAIN, ...WRITING_OPTIONS];
  const reads = all.filter((command) => classifyBash(command) === "read");
  expect(reads).toEqual(READS);
  for (const command of reads) {
    expect(undoMarkOf({ toolName: "bash", input: { command } }), command).toBeUndefined();
  }
});

const CLICK = 'tell application "System Events" to tell process "Calculator" to click button 1';

const DRIVES_THE_SCREEN = [
  `osascript -e '${CLICK}'`,
  `open -a Calculator; sleep 1; osascript -e 'tell application "System Events"' -e 'tell process "Calculator" to click button "7" of group 1 of window 1' -e 'end tell'`,
  'osascript -e "tell application \\"System Events\\" to keystroke \\"hi\\""',
  `osascript -e 'tell app "System Events" to key code 36'`,
  `osascript -e 'tell application "System Events" to perform action "AXPress" of button 1 of window 1 of process "Notes"'`,
  `osascript -e 'tell application "System Events" to set frontmost of process "Notes" to true'`,
  `osascript -e 'tell application "Notes" to set bounds of front window to {0, 0, 500, 500}'`,
  `osascript -e 'if true then tell application "System Events" to keystroke return'`,
  'osascript <<EOF\ntell application "TextEdit"\n  activate\n  make new document\n  set text of front document to "Hello"\nend tell\nEOF',
  'osascript <<\'APPLESCRIPT\' && echo done\ntell application "System Events"\n\tkeystroke "n" using command down\nend tell\nAPPLESCRIPT',
  'osascript - <<EOF\ntell application "System Events"\n  tell process "TextEdit"\n    set value of text area 1 of scroll area 1 of window 1 to "Hi"\n  end tell\nend tell\nEOF',
  `osascript <<< '${CLICK}'`,
  `echo '${CLICK}' | osascript`,
  `cat > /tmp/a.scpt <<EOF\n${CLICK}\nEOF\nosascript /tmp/a.scpt`,
  `osascript -l JavaScript -e 'Application("System Events").processes["Notes"].windows[0].buttons[0].click()'`,
  `osascript -l JavaScript -e 'Application("System Events").keyCode(36)'`,
  `bash -c "osascript -e 'tell application \\"System Events\\" to keystroke tab'"`,
  `if true; then /usr/bin/osascript -e '${CLICK}'; fi`,
  `timeout 5 osascript -e '${CLICK}'`,
  `osascript -e '${CLICK}' && touch x`,
  `osascript -e "$(cat <<'EOF'\n${CLICK}\nEOF\n)"`,
  `SCRIPT='${CLICK}'; osascript -e "$SCRIPT"`,
  "cliclick c:100,200",
  "/opt/homebrew/bin/cliclick -r m:10,20 w:100 t:'hello'",
  "sleep 1 && cliclick kp:return",
  "cliclick -f steps.txt",
  `screencapture -x a.png; osascript -e '${CLICK}'`,
];

test("a command that clicks, types or controls another app is a shell step that drives", () => {
  for (const command of DRIVES_THE_SCREEN) {
    const input = { command };
    expect(classifyToolCall("bash", input), command).toEqual({ surface: "shell", kind: "drive" });
    expect(undoMarkOf({ toolName: "bash", input }), command).toBe("Acts in a live app");
    expect(everyTimeReasons(command), command).toEqual([]);
  }
});

const CAPTURES_THE_SCREEN = [
  "screencapture -x /tmp/screen.png",
  "/usr/sbin/screencapture -c",
  "sudo screencapture a.png",
  "sh -c 'screencapture a.png'",
  `osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'; screencapture -x a.png`,
];

test("a command that captures the screen is told apart, and still needs the write level", () => {
  for (const command of CAPTURES_THE_SCREEN) {
    const { surface, kind } = classifyToolCall("bash", { command });
    expect({ surface, kind }, command).toEqual({ surface: "shell", kind: "capture" });
    expect(requiredLevel(kind)).toBe("write");
    expect(everyTimeReasons(command), command).toEqual([]);
  }
  const input = { command: "screencapture -x a.png" };
  expect(undoMarkOf({ toolName: "bash", input })).toBeUndefined();
  expect(
    undoMarkOf({ toolName: "bash", input: { command: "screencapture a.png; rm b.png" } }),
  ).toBe("Deletes files");
});

const LEAVES_THE_SCREEN_ALONE = [
  `osascript -e 'display notification "Click here to keystroke" with title "Build"'`,
  `osascript -e 'tell application "System Events" to display dialog "Click OK, then set text of it to x"'`,
  `osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`,
  `osascript -e 'tell application "System Events"' -e 'set frontApp to name of first application process whose frontmost is true' -e 'end tell' -e 'return frontApp'`,
  'osascript <<EOF\nset found to {}\ntell application "Safari"\n  repeat with w in windows\n    set end of found to name of w\n  end repeat\nend tell\nreturn found\nEOF',
  'osascript <<EOF\n-- click button 1\n(* keystroke "x"\nclick button 2 *)\ntell application "Music" to get player state\nEOF',
  `osascript -e 'tell application "Calculator" to activate'`,
  "osascript -e 'set volume output volume 20'",
  "osascript -e 'click'",
  "osascript steps.scpt",
  "make app && osascript steps.scpt",
  `osascript -e 'tell application "Notes" to get name of note 1' && git commit -m 'Tell the app to click'`,
  "open -a Calculator",
  "cliclick p",
  "cliclick -V",
  "man cliclick > notes.txt",
  "which screencapture > x",
  `echo '${CLICK}' > click.applescript`,
  `cat > click.applescript <<EOF\n${CLICK}\nEOF`,
  `git commit -m 'Use osascript, cliclick c:1,2 and screencapture'`,
  "npm install # then screencapture a.png",
];

test("a command that only names these, notifies or reads stays an ordinary write", () => {
  for (const command of LEAVES_THE_SCREEN_ALONE) {
    expect(classifyBash(command), command).toBe("write");
    expect(undoMarkOf({ toolName: "bash", input: { command } }), command).toBeUndefined();
  }
  for (const command of [`grep -rn '${CLICK}' .`, "which cliclick", "echo screencapture"]) {
    expect(classifyBash(command), command).toBe("read");
  }
});

test("bash is classified by its command, and a missing command counts as a write", () => {
  expect(classifyToolCall("bash", { command: "git status" })).toEqual({
    surface: "shell",
    kind: "read",
  });
  expect(classifyToolCall("bash", { command: "npm test" })).toEqual({
    surface: "shell",
    kind: "write",
  });
  expect(classifyToolCall("bash", {})).toEqual({ surface: "shell", kind: "write" });
  expect(classifyToolCall("bash", { command: 7 })).toEqual({ surface: "shell", kind: "write" });
});

const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;

test("looking at the screen needs no more than the look level", () => {
  for (const tool of ["observe", "decide", "task_status", "tasks", "stop"]) {
    expect(classifyToolCall(screen(tool), {}), tool).toEqual({
      surface: "screen",
      kind: "observe",
    });
  }
});

test("changing the screen mode counts as the most that mode can do", () => {
  const kinds = { "dry-run": "point", guide: "point", background: "act", drive: "drive" } as const;
  for (const [mode, kind] of Object.entries(kinds)) {
    expect(classifyToolCall(screen("set_mode"), { mode }), mode).toEqual({
      surface: "screen",
      kind,
    });
  }
  expect(classifyToolCall(screen("set_mode"), { mode: "turbo" }).kind).toBe("drive");
  expect(classifyToolCall(screen("set_mode"), {}).kind).toBe("drive");
});

test("a screen action counts as what the current mode lets it do", () => {
  for (const tool of ["act", "point", "run_task"]) {
    expect(classifyToolCall(screen(tool), {}, "guide"), tool).toEqual({
      surface: "screen",
      kind: "point",
    });
    expect(classifyToolCall(screen(tool), {}, "background").kind, tool).toBe("act");
    expect(classifyToolCall(screen(tool), {}, "drive").kind, tool).toBe("drive");
  }
});

test("with the mode unknown, a screen action counts as driving", () => {
  for (const tool of ["act", "point", "run_task"]) {
    expect(classifyToolCall(screen(tool), {}).kind, tool).toBe("drive");
  }
});

const act = (lines: unknown, mode?: ScreenMode) =>
  classifyToolCall(screen("act"), { lines }, mode).kind;
const MODES = [undefined, "dry-run", "guide", "background", "drive"] as const;

const POINTING_LINES = [
  "point 10 20",
  'point 10.5, 20 "Here"',
  'point #12 "Send"',
  "  Point\t10 20",
  "box 1 2 3 4",
  "rect 1 2 3 4",
  "rectangle 1 2 3 4",
  "highlight 1 2 3 4 color=red",
  "circle #3",
  "ellipse 1 2 3 4",
  "oval 1 2 3 4",
  "line 1 2 3 4",
  'arrow 1 2 3 4 "click 5 6"',
  "stroke 1 2 3 4 5 6",
  "polyline 1 2 3 4",
  "step 1 10 20",
  "badge 1 10 20",
  'label 1 2 "Delete"',
  'card 1 2 "One\\nTwo"',
  'callout 1 2 "x"',
  'text 1 2 "type this"',
  "pen 1 2 3 4",
  "marker 1 2 3 4",
  "highlighter 1 2 3 4",
  "erase @a",
  "eraser @a",
  "CLEAR",
  'answer "open it"',
  "ink circle 1 2 3",
  "wait 500",
  "sleep 500",
  "inspect 1 2 3 4",
  'say "click it"',
  'note "x"',
  'done "x"',
  "finish",
];

test("lines that only draw, point or do nothing need the point level in every mode", () => {
  for (const mode of MODES) {
    for (const line of POINTING_LINES) expect(act([line], mode), `${mode} ${line}`).toBe("point");
    expect(act(POINTING_LINES, mode)).toBe("point");
  }
});

const ACTING_LINES = [
  "click 10 20",
  "click #3",
  "Click 10 20",
  "click(10, 20)",
  "rightclick 1 2",
  "right_click 1 2",
  "double 1 2",
  "doubleclick 1 2",
  "dblclick 1 2",
  "move 1 2",
  "hover 1 2",
  "mouse_move 1 2",
  "drag 1 2 3 4",
  "scroll 1 2 0 5",
  'type "hi"',
  'type #3 "hi"',
  'write "hi"',
  "press enter",
  "press #3",
  "key enter",
  "hotkey cmd+s",
  "keypress enter",
  "hold cmd",
  "hold mouse",
  "release mouse",
  "release all",
  "focus #3",
  'open "Safari"',
  "copy 1 2 300 400",
  'task add "Send it"',
  "task activate 3",
  "task done 3",
];

const UNCLEAR_LINES = [
  // A phrase goes to Freefall's pointer lane, where another model writes lines that can click.
  'point "Click the Apply button"',
  "point 'Apply'",
  'point"Apply"',
  "point Click Apply",
  "point: Apply",
  "point “10 20”",
  "point",
  "point 10",
  "point 10 down",
  "point 10 20px",
  "point #",
  "point #x",
  "point 1 2`",
  "  point #2`",
  "point \u001C1 2",
  "ink clear`",
  "point\u00a010 20",
  "ink",
  'ink point "Apply"',
  "ink point 1 2",
  "ink click 1 2",
  "ink ink circle 1 2 3",
  "point 1 2\nclick 3 4",
  "point 1 2\rclick 3 4",
  "point 1 2\u2028click 3 4",
  "clear\n",
  "\nclear",
  "",
  " ",
  "# point 1 2",
  "// point 1 2",
  "- point 1 2",
  "1. point 1 2",
  "`point 1 2`",
  "```",
  "point(1, 2)",
  "circle(1, 2, 3)",
  "circle_click 1 2",
  "circles 1 2 3",
  "clear; click 1 2",
  "clear,click 1 2",
  "wait\u00a0500",
  "waıt 500",
  "teleport 1 2",
  "constructor",
  "\ufeffclear",
];

test("every other line keeps the level of the mode, alone or beside a drawing", () => {
  const today = {
    "dry-run": "point",
    guide: "point",
    background: "act",
    drive: "drive",
  } as const;
  for (const mode of MODES) {
    const kind = mode ? today[mode] : "drive";
    for (const line of [...ACTING_LINES, ...UNCLEAR_LINES]) {
      for (const lines of [
        [line],
        ["point 1 2", line],
        [line, "wait 5"],
        ["clear", line, "clear"],
      ]) {
        expect(act(lines, mode), `${mode} ${JSON.stringify(lines)}`).toBe(kind);
      }
    }
  }
});

test("lines that are not a list of text keep the level of the mode", () => {
  for (const lines of [undefined, null, [], "point 1 2", '["point 1 2"]', { 0: "clear" }]) {
    expect(act(lines, "drive")).toBe("drive");
    expect(act(lines)).toBe("drive");
  }
  for (const line of [7, null, ["clear"], { toString: () => "clear" }]) {
    expect(act(["clear", line], "background")).toBe("act");
  }
});

test("handing work to Freefall's own model is judged by the mode, whatever the words", () => {
  for (const [tool, input] of [
    ["point", { instruction: "point 10 20" }],
    ["point", { instruction: "clear", lines: ["clear"] }],
    ["run_task", { text: "point 10 20", lines: ["clear"] }],
    ["something_new", { lines: ["clear"] }],
  ] as const) {
    expect(classifyToolCall(screen(tool), input, "drive").kind, tool).toBe("drive");
    expect(classifyToolCall(screen(tool), input).kind, tool).toBe("drive");
  }
});

test("a task that names its own mode is judged by that mode", () => {
  expect(classifyToolCall(screen("run_task"), { mode: "drive" }, "guide").kind).toBe("drive");
  expect(classifyToolCall(screen("run_task"), { mode: "guide" }, "drive").kind).toBe("point");
  expect(classifyToolCall(screen("run_task"), { mode: "turbo" }, "guide").kind).toBe("drive");
});

test("a screen tool this app has never heard of counts as driving", () => {
  expect(classifyToolCall(screen("teleport"), {}, "guide")).toEqual({
    surface: "screen",
    kind: "drive",
  });
  expect(classifyToolCall("mcp__freefall__other", {}, "guide").kind).toBe("drive");
});

test("pi's script and search tools are chat steps that only read", () => {
  for (const toolName of ["codemode", "tool_search"]) {
    expect(classifyToolCall(toolName, {}), toolName).toEqual({ surface: "chat", kind: "read" });
  }
});

test("any other tool is a chat step that may change something", () => {
  for (const toolName of [
    "send_message_to_thread",
    "mcp__github__create_issue",
    "mcp__freefallx__freefall_observe",
  ]) {
    expect(classifyToolCall(toolName, {}), toolName).toEqual({ surface: "chat", kind: "write" });
  }
  expect(classifyToolCall("bash", {})).toEqual({ surface: "shell", kind: "write" });
  expect(classifyToolCall("powershell", { command: "ls" })).toEqual({
    surface: "shell",
    kind: "write",
  });
});

test("the screen mode is read from what Freefall reports", () => {
  expect(screenModeFromResult([{ type: "text", text: '{"mode": "guide", "seq": 4}' }])).toBe(
    "guide",
  );
  expect(
    screenModeFromResult([
      { type: "image", data: "", mimeType: "image/jpeg" },
      { type: "text", text: '{"mode":"background"}' },
    ]),
  ).toBe("background");
  expect(screenModeFromResult([{ type: "text", text: '{"mode": "turbo"}' }])).toBeUndefined();
  expect(screenModeFromResult([{ type: "text", text: "not json" }])).toBeUndefined();
  expect(screenModeFromResult([{ type: "text", text: '"guide"' }])).toBeUndefined();
  expect(screenModeFromResult([])).toBeUndefined();
});

test("the fast screen tools start as a look; their inner Freefall calls carry the real decision", () => {
  for (const toolName of ["screen_do", "screen_task"]) {
    for (const mode of [undefined, "drive"] as const) {
      expect(classifyToolCall(toolName, { lines: ["click 1 2"] }, mode)).toEqual({
        surface: "screen",
        kind: "observe",
      });
    }
  }
});
