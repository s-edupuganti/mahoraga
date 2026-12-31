import { expect, test } from "@playwright/test";
import { FREEFALL_STOPPED_NOTE } from "../../contracts/screen-outcome";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { undoMarkOf } from "../../contracts/undo-mark";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { CHROME_READ, CHROME_WINDOWS, CLICKED } from "./screen-driver-results";

const bash = (command: string) => undoMarkOf({ toolName: "bash", input: { command } });
const screen = (tool: string, input: unknown = {}) =>
  undoMarkOf({ toolName: `mcp__freefall__freefall_${tool}`, input });

const MARKED: Readonly<Record<string, readonly string[]>> = {
  "Deletes files": [
    "rm notes.txt",
    "rm -rf build",
    "/bin/rm x",
    "\\rm x",
    "rmdir old",
    "unlink x",
    "git clean -fd",
    "git -C repo clean -fdx",
    "find . -name '*.log' -delete",
    "find . -name '*.log' -exec rm {} +",
    "find . -type f -exec rm {} \\;",
    "ls *.log | xargs rm",
    "ls | xargs -n 1 -I {} rm {}",
    "rsync -a --delete a/ b/",
  ],
  "Discards uncommitted changes": [
    "git reset --hard",
    "git reset --hard HEAD~1",
    "git checkout -- src/a.ts",
    "git checkout HEAD -- src/a.ts",
    "git checkout .",
    "git checkout -f main",
    "git switch --discard-changes main",
    "git restore src/a.ts",
    "git restore --staged --worktree a.ts",
    "git -c core.pager=cat reset --hard",
  ],
  "Deletes stashed changes": ["git stash drop", "git stash clear"],
  "Deletes a branch": ["git branch -D old", "git branch --delete --force old"],
  "Rewrites pushed history": [
    "git push --force",
    "git push -f origin main",
    "git push -uf origin main",
    "git push --force-with-lease=main origin main",
    "git push origin +main",
  ],
  "Deletes a pushed branch": ["git push origin --delete old", "git push origin :old"],
  "Publishes commits": ["git push", "git push -u origin feature"],
  "May replace a destination file": ["mv a b", "mv -f a b"],
  "Runs a shell script with unknown effects": [
    "bash cleanup.sh",
    "sh -e ./task",
    "bash cleanup.sh -c info",
  ],
  "May delete files from Python": [
    "python3 -c \"shutil.rmtree('old')\"",
    "python3.12 -c 'os.remove(path)'",
  ],
  "May remove build files": ["make clean", "gmake -C src distclean"],
  "Deletes S3 objects": ["aws --profile test s3 rm s3://example/object"],
  "Deletes cluster resources": ["kubectl -n test delete pod app"],
  "Destroys infrastructure": ["terraform -chdir=infra destroy"],
  "Publishes a container image": ["docker push app", "docker image push app"],
  "Deploys a site": ["vercel deploy --prod"],
  "May send a message": [
    "mail user@example.test",
    "osascript -e 'tell application \"Mail\" to send draft'",
  ],
  "May overwrite files": ["cp -rf a b", "rsync -a a/ b/", "truncate -s 0 a.log"],
  "Sends data to a server": [
    "curl -X POST https://example.com",
    "curl -sXDELETE https://example.com/1",
    "curl --request PUT https://example.com",
    "curl -s -d a=1 https://example.com",
    "curl --json '{}' https://example.com",
    "curl -F file=@a.png https://example.com",
    "curl -T a.png https://example.com",
    "wget --post-data=a=1 https://example.com",
    "wget --method=DELETE https://example.com",
  ],
  "Changes something on GitHub": [
    "gh pr merge 3 --squash",
    "gh release create v1",
    "gh pr -R owner/repo merge 3",
    "gh issue comment 3 --body hi",
    "gh api -X DELETE repos/o/r",
    "gh api repos/o/r/issues -f title=hi",
  ],
  "Publishes a package": ["npm publish", "pnpm -r publish", "npm unpublish pkg"],
  "Acts on another computer": ["ssh host uptime", "scp a host:b", "sftp host"],
  "Runs as administrator": ["sudo ls", "sudo -u root systemctl restart x"],
  "Overwrites a disk or file": [
    "dd if=/dev/zero of=disk.img",
    "mkfs /dev/sda1",
    "mkfs.ext4 /dev/sda1",
  ],
  "Stops running programs": ["kill 123", "kill -9 123", "pkill node", "killall Finder"],
};

