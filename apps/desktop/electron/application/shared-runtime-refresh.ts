import type { RuntimeSupervisor } from "@pi-gui/pi-sdk-driver";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import { SerializedActionQueue } from "../windows/action-queue";

export type SharedRuntimeChange = "providers" | "resources" | "full";

export class SharedRuntimeRefresh {
  private readonly queue = new SerializedActionQueue();

  constructor(
    private readonly runtimes: Map<string, RuntimeSnapshot>,
    private readonly supervisor: Pick<
      RuntimeSupervisor,
      "getRuntimeSnapshot" | "refreshResources" | "refreshRuntime"
    >,
  ) {}

  refreshOthers(updatedWorkspaceId: string, change: SharedRuntimeChange): Promise<void> {
    // Sign-in can finish outside the page action queue. Its catalog read must see any
    // resource reload already in progress. Folders within one refresh are independent.
    return this.queue.run(async () => {
      await Promise.all(
        Array.from(this.runtimes, async ([id, previous]) => {
          if (id === updatedWorkspaceId) return;
          try {
            await this.refreshFolder(id, previous, change);
          } catch (error) {
            console.warn("[pi-gui] Could not refresh another folder after a shared change", error);
          }
        }),
      );
    });
  }

  private async refreshFolder(
    id: string,
    previous: RuntimeSnapshot,
    change: SharedRuntimeChange,
  ): Promise<void> {
    const ws = previous.workspace;
    const runtime =
      change === "providers"
        ? await this.supervisor.getRuntimeSnapshot(ws)
        : change === "resources"
          ? await this.supervisor.refreshResources(ws)
          : await this.supervisor.refreshRuntime(ws);
    const current = this.runtimes.get(id);
    if (current === previous) {
      this.runtimes.set(id, runtime);
    } else if (current && change !== "providers") {
      // A local update may have read the old resources. Read the now-loaded state once
      // without replaying extensions, and never replace a later update or a closed folder.
      const fresh = await this.supervisor.getRuntimeSnapshot(current.workspace);
      if (this.runtimes.get(id) === current) this.runtimes.set(id, fresh);
    }
  }
}
