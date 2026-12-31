export const screenDriver: {
  readonly version: string;
  readonly archive: string;
  readonly url: string;
  readonly sha256: string;
};
export const screenHelperApp: string;
export function isDriverArchive(file: string, checksum?: string): Promise<boolean>;
export function requireScreenHelper(app?: string): void;