for (const [reason, commands] of Object.entries(MARKED)) {
  test(`marked as "${reason}"`, () => {
    for (const command of commands) expect(bash(command), command).toBe(reason);
  });
}

test("a deleting command is found wherever it runs", () => {
  for (const command of [
    "cd build && rm x",
    "true; rm x",
    "ls\nrm x",
    "false || rm x",
    "sleep 1 & rm x",
    "(cd build; rm x)",
    "sudo rm x",
    "sudo -u root rm x",
    "env -i FOO=1 rm x",
    "FOO=1 rm x",
    "timeout 5 rm x",
    "nohup rm x",
    "if [ -f x ]; then rm x; fi",
    "for f in *.log; do rm $f; done",
    "echo $(rm x)",
    'echo "$(rm x)"',
    "echo `rm x`",
    "bash -c 'cd build && rm x'",
    "bash -lc 'rm x'",
    "bash -n -c 'rm x'",
    "bash -lc 'sh -ec \"rm x\"'",
    "sh -ec 'rm x'",
    "eval 'rm x'",
    ">log rm x",
    "ls 2>&1 | xargs rm",
    "cat > a.txt <<'EOF'\nit's text\nEOF\nrm x",
    "ls \\\n  && rm x",
  ]) {
    expect(bash(command), command).toBe("Deletes files");
  }
});

test("every distinct reason in a chain is given once", () => {
  expect(bash("rm a && rm b && git push")).toBe("Deletes files; Publishes commits");
});

test("a command that only mentions a deleting command is not marked", () => {
  for (const command of [
    "echo 'rm -rf build'",
    'echo "run rm x; then git push"',
    "echo rm x",
    "grep -rn 'git push' docs",
    "git commit -m 'rm old files && git push'",
    "ls # rm x",
    "cat > run.sh <<'EOF'\nrm -rf build\ngit push\nEOF",
    "git commit -m \"$(cat <<'EOF'\nDon't rm x\nrm y\nEOF\n)\"",
    "cat <<EOF\nEOF",
    "command -v rm",
    "man rm",
    "ls rm",
    "echo \\; rm",
  ]) {
    expect(bash(command), command).toBeUndefined();
  }
});

test("a command that loses nothing is not marked", () => {
  for (const command of [
    "",
    "touch a.txt",
    "mkdir -p a/b",
    "ls -la | head",
    "npm install",
    "npm run publish",
    "npm publish --dry-run",
    "git status",
    "git add . && git commit -m x",
    "git clean -n",
    "git reset HEAD~1",
    "git checkout main",
    "git checkout -b feature",
    "git restore --staged a.ts",
    "git stash",
    "git stash pop",
    "git branch -d merged",
    "git push --dry-run",
    "find . -name '*.ts'",
    "mv -n a b",
    "mv --no-clobber a b",
    "echo 'make clean'",
    "bash -c 'echo hello'",
    "bash -n cleanup.sh",
    "bash -lc 'echo hello'",
    "python3 -c 'print(1)'",
    "make build",
    "make -n clean",
    "mail -f inbox",
    "aws s3 rm s3://example/object --dryrun",
    "kubectl delete pod app --dry-run=client",
    "aws s3 ls",
    "kubectl get pods",
    "terraform plan",
    "docker images",
    "vercel list",
    "vercel logs --prod",
    "osascript -e 'return 1'",
    "cp a b",
    "rsync -an a/ b/",
    "curl https://example.com",
    "curl -s -o/dev/null https://example.com",
    "curl -X GET https://example.com",
    "curl -G -d q=1 https://example.com",
    "wget https://example.com/a.zip",
    "gh pr view 3",
    "gh pr list",
    "gh api repos/o/r",
    "gh api -X GET search/issues -f q=x",
    "kill -0 123",
    "kill -l",
  ]) {
    expect(bash(command), command).toBeUndefined();
  }
});

test("pi's own file tools and chat tools are not marked", () => {
  for (const toolName of ["read", "grep", "find", "ls", "edit", "write", "codemode"]) {
    expect(undoMarkOf({ toolName, input: { path: "rm", command: "rm x" } }), toolName).toBe(
      undefined,
    );
  }
});

test("a row without a readable command is not marked", () => {
  for (const input of [undefined, null, "rm x", {}, { command: 3 }]) {
    expect(undoMarkOf({ toolName: "bash", input })).toBeUndefined();
  }
});

