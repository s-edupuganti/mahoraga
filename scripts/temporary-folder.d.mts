export interface TemporaryFolder {
  readonly path: string;
  readonly prefix: string;
}
export type FolderState = { readonly state: string } | { readonly refusal: string };

export function makeFolder(prefix: string): TemporaryFolder;
export function notOurs(path: string, at?: string): string | undefined;
export function inspectFolder(folder: TemporaryFolder, at?: string): FolderState;
export function removeFolder(folder: TemporaryFolder, before: FolderState): string | undefined;
export function removeQuietFolders(folders: readonly TemporaryFolder[]): void;
export function keepsFolders(): boolean;
export function temporaryFolder(prefix: string): string;
export function releaseFolder(folder: TemporaryFolder): void;
