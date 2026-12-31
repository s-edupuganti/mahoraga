interface FileOptions {
  readonly entitlements?: string;
  readonly hardenedRuntime?: boolean;
}
interface SigningOptions {
  readonly app: string;
  readonly platform?: string;
  readonly identity?: string;
  readonly identityValidation?: boolean;
  readonly optionsForFile: (file: string) => FileOptions;
}
interface Packager {
  readonly forceCodeSigning?: boolean;
}
export function signingOptions(options: SigningOptions, packager?: Packager): SigningOptions;
export function sign(options: SigningOptions, packager: Packager): Promise<void>;