test("a screen task that names an acting mode acts in a live app", () => {
  expect(screen("run_task", { text: "Send it", mode: "drive" })).toBe("Acts in a live app");
  expect(screen("run_task", { text: "Send it", mode: "background" })).toBe("Acts in a live app");
});

test("a screen action whose mode the row does not say is marked as a maybe", () => {
  const maybe = "May have acted in a live app";
  expect(screen("run_task", { text: "Send it" })).toBe(maybe);
  expect(screen("run_task", { text: "Send it", mode: null })).toBe(maybe);
  expect(screen("act", { lines: ["click 1 2"] })).toBe(maybe);
  expect(screen("point", { instruction: "Click Send" })).toBe(maybe);
  expect(screen("something_new")).toBe(maybe);
  expect(undoMarkOf({ toolName: "mcp__freefall__other", input: {} })).toBe(maybe);
});

test("looking, switching modes and pretend tasks are not marked", () => {
  for (const tool of ["observe", "decide", "task_status", "tasks", "stop"]) {
    expect(screen(tool), tool).toBeUndefined();
  }
  expect(screen("set_mode", { mode: "drive" })).toBeUndefined();
  expect(screen("run_task", { text: "x", mode: "dry-run" })).toBeUndefined();
  expect(screen("run_task", { text: "x", mode: "guide" })).toBeUndefined();
});

const ranIn = (tool: string, screenMode: unknown, input: unknown = {}) =>
  undoMarkOf({
    toolName: `mcp__freefall__freefall_${tool}`,
    input,
    output: {
      content: [{ type: "text", text: "[]" }],
      details: { server: "freefall", screenMode },
    },
    status: "success",
  });

test("a finished screen step is judged by the mode it ran in", () => {
  for (const tool of ["act", "point", "run_task"]) {
    expect(ranIn(tool, "dry-run"), tool).toBeUndefined();
    expect(ranIn(tool, "guide"), tool).toBeUndefined();
    expect(ranIn(tool, "background"), tool).toBe("Acts in a live app");
    expect(ranIn(tool, "drive"), tool).toBe("Acts in a live app");
    expect(ranIn(tool, undefined), tool).toBe("May have acted in a live app");
    expect(ranIn(tool, "something new"), tool).toBe("May have acted in a live app");
  }
  expect(ranIn("run_task", "guide", { mode: null })).toBeUndefined();
  expect(ranIn("run_task", "guide", { mode: "drive" })).toBe("Acts in a live app");
  expect(ranIn("set_mode", "drive")).toBeUndefined();
});

test("a screen step is marked only when Freefall may have run some of it", () => {
  const marked = (lines: string[], mode: string | undefined, ...reply: string[]) =>
    undoMarkOf({
      toolName: "mcp__freefall__freefall_act",
      input: { lines },
      output: {
        content: reply.map((text) => ({ type: "text", text })),
        details: { screenMode: mode },
      },
      status: "success",
    });
  const acts = "Acts in a live app";
  const click = ["click 10 20"];
  const denied = "click 10 20 (denied: risk 1.00 (not confirmed))";
  expect(marked(click, "drive", "click 10 20 (ok)")).toBe(acts);
  expect(marked(click, "drive", denied)).toBeUndefined();
  expect(marked(click, undefined, denied)).toBeUndefined();
  expect(marked(["click 1 2", ...click], "drive", "click 1 2 (ok)", denied)).toBe(acts);
  expect(marked(["move 1 2", ...click], "drive", "move 1 2 (ok)", denied)).toBeUndefined();
  const stopped = "click 10 20 (error: mode_unavailable)";
  expect(marked(click, "drive", stopped, FREEFALL_STOPPED_NOTE)).toBeUndefined();
  expect(
    marked(["click 1 2", ...click], "drive", "click 1 2 (ok)", stopped, FREEFALL_STOPPED_NOTE),
  ).toBe(acts);
  expect(marked(click, undefined, "click 10 20 (ok, simulated)")).toBeUndefined();
  expect(marked(click, "drive", "something unexpected")).toBe(acts);
  expect(marked(click, "drive", "click 10 20 (error: no acknowledgement)")).toBe(acts);
  expect(marked(click, undefined, "something unexpected")).toBe("May have acted in a live app");
});

