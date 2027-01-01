import type { PiDesktopApi } from "../../../contracts/ipc";

export interface WorkspaceFileList {
  /** Null until the folder was read for the first time. */
  readonly files: readonly string[] | null;
  /** The last reading did not work, so `files` may be old. */
  readonly failed: boolean;
}

interface Folder {
  list: WorkspaceFileList;
  /** Somebody waits for a reading that has not begun. */
  asked: boolean;
  reading: Promise<void> | undefined;
  readonly listeners: Set<() => void>;
}

const UNREAD: WorkspaceFileList = { files: null, failed: false };
const MAX_FOLDERS = 20;

/**
 * The files of each folder this window has looked at. Files, @ and "Go to file" share one list, and
 * the last one shows at once while a folder is read again.
 */
export class WorkspaceFileLists {
  private readonly folders = new Map<string, Folder>();

  constructor(private readonly read: (workspaceId: string) => Promise<readonly string[]>) {}

  get(workspaceId: string): WorkspaceFileList {
    return this.folders.get(workspaceId)?.list ?? UNREAD;
  }

  subscribe(workspaceId: string, listener: () => void): () => void {
    const { listeners } = this.folder(workspaceId);
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  /** Reads a folder that nobody has read, so that the first look at it does not wait. */
  prepare(workspaceId: string): void {
    if (!this.folder(workspaceId).reading) this.refresh(workspaceId);
  }

  /**
   * Reads a folder again. Those who ask in the same moment share one reading, and so do all who ask
   * while another one goes on: that one may have passed the newest file, so one more follows it.
   */
  refresh(workspaceId: string): void {
    const folder = this.folder(workspaceId);
    if (folder.asked) return;
    folder.asked = true;
    folder.reading = (folder.reading ?? Promise.resolve()).then(async () => {
      folder.asked = false;
      const { files } = folder.list;
      try {
        const found = await this.read(workspaceId);
        // The same list is the same object, so that nothing is drawn again.
        this.publish(folder, {
          files: files && isSameList(files, found) ? files : found,
          failed: false,
        });
      } catch (error) {
        console.error("[renderer] listWorkspaceFiles failed", error);
        this.publish(folder, { files, failed: true });
      }
    });
  }

  private publish(folder: Folder, list: WorkspaceFileList): void {
    if (folder.list.files === list.files && folder.list.failed === list.failed) return;
    folder.list = list;
    for (const listener of folder.listeners) listener();
  }

  private folder(workspaceId: string): Folder {
    let folder = this.folders.get(workspaceId);
    if (!folder) {
      folder = { list: UNREAD, asked: false, reading: undefined, listeners: new Set() };
      this.folders.set(workspaceId, folder);
      for (const [id, { listeners }] of this.folders) {
        if (this.folders.size <= MAX_FOLDERS) break;
        if (listeners.size === 0 && id !== workspaceId) this.folders.delete(id);
      }
    }
    return folder;
  }
}

function isSameList(before: readonly string[], now: readonly string[]): boolean {
  return before.length === now.length && before.every((path, index) => path === now[index]);
}

let shared: WorkspaceFileLists | undefined;

export function workspaceFileLists(api: PiDesktopApi): WorkspaceFileLists {
  shared ??= new WorkspaceFileLists((workspaceId) => api.listWorkspaceFiles(workspaceId));
  return shared;
}
