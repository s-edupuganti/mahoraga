import { readdir, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createSessionViaIpc,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  selectSession,
  type DesktopHarness,
} from "../helpers/electron-app";

const COMPUTER = process.platform === "darwin" ? "Mac" : "computer";

async function findLeaseFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true });
  return entries.filter((entry) => entry.endsWith(".jsonl.lease")).map((entry) => join(dir, entry));
}

async function leaseHolderPid(leasePath: string): Promise<number | undefined> {
  try {
    return (JSON.parse(await readFile(leasePath, "utf8")) as { pid?: number }).pid;
  } catch {
    return undefined;
  }
}

/**
 * Two pi-gui processes (separate user-data dirs, so the single-instance lock
 * does not stop the second) share one pi agent dir. The first holds a thread
 * open; the second must refuse to open it until the first quits.
 */
test("a second pi-gui process cannot open a thread the first one holds", async () => {
  test.setTimeout(120_000);
  const agentDir = await makeUserDataDir("pi-gui-shared-agent-");
  const workspacePath = await makeWorkspace("lease-workspace");
  const title = "Shared lease thread";

  const first = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspacePath],
    agentDir,
    testMode: "background",
  });
  let second: DesktopHarness | undefined;
  try {
    const firstWindow = await first.firstWindow();
    await createSessionViaIpc(firstWindow, workspacePath, title);
    await expect.poll(() => findLeaseFiles(agentDir)).toHaveLength(1);

    second = await launchDesktop(await makeUserDataDir(), {
      initialWorkspaces: [workspacePath],
      agentDir,
      testMode: "background",
    });
    const secondWindow = await second.firstWindow();
    const secondRow = secondWindow.locator(".session-row__select", { hasText: title });
    await expect(secondRow).toBeVisible({ timeout: 20_000 });
    await secondRow.click();
    const [leasePath] = await findLeaseFiles(agentDir);
    const firstPid = first.electronApp.process().pid;
    await expect(secondWindow.getByTestId("composer-error-banner")).toContainText(
      `This thread is open in another copy of the app on this ${COMPUTER} (process ${firstPid}). Close that copy to continue here.`,
    );

    expect(await leaseHolderPid(leasePath)).toBe(firstPid);

    // Once the holder quits its lease is dead, so the thread opens here and
    // this process takes the lease over.
    await first.close();
    await selectSession(secondWindow, title);
    await expect(secondWindow.getByTestId("composer-error-banner")).toHaveCount(0);
    await expect.poll(() => leaseHolderPid(leasePath)).toBe(second.electronApp.process().pid);
  } finally {
    await second?.close();
    await first.close().catch(() => {});
  }
});

async function launchThenQuitWithThread(title: string) {
  const userDataDir = await makeUserDataDir();
  const agentDir = await makeUserDataDir("pi-gui-quit-agent-");
  const workspacePath = await makeWorkspace("lease-quit-workspace");
  const launch = () =>
    launchDesktop(userDataDir, {
      initialWorkspaces: [workspacePath],
      agentDir,
      testMode: "background",
    });
  const harness = await launch();
  try {
    await createSessionViaIpc(await harness.firstWindow(), workspacePath, title);
    await expect.poll(() => findLeaseFiles(agentDir)).toHaveLength(1);
    const [leasePath] = await findLeaseFiles(agentDir);
    const lease = JSON.parse(await readFile(leasePath, "utf8")) as Record<string, unknown>;
    return { agentDir, launch, leasePath, lease };
  } finally {
    await harness.close();
  }
}

async function expectThreadUsable(harness: DesktopHarness, title: string, leasePath: string) {
  const window = await harness.firstWindow();
  await selectSession(window, title);
  await expect.poll(() => leaseHolderPid(leasePath)).toBe(harness.electronApp.process().pid);
  await expect(window.getByTestId("composer-error-banner")).toHaveCount(0);
  await expect(window.getByTestId("composer")).toBeEditable();
}

test("quitting gives up the thread's lease, so the next launch opens it", async () => {
  test.setTimeout(120_000);
  const title = "Quit lease thread";
  const { agentDir, launch, leasePath } = await launchThenQuitWithThread(title);
  expect(await findLeaseFiles(agentDir)).toEqual([]);

  const harness = await launch();
  try {
    await expectThreadUsable(harness, title, leasePath);
  } finally {
    await harness.close();
  }
});

test("the machine, not its hostname, decides whether a leftover lease still holds", async () => {
  test.skip(process.platform === "win32", "Windows leases carry no machine id");
  test.setTimeout(180_000);
  const title = "Leftover lease thread";
  const { launch, leasePath, lease } = await launchThenQuitWithThread(title);
  expect(lease.machineId).toEqual(expect.any(String));

  await test.step("a crashed copy's lease from before a network change is taken over", async () => {
    const crashed = { ...lease, hostname: "Old-Network-Name.local", token: "crashed" };
    await writeFile(leasePath, JSON.stringify(crashed));
    const harness = await launch();
    try {
      await expectThreadUsable(harness, title, leasePath);
    } finally {
      await harness.close();
    }
  });

  const refused = [
    {
      name: "a copy on another computer with the same hostname",
      holder: { hostname: hostname(), machineId: "another-machine" },
      message: `This session is currently open in another pi instance (pid ${process.pid} on host ${hostname()}). Close it there or wait a few minutes to continue here.`,
    },
    {
      name: "the pi CLI on this computer",
      holder: { hostname: "Old-Network-Name.local", surface: "pi-cli" },
      message: `This thread is open in the pi CLI on this ${COMPUTER} (process ${process.pid}). Close it there to continue here.`,
    },
  ];
  for (const { name, holder, message } of refused) {
    await test.step(`${name} keeps the thread`, async () => {
      const held = { ...lease, pid: process.pid, token: "elsewhere", ...holder };
      await writeFile(leasePath, JSON.stringify(held));
      const harness = await launch();
      try {
        const window = await harness.firstWindow();
        await window.locator(".session-row__select", { hasText: title }).click();
        await expect(window.getByTestId("composer-error-banner")).toContainText(message);
      } finally {
        await harness.close();
      }
      expect(JSON.parse(await readFile(leasePath, "utf8"))).toEqual(held);
    });
  }
});