test("a click that went through is marked, though the saved mode never clicks", () => {
  const marked = (tool: string, input: unknown, mode: string, ...reply: string[]) =>
    undoMarkOf({
      toolName: `mcp__freefall__freefall_${tool}`,
      input,
      output: {
        content: reply.map((text) => ({ type: "text", text })),
        details: { screenMode: mode },
      },
      status: "success",
    });
  const maybe = "May have acted in a live app";
  const click = { lines: ["click 10 20"] };
  for (const mode of ["guide", "dry-run"]) {
    expect(marked("act", click, mode, "click 10 20 (ok)"), mode).toBe(maybe);
    expect(marked("act", click, mode, "click 10 20 (error: no acknowledgement)"), mode).toBe(maybe);
    expect(
      marked(
        "act",
        { lines: ["point 1 2", "click 3 4"] },
        mode,
        "point 1 2 (ok)",
        "click 3 4 (ok)",
      ),
      mode,
    ).toBe(maybe);
    expect(
      marked(
        "act",
        { lines: ["click 1 2", "click 3 4"] },
        mode,
        "click 1 2 (ok)",
        "click 3 4 (denied: risk 1.00)",
      ),
      mode,
    ).toBe(maybe);
    expect(
      marked(
        "point",
        { instruction: "Click Apply" },
        mode,
        "click 1 2 (ok)",
        'point "Click Apply" (pointer done, 1 steps, setup 9 ms)',
      ),
      mode,
    ).toBe(maybe);
    expect(marked("act", click, mode, "click 10 20 (ok, simulated)"), mode).toBeUndefined();
    expect(marked("act", click, mode, "click 10 20 (refused: guide mode never acts)"), mode).toBe(
      undefined,
    );
    for (const reply of ["point 1 2 (ok)", "something unexpected"]) {
      expect(marked("act", { lines: ["point 1 2"] }, mode, reply), mode).toBeUndefined();
    }
  }
  const two = { lines: ["click 1 2", "click 3 4"] };
  expect(marked("act", two, "drive", "click 1 2 (ok, simulated)", "click 3 4 (ok)")).toBe(
    "Acts in a live app",
  );
});

test("a screen step that only drew or pointed is not marked, whatever the mode", () => {
  const marked = (lines: string[], mode: string | undefined, ...reply: string[]) =>
    undoMarkOf({
      toolName: "mcp__freefall__freefall_act",
      input: { lines },
      output: {
        content: reply.map((text) => ({ type: "text", text })),
        details: { screenMode: mode },
      },
      status: "success",
    });
  const point = 'point 10 20 "Here"';
  for (const mode of ["background", "drive", undefined]) {
    expect(marked([point], mode, `${point} (ok)`), mode).toBeUndefined();
    expect(marked(["rect 1 2 3 4", "wait 5"], mode, "rect 1 2 3 4 (ok)", "wait 5 (ok)")).toBe(
      undefined,
    );
    expect(marked([point, "clear"], mode, `${point} (ok)`, "clear (not drawn: paused)")).toBe(
      undefined,
    );
  }
  const acts = "Acts in a live app";
  expect(marked([point, "click 1 2"], "drive", `${point} (ok)`, "click 1 2 (ok)")).toBe(acts);
  // A reply cut short must not hide the click that was asked for.
  expect(marked([point, "click 1 2"], "drive", `${point} (ok)`)).toBe(acts);
  expect(marked(['point "Apply"'], "drive", "click 1 2 (ok)", 'point "Apply" (pointer done)')).toBe(
    acts,
  );
  expect(ranIn("act", "drive", { lines: [point] })).toBeUndefined();
  expect(ranIn("point", "drive", { instruction: "point 10 20" })).toBe(acts);
});

test("a screen step still running is not marked until its mode is known", () => {
  const running = (input: unknown) =>
    undoMarkOf({ toolName: "mcp__freefall__freefall_run_task", input, status: "running" });
  expect(running({ text: "Send it" })).toBeUndefined();
  expect(running({ text: "Send it", mode: "drive" })).toBe("Acts in a live app");
});

