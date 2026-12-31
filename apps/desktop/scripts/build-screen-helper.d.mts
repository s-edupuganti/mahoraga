interface ScreenDriver {
  readonly version: string;
  readonly archive: string;
  readonly url: string;
  readonly sha256: string;
}
export const screenDriver: ScreenDriver;
export const screenHelperApp: string;
export function isDriverArchive(file: string, checksum?: string): Promise<boolean>;
export function requireScreenHelper(app?: string): void;
export function driverArchive(options?: {
  readonly cached?: string;
  readonly driver?: ScreenDriver;
  readonly download?: (url: string) => Promise<Response>;
}): Promise<string>;
export function buildScreenHelper(options?: {
  readonly app?: string;
  readonly findDriver?: () => Promise<string>;
  readonly fromSource?: boolean;
}): Promise<void>;
