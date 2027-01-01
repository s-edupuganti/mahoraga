export type BuildKind = "normal" | "test";
export function readBuildKind(executable: string, platform?: string): Promise<BuildKind>;
export function beforePack(
  context: { readonly targets: readonly { readonly name: string }[] },
  file?: string,
): Promise<void>;