async function heldReason(
  level: PermissionLevel,
  hasUI: boolean,
  answerLimitMs?: number,
): Promise<string> {
  let onCall: ((event: unknown, ctx: unknown) => Promise<{ reason: string }>) | undefined;
  const pi = {
    on: (event: string, handler: typeof onCall) => {
      if (event === "tool_call") onCall = handler;
    },
  } as unknown as ExtensionAPI;
  await createMahoragaExtension({
    settings: () => ({ defaultLevel: level, shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
    screen: { subscribe: () => () => undefined },
    answerLimitMs: () => answerLimitMs,
  })(pi);
  const confirm = (_title: string, _message: string, { signal }: { signal?: AbortSignal }) =>
    answerLimitMs === undefined
      ? Promise.resolve(false)
      : new Promise((resolve) => signal?.addEventListener("abort", () => resolve(false)));
  const held = await onCall?.(
    { toolName: "bash", input: { command: "rm x" } },
    {
      cwd: "/project",
      hasUI,
      sessionManager: { getSessionId: () => "thread-1" },
      ui: { confirm },
    },
  );
  return held?.reason ?? "";
}

test("a step the level check held back never ran, so it is not marked", async () => {
  for (const reason of [
    await heldReason("talk", true),
    await heldReason("look", false),
    await heldReason("look", true),
    await heldReason("drive", false),
    await heldReason("drive", true),
    await heldReason("look", true, 5),
  ]) {
    expect(reason).not.toBe("");
    const row = { toolName: "bash", input: { command: "rm x" } };
    const output = { content: [{ type: "text", text: reason }], details: {} };
    expect(undoMarkOf({ ...row, status: "error", output }), reason).toBeUndefined();
    expect(undoMarkOf({ ...row, status: "success", output })).toBe("Deletes files");
  }
});

test("a step that ran and failed stays marked", () => {
  const output = { content: [{ type: "text", text: "rm: b: No such file or directory" }] };
  expect(
    undoMarkOf({ toolName: "bash", status: "error", input: { command: "rm a b" }, output }),
  ).toBe("Deletes files");
});

test("only waiting or drawing never gets an undo mark, but contrary input still does", () => {
  for (const lines of [["wait 100"], ["sleep 10"], ["clear", "point 1 2"]]) {
    for (const mode of ["drive", "guide", "background", undefined]) {
      for (const status of ["running", "error", "success"] as const) {
        for (const reply of [
          "[]",
          "unreadable",
          "wait 100 (error: no acknowledgement)",
          "point 1 2 (unknown)",
        ]) {
          const row = {
            toolName: "mcp__freefall__freefall_act",
            input: { lines },
            status,
            output: { details: { screenMode: mode }, content: [{ type: "text", text: reply }] },
          };
          expect(undoMarkOf(row)).toBeUndefined();
        }
      }
    }
  }
  const screenStep = (lines: string[], reply: string[]) =>
    undoMarkOf({
      toolName: "mcp__freefall__freefall_act",
      input: { lines },
      status: "success",
      output: {
        details: { screenMode: "drive" },
        content: reply.map((text) => ({ type: "text", text })),
      },
    });
  expect(screenStep(["wait 1"], ["click 1 2 (ok)"])).toBeDefined();
  expect(screenStep(["click 1 2"], ["point 1 2 (ok)"])).toBeDefined();
  expect(
    screenStep(
      ["point 1 2", "click 1 2"],
      ["point 1 2 (ok)", "click 1 2 (denied: risk 1.00 (not confirmed))"],
    ),
  ).toBeUndefined();
});

test("a built-in screen step is marked only when it can act", () => {
  const mark = (tool: string, input: unknown = {}, text = "", status = "success" as const) =>
    undoMarkOf({
      toolName: builtInScreenToolName(tool),
      input,
      status,
      output: { content: [{ type: "text", text }] },
    });
  const click = { pid: 1663, window_id: 240, element_token: "s00000001:11" };
  const hover = { tool: "hover", args: { x: 1, y: 2 } };
  expect(mark("list_windows", {}, CHROME_WINDOWS)).toBeUndefined();
  expect(mark("get_window_state", { pid: 1663 }, CHROME_READ)).toBeUndefined();
  expect(mark("get_window_state", { screenshot_out_file: "/tmp/a.png" })).toBeUndefined();
  expect(mark("hover", { x: 1, y: 2 })).toBeUndefined();
  expect(mark("run_steps", { steps: [hover], observe: {} })).toBeUndefined();
  const marked = "May have acted in a live app";
  expect(mark("click", click, CLICKED)).toBe(marked);
  expect(mark("kill_app", { pid: 1 })).toBe(marked);
  expect(mark("run_steps", { steps: [hover, { tool: "click", args: click }] })).toBe(marked);
  expect(mark("summon_dragon")).toBe(marked);
  expect(
    undoMarkOf({ toolName: builtInScreenToolName("click"), input: click, status: "running" }),
  ).toBeUndefined();
});
