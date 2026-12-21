import type { CodexAccount, CustomModelConfig, ModelInfo, RuntimeInfo, RuntimeKind } from "../protocol";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { RUNTIME_ORDER } from "./runtimeRegistry.ts";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { runtimeCapabilities, supportsAccountIsolation } from "./runtimeCapabilities.ts";

export { RUNTIME_ORDER };

export type FavoriteModelRef = {
  runtime: RuntimeKind;
  modelId: string;
};

export type UnifiedModelChoice = {
  runtime: RuntimeKind;
  runtimeName: string;
  id: string;
  name: string;
  rawName: string;
  provider?: string;
  description: string;
  efforts: string[];
  defaultEffort?: string;
  codexFast: boolean;
  isDefault: boolean;
};

const FAVORITES_STORAGE_KEY = "agenta.composer.favoriteModels.v1";
const MAX_FAVORITES = 18;

function favoritesKey(accountId?: string | null) {
  return accountId ? `${FAVORITES_STORAGE_KEY}:${accountId}` : FAVORITES_STORAGE_KEY;
}

const aicolateModelLabels = new Map([
  ["deepseek-ai/deepseek-v41-flash-1017-online", "DeepSeek-V4.1-Flash"],
  ["private/kimi-k3.1-pro", "Kimi K3.1 Pro"],
]);

export function decodeModelIdentity(
  _runtime: RuntimeKind | undefined,
  id: string,
): { model: string; provider?: string } {
  if (id.startsWith("[")) {
    try {
      const pair: unknown = JSON.parse(id);
      if (
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === "string" &&
        typeof pair[1] === "string"
      ) {
        return { model: pair[1], provider: pair[0] || undefined };
      }
    } catch {
      // Preserve raw id if it isn't valid JSON pair.
    }
  }
  return { model: id };
}

export function formatModelTitle(
  runtime: RuntimeKind | undefined,
  id: string,
  name: string,
  explicitProvider?: string,
): { title: string; provider?: string } {
  const decoded = decodeModelIdentity(runtime, id);
  const provider = explicitProvider || decoded.provider;
  const rawName = name || decoded.model || id;
  const title =
    (provider === "aicolate" ? aicolateModelLabels.get(decoded.model) : undefined) ?? rawName;
  return { title, provider };
}

