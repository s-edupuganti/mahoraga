import { expect, test } from "@playwright/test";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import { SharedRuntimeRefresh } from "../../electron/application/shared-runtime-refresh";

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

function folder() {
  const workspace = { workspaceId: "B", path: "/B" };
  let connected = false;
  let enabled = true;
  const snapshot = (): RuntimeSnapshot => ({
    workspace,
    providers: [
      {
        id: "demo",
        name: "Demo",
        hasAuth: connected,
        authType: connected ? "oauth" : "none",
        authSource: connected ? "oauth" : "none",
        oauthSupported: true,
        apiKeySetupSupported: false,
      },
    ],
    models: [],
    skills: [
      {
        name: "one",
        description: "A skill",
        filePath: "/one/SKILL.md",
        baseDir: "/one",
        source: "local",
        scope: "user",
        enabled,
        disableModelInvocation: false,
        slashCommand: "/skill:one",
      },
    ],
    extensions: [],
    settings: { enableSkillCommands: true, enabledModelPatterns: [] },
  });
  const runtimes = new Map([["B", snapshot()]]);
  const started = barrier();
  const resume = barrier();
  const reads: string[] = [];
  async function beginRead(kind: string) {
    reads.push(kind);
    if (reads.length === 1) {
      started.release();
      await resume.reached;
      reads.push("released");
    }
  }
  const refresh = new SharedRuntimeRefresh(runtimes, {
    async getRuntimeSnapshot() {
      const result = snapshot();
      await beginRead("providers");
      return result;
    },
    async refreshResources() {
      await beginRead("resources");
      // Until Pi finishes reloading, a provider read still sees the old list.
      enabled = false;
      return snapshot();
    },
    async refreshRuntime() {
      throw new Error("Unexpected full reload");
    },
  });
  return {
    refresh,
    runtimes,
    reads,
    started,
    resume,
    signIn() {
      connected = true;
    },
    snapshot,
  };
}

for (const first of ["providers", "resources"] as const) {
  test(`an overlapping sign-in and skill change both reach B when ${first} starts first`, async () => {
    const { refresh, runtimes, reads, started, resume, signIn } = folder();
    const login = () => {
      signIn();
      return refresh.refreshOthers("C", "providers");
    };
    const toggle = () => refresh.refreshOthers("A", "resources");
    const earlier = first === "providers" ? login() : toggle();
    await started.reached;
    const later = first === "providers" ? toggle() : login();
    resume.release();
    await Promise.all([earlier, later]);
    expect(reads).toEqual([first, "released", first === "providers" ? "resources" : "providers"]);
    expect(runtimes.get("B")?.providers[0]?.hasAuth).toBe(true);
    expect(runtimes.get("B")?.skills[0]?.enabled).toBe(false);
  });
}

test("a local change in B during its resource reload gets one fresh read", async () => {
  const { refresh, runtimes, reads, started, resume, signIn, snapshot } = folder();
  const change = refresh.refreshOthers("A", "resources");
  await started.reached;
  signIn();
  runtimes.set("B", snapshot());
  resume.release();
  await change;
  expect(reads).toEqual(["resources", "released", "providers"]);
  expect(runtimes.get("B")?.providers[0]?.hasAuth).toBe(true);
  expect(runtimes.get("B")?.skills[0]?.enabled).toBe(false);
});

test("a queued sign-in leaves a closed folder closed", async () => {
  const { refresh, runtimes, reads, started, resume, signIn } = folder();
  const change = refresh.refreshOthers("A", "resources");
  await started.reached;
  signIn();
  const login = refresh.refreshOthers("C", "providers");
  runtimes.delete("B");
  resume.release();
  await Promise.all([change, login]);
  expect(reads).toEqual(["resources", "released"]);
  expect(runtimes.has("B")).toBe(false);
});
