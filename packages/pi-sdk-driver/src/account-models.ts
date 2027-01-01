import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { SessionErrorInfo } from "@pi-gui/session-driver";
import type { RuntimeAuthType } from "@pi-gui/session-driver/runtime-types";
import { BUILT_IN_PROVIDER_IDS } from "./custom-provider-store.js";

const LIST_TIMEOUT_MS = 10_000;

export const ACCOUNT_LIST_PROVIDER = "openai";

interface AccountModels {
  readonly authType: RuntimeAuthType;
  readonly offered?: readonly string[];
  readonly refused: readonly string[];
}

export class AccountModelStore {
  private loaded: Promise<Map<string, AccountModels>> | undefined;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string | undefined) {}

  async excludes(): Promise<
    (providerId: string, authType: RuntimeAuthType, modelId: string) => boolean
  > {
    const accounts = await this.load();
    return (providerId, authType, modelId) => {
      const account = accounts.get(providerId);
      if (account?.authType !== authType) return false;
      return account.refused.includes(modelId) || account.offered?.includes(modelId) === false;
    };
  }

  async setOffered(
    providerId: string,
    authType: RuntimeAuthType,
    offered: readonly string[],
  ): Promise<boolean> {
    const current = await this.current(providerId, authType);
    if (JSON.stringify(current.offered) === JSON.stringify(offered)) return false;
    await this.set(providerId, { ...current, offered });
    return true;
  }

  async addRefused(providerId: string, authType: RuntimeAuthType, modelId: string): Promise<void> {
    const current = await this.current(providerId, authType);
    if (current.refused.includes(modelId)) return;
    await this.set(providerId, { ...current, refused: [...current.refused, modelId] });
  }

  async forget(providerId: string): Promise<void> {
    if ((await this.load()).delete(providerId)) await this.save();
  }

  private async current(providerId: string, authType: RuntimeAuthType): Promise<AccountModels> {
    const account = (await this.load()).get(providerId);
    return account?.authType === authType ? account : { authType, refused: [] };
  }

  private async set(providerId: string, account: AccountModels): Promise<void> {
    (await this.load()).set(providerId, account);
    await this.save();
  }

  private load(): Promise<Map<string, AccountModels>> {
    this.loaded ??= readAccounts(this.filePath);
    return this.loaded;
  }

  private async save(): Promise<void> {
    const { filePath } = this;
    if (!filePath) return;
    const content = `${JSON.stringify(Object.fromEntries(await this.load()), null, 2)}\n`;
    this.writing = this.writing
      .then(async () => {
        await mkdir(dirname(filePath), { recursive: true });
        await writeFile(`${filePath}.tmp`, content);
        await rename(`${filePath}.tmp`, filePath);
      })
      .catch((error: unknown) => {
        console.warn("[pi-gui] Could not save which models the account can use", error);
      });
    await this.writing;
  }
}

export async function listAccountModels(
  runtime: ModelRuntime,
): Promise<readonly string[] | undefined> {
  const known = runtime.getModels(ACCOUNT_LIST_PROVIDER);
  const auth = (await runtime.getAuth(ACCOUNT_LIST_PROVIDER))?.auth;
  const baseUrl = auth?.baseUrl ?? known[0]?.baseUrl;
  if (!auth?.apiKey || !baseUrl || process.env.PI_OFFLINE !== undefined) return undefined;
  const response = await fetch(`${baseUrl}/models`, {
    headers: { Accept: "application/json", Authorization: `Bearer ${auth.apiKey}` },
    signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`OpenAI answered ${response.status} to the model list request`);
  const listed = new Set(accountModelIds(await response.json()));
  const offered = known.filter((model) => listed.has(model.id)).map((model) => model.id);
  return offered.length > 0 ? offered : undefined;
}

function accountModelIds(body: unknown): string[] {
  if (!isRecord(body)) return [];
  const entries = [body.models, body.data].find(Array.isArray) ?? [];
  return entries.filter(isRecord).flatMap((entry) => {
    const id = entry.slug ?? entry.id;
    const shown = entry.visibility === undefined || entry.visibility === "list";
    return typeof id === "string" && shown ? [id] : [];
  });
}

export function describeModelRefusal(
  error: SessionErrorInfo,
  model: { readonly provider: string; readonly id: string; readonly name: string } | undefined,
  runtime: Pick<ModelRuntime, "getProvider" | "isUsingOAuth" | "isUsingSubscription">,
): SessionErrorInfo {
  if (!model || !BUILT_IN_PROVIDER_IDS.has(model.provider)) return error;
  const needsRetention = NEEDS_RETENTION.test(error.message);
  if (!needsRetention && !isModelRefusal(error.message, model.id)) return error;
  const provider = runtime.getProvider(model.provider)?.name ?? model.provider;
  const connection = !runtime.isUsingOAuth(model.provider)
    ? "API key"
    : model.provider === ACCOUNT_LIST_PROVIDER && runtime.isUsingSubscription(model.provider)
      ? "ChatGPT sign-in"
      : "sign-in";
  return {
    ...error,
    message: needsRetention
      ? `${provider} offers ${model.name} only where it may keep data for 30 days. Your organization or workspace has that turned off.`
      : `${provider} says your ${connection} cannot use ${model.name}.`,
    refusedModel: { providerId: model.provider, modelId: model.id },
  };
}

/** Anthropic's words, without the model's name, for an account that keeps no data. */
const NEEDS_RETENTION = /your organization or workspace must have data retention enabled/;

function isModelRefusal(message: string, modelId: string): boolean {
  const namesModel = message.includes(`'${modelId}'`) || message.includes(`\`${modelId}\``);
  return namesModel && /model_not_found|does not exist or you do not have access/.test(message);
}

async function readAccounts(filePath: string | undefined): Promise<Map<string, AccountModels>> {
  if (!filePath) return new Map();
  const saved = await readFile(filePath, "utf8")
    .then((content): unknown => JSON.parse(content))
    .catch(() => undefined);
  if (!isRecord(saved)) return new Map();
  return new Map(
    Object.entries(saved).flatMap(([providerId, account]) =>
      isAccountModels(account) ? [[providerId, account] as const] : [],
    ),
  );
}

function isAccountModels(value: unknown): value is AccountModels {
  return (
    isRecord(value) &&
    (value.authType === "oauth" || value.authType === "api_key" || value.authType === "none") &&
    isStringArray(value.refused) &&
    (value.offered === undefined || isStringArray(value.offered))
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