export function resolveModelChoice(
  models: readonly UnifiedModelChoice[],
  runtime: RuntimeKind,
  modelId: string,
): UnifiedModelChoice | undefined {
  const exact = models.find((entry) => entry.runtime === runtime && entry.id === modelId);
  if (exact) return exact;

  const identity = decodeModelIdentity(runtime, modelId);
  const matches = models.filter((entry) => {
    if (entry.runtime !== runtime) return false;
    const candidate = decodeModelIdentity(runtime, entry.id);
    return candidate.model === identity.model &&
      (!identity.provider || identity.provider === (candidate.provider ?? entry.provider));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function normalizeModelSearch(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\s_/\p{Pd}]+/gu, " ").trim();
}

export function searchModelChoices(models: readonly UnifiedModelChoice[], search: string): UnifiedModelChoice[] {
  const query = normalizeModelSearch(search);
  if (!query) return [...models];
  const exactId = search.trim().normalize("NFKC").toLowerCase();

  return models.flatMap((entry) => {
    const identity = decodeModelIdentity(entry.runtime, entry.id);
    const names = [entry.name, entry.rawName, entry.id, identity.model].map(normalizeModelSearch);
    const sources = [entry.runtime, entry.runtimeName, entry.provider ?? "", identity.provider ?? ""]
      .map(normalizeModelSearch);
    const fields = [...names, ...sources];
    if (!matchesModel(query, ...fields)) return [];

    const rank = entry.id.normalize("NFKC").toLowerCase() === exactId ? 0 : names.includes(query) ? 1 : 2;
    return [{ entry, rank }];
  }).sort((a, b) => a.rank - b.rank).map(({ entry }) => entry);
}

export function normalizeEffort(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function configuredEffort(
  target: { effort?: string; reasoningEffort?: string | null } | undefined,
): string | undefined {
  return normalizeEffort(target?.reasoningEffort) ?? normalizeEffort(target?.effort);
}

export function mergeCustomModels(
  runtimeModels: readonly ModelInfo[],
  customModels: readonly CustomModelConfig[] | null | undefined,
): ModelInfo[] {
  const result: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const model of runtimeModels) {
    if (!model || model.custom || seen.has(model.id)) continue;
    seen.add(model.id);
    result.push(model);
  }
  for (const custom of customModels ?? []) {
    const id = custom.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = custom.name?.trim();
    result.push({
      id,
      name: name || id,
      custom: true,
      description: "",
      isDefault: false,
      efforts: [],
      defaultEffort: null,
      codexFast: false,
    });
  }
  return result;
}

export function runtimeIsUsable(info: RuntimeInfo | undefined): boolean {
  if (!info || info.enabled === false) return false;
  return info.kind === "fake" || (info.available && info.adapterReady);
}

export function runtimesForAccount(
  runtimes: RuntimeInfo[], accounts: CodexAccount[] | undefined, id?: string | null,
): RuntimeInfo[] {
  if (!id) return runtimes;
  const account = accounts?.find((item) => item.id === id);
  // Never substitute the default account's models during a profile change or removal.
  const other = runtimes.filter((item) =>
    !supportsAccountIsolation(runtimeCapabilities(item.kind, runtimes, accounts)));
  if (!account || runtimes.some((item) => item.kind === account.runtime.kind && item.enabled === false)) return other;
  return [account.runtime, ...other];
}

export function matchesModel(query: string, ...fields: (string | undefined)[]): boolean {
  const normalize = (value: string) => normalizeModelSearch(value).replace(/[. ]+/g, "");
  const values = fields.filter((part): part is string => Boolean(part)).map(normalize);
  return normalizeModelSearch(query).split(" ").every((token) => values.some((value) => value.includes(normalize(token))));
}

export function resolveRuntimeModels(
  runtimes: readonly RuntimeInfo[],
  activeRuntime?: RuntimeKind,
  liveChoices?: ReadonlyArray<{
    id: string;
    name: string;
    description?: string;
    provider?: string;
    codexFast?: boolean;
  }>,
  liveEffort?: { modelId: string; efforts: string[]; currentValue?: string },
): UnifiedModelChoice[] {
  const out: UnifiedModelChoice[] = [];
  const runtimeByKind = new Map(runtimes.map((entry) => [entry.kind, entry]));

  for (const kind of RUNTIME_ORDER) {
    const info = runtimeByKind.get(kind);
    if (!runtimeIsUsable(info) || !info) continue;

    const seen = new Set<string>();
    const catalogById = new Map(info.models.map((entry) => [entry.id, entry]));

    for (const model of info.models) {
      seen.add(model.id);
      const { title, provider } = formatModelTitle(kind, model.id, model.name);
      out.push({
        runtime: kind,
        runtimeName: info.name,
        id: model.id,
        name: title,
        rawName: model.name || model.id,
        provider,
        description: model.description || "",
        efforts: model.efforts.filter((entry) => entry.trim().length > 0),
        defaultEffort: normalizeEffort(model.defaultEffort),
        codexFast: Boolean(model.codexFast),
        isDefault: Boolean(model.isDefault),
      });
    }

    if (kind === activeRuntime && liveChoices?.length) {
      for (const live of liveChoices) {
        if (seen.has(live.id)) continue;
        seen.add(live.id);
        const match = catalogById.get(live.id);
        const { title, provider } = formatModelTitle(kind, live.id, live.name, live.provider);
        out.push({
          runtime: kind,
          runtimeName: info.name,
          id: live.id,
          name: title,
          rawName: live.name || live.id,
          provider,
          description: live.description || match?.description || "",
          efforts: match?.efforts.filter((entry) => entry.trim().length > 0) ?? [],
          defaultEffort: normalizeEffort(match?.defaultEffort),
          codexFast: Boolean(live.codexFast ?? match?.codexFast),
          isDefault: Boolean(match?.isDefault),
        });
      }
    }
  }

  if (liveEffort) {
    const current = out.find((model) => model.runtime === activeRuntime && model.id === liveEffort.modelId);
    if (current) {
      current.efforts = liveEffort.efforts;
      current.defaultEffort = liveEffort.efforts.length > 0
        ? normalizeEffort(liveEffort.currentValue)
        : undefined;
    }
  }
  return out;
}

export function pickEffortForModel(
  model: Pick<ModelInfo, "efforts" | "defaultEffort"> | Pick<UnifiedModelChoice, "efforts" | "defaultEffort"> | undefined,
  preferredEffort?: string | null,
): string | undefined {
  if (!model || !model.efforts.length) return undefined;
  const preferred = normalizeEffort(preferredEffort);
  if (preferred && model.efforts.includes(preferred)) return preferred;
  const fallback = normalizeEffort(model.defaultEffort);
  if (fallback && model.efforts.includes(fallback)) return fallback;
  return model.efforts[0];
}

export function defaultFavoritesForRuntimes(
  models: readonly UnifiedModelChoice[],
): FavoriteModelRef[] {
  return RUNTIME_ORDER.flatMap((runtime) => {
    if (runtimeCapabilities(runtime).modelCatalogSource === "static") return [];
    const available = models.filter((model) => model.runtime === runtime);
    const preferred = available.find((model) => model.isDefault) ?? available[0];
    return preferred ? [{ runtime, modelId: preferred.id }] : [];
  });
}

export function loadFavoriteModels(
  models: readonly UnifiedModelChoice[],
  storage: Pick<Storage, "getItem"> | undefined = typeof localStorage !== "undefined"
    ? localStorage
    : undefined,
  accountId?: string | null,
): FavoriteModelRef[] {
  if (storage) {
    try {
      const raw = storage.getItem(favoritesKey(accountId));
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const clean: FavoriteModelRef[] = [];
          const seen = new Set<string>();
          for (const item of parsed) {
            if (!item || typeof item !== "object" || typeof item.modelId !== "string") continue;
            const runtime = RUNTIME_ORDER.find((kind) => kind === item.runtime);
            if (!runtime || !item.modelId.trim()) continue;
            const key = `${runtime}:${item.modelId}`;
            if (seen.has(key)) continue;
            seen.add(key);
            // A partial catalog does not invalidate a saved favorite.
            clean.push({ runtime, modelId: item.modelId });
            if (clean.length === MAX_FAVORITES) break;
          }
          return clean;
        }
      }
    } catch {
      // Ignore malformed storage and fall back to seeded defaults.
    }
  }
  return defaultFavoritesForRuntimes(models);
}

export function saveFavoriteModels(
  favorites: readonly FavoriteModelRef[],
  storage: Pick<Storage, "setItem"> | undefined = typeof localStorage !== "undefined"
    ? localStorage
    : undefined,
  accountId?: string | null,
) {
  if (!storage) return;
  try {
    storage.setItem(favoritesKey(accountId), JSON.stringify(favorites.slice(0, MAX_FAVORITES)));
  } catch {
    // Best-effort persistence only.
  }
}

export function toggleFavoriteModel(
  favorites: readonly FavoriteModelRef[],
  target: FavoriteModelRef,
): FavoriteModelRef[] {
  const exists = favorites.some(
    (entry) => entry.runtime === target.runtime && entry.modelId === target.modelId,
  );
  if (exists) {
    return favorites.filter(
      (entry) => !(entry.runtime === target.runtime && entry.modelId === target.modelId),
    );
  }
  return [...favorites, target].slice(0, MAX_FAVORITES);
}
