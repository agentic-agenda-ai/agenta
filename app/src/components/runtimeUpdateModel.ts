import type {
  RuntimeInfo,
  RuntimeInstallSource,
  RuntimeKind,
  RuntimeUpdateCapability,
  RuntimeUpdateCheck,
  RuntimeUpdateState,
} from "../protocol";

export type RuntimeUpdateAction = "install" | "update" | "manage";

const ADOPTABLE_INSTALL_SOURCES: readonly RuntimeInstallSource[] = [
  "npm_global",
  "homebrew",
  "t3_managed",
  "app_bundle",
];

export type RuntimeUpdateView = {
  capability: RuntimeUpdateCapability | null;
  source: RuntimeInstallSource | null;
  updatable: boolean;
  manageable: boolean;
  canManage: boolean;
  manageTargetVersion: string | null;
  manualProtected: boolean;
  usable: boolean;
  broken: boolean;
  needsRepair: boolean;
  canRepair: boolean;
  repairAction: RuntimeUpdateAction | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  upToDate: boolean;
  checkError: string | null;
  staleCheck: boolean;
  staleFailure: boolean;
  showProgress: boolean;
  requestAction: RuntimeUpdateAction | null;
  requestTargetVersion: string | null;
};

export function normalizeRuntimeVersion(version: string | null | undefined): string | undefined {
  const cleaned = version?.trim().replace(/^codex-cli\s+/i, "").replace(/^v/i, "").trim();
  return cleaned || undefined;
}

// The daemon validates target versions with semver rules; never forward a
// display-only runtime label as an install target.
function validRuntimeVersion(version: string | null | undefined): string | null {
  const normalized = normalizeRuntimeVersion(version);
  return normalized && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(normalized) ? normalized : null;
}

export function runtimeVersionsMatch(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const a = normalizeRuntimeVersion(left);
  const b = normalizeRuntimeVersion(right);
  return Boolean(a && b && a === b);
}

export function runtimeUsable(runtime: Pick<RuntimeInfo, "available" | "adapterReady">): boolean {
  return runtime.available && runtime.adapterReady;
}

// A detected path with available=false means the executable exists but the
// runtime failed to start, for example an incomplete package-manager install.
export function runtimeBroken(runtime: Pick<RuntimeInfo, "available" | "path">): boolean {
  return Boolean(runtime.path?.trim()) && !runtime.available;
}

export function runtimeNeedsRepair(
  runtime: Pick<RuntimeInfo, "available" | "adapterReady" | "path">,
): boolean {
  return Boolean(runtime.path?.trim()) && !runtimeUsable(runtime);
}

// The daemon accepts install only while available=false and update otherwise.
export function runtimeUpdateAction(runtime: Pick<RuntimeInfo, "available">): RuntimeUpdateAction {
  return runtime.available ? "update" : "install";
}

// Updates and repairs may replace files sessions are running from, so both
// reuse the active-session confirmation.
export function runtimeUpdateNeedsSessionConfirm(
  runtime: Pick<RuntimeInfo, "available" | "adapterReady" | "path">,
): boolean {
  return runtime.available || runtimeNeedsRepair(runtime);
}

function timestampMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function runtimeDetectedAfter(
  runtime: Pick<RuntimeInfo, "checkedAt">,
  updatedAt: string | null | undefined,
): boolean {
  const checked = timestampMs(runtime.checkedAt);
  const updated = timestampMs(updatedAt);
  return checked !== undefined && updated !== undefined && checked > updated;
}

// A cached check belongs to the installation it was computed for. Ignore it
// when the runtime source/capability changed (for example after managing a
// switch) or when a later probe found a different version than both the
// checked and latest versions.
export function runtimeUpdateCheckStale(
  runtime: Pick<RuntimeInfo, "installSource" | "updateCapability" | "version" | "checkedAt">,
  check?: RuntimeUpdateCheck | null,
): boolean {
  if (!check) return false;
  const source = runtime.installSource ?? null;
  const capability = runtime.updateCapability ?? null;
  if (source && check.installSource && source !== check.installSource) return true;
  if (capability && check.updateCapability && capability !== check.updateCapability) return true;
  const current = normalizeRuntimeVersion(runtime.version);
  const checkedCurrent = normalizeRuntimeVersion(check.currentVersion);
  const latest = normalizeRuntimeVersion(check.latestVersion);
  return Boolean(
    current && checkedCurrent && latest &&
    current !== checkedCurrent && current !== latest &&
    runtimeDetectedAfter(runtime, check.checkedAt),
  );
}

function runtimeCheckTime(check: RuntimeUpdateCheck): number {
  const parsed = Date.parse(check.checkedAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

// Background refreshes can finish after a newer forced check; keep the newest
// snapshot per runtime instead of letting a slow reply overwrite it.
export function mergeRuntimeUpdateChecks(
  current: Partial<Record<RuntimeKind, RuntimeUpdateCheck>>,
  incoming: readonly RuntimeUpdateCheck[] | null | undefined,
): Partial<Record<RuntimeKind, RuntimeUpdateCheck>> {
  if (!Array.isArray(incoming)) return current;
  let next: Partial<Record<RuntimeKind, RuntimeUpdateCheck>> | null = null;
  for (const item of incoming) {
    if (!item || typeof item !== "object" || !item.runtime) continue;
    const existing = (next ?? current)[item.runtime];
    if (existing && runtimeCheckTime(existing) > runtimeCheckTime(item)) continue;
    if (!next) next = { ...current };
    next[item.runtime] = item;
  }
  return next ?? current;
}

export function runtimeUpdateView(
  runtime: RuntimeInfo,
  check?: RuntimeUpdateCheck | null,
  updateState?: RuntimeUpdateState | null,
): RuntimeUpdateView {
  const capability = runtime.updateCapability ?? check?.updateCapability ?? null;
  const source = runtime.installSource ?? check?.installSource ?? null;
  const staleCheck = runtimeUpdateCheckStale(runtime, check);
  const effectiveCheck = staleCheck ? null : check;
  const updatable = capability === "auto_managed" || capability === "package_manager";
  // External installations that the daemon can adopt still report their real
  // source; only an explicit manage action switches them to the managed copy.
  const manageable = capability === "auto_managed" &&
    source !== null && ADOPTABLE_INSTALL_SOURCES.includes(source);
  // Manual binaries are owned by the user; never offer an automated install
  // or update that could overwrite or bypass the selected path.
  const manualProtected = capability === "manual" || source === "custom" ||
    (source === "path" && capability !== "app_external");
  const canManage = manageable && !manualProtected;
  const usable = runtimeUsable(runtime);
  const broken = runtimeBroken(runtime);
  const needsRepair = runtimeNeedsRepair(runtime);
  const latestVersion = effectiveCheck?.latestVersion?.trim() || null;
  const normalizedLatest = normalizeRuntimeVersion(latestVersion);
  const manageTargetVersion = canManage
    ? validRuntimeVersion(normalizedLatest) ?? validRuntimeVersion(runtime.version) ??
      validRuntimeVersion(effectiveCheck?.currentVersion)
    : null;
  const confirmedCheck = usable && runtimeVersionsMatch(runtime.version, latestVersion);
  // Only a detection that happened after the failure can prove the runtime
  // recovered; matching versions alone must not hide an error.
  const failureTarget = updateState?.targetVersion ?? latestVersion;
  const staleFailure = Boolean(
    usable && updateState?.phase === "failed" && runtimeVersionsMatch(runtime.version, failureTarget) &&
    runtimeDetectedAfter(runtime, updateState?.updatedAt),
  );
  const staleCheckError = Boolean(
    effectiveCheck?.error && confirmedCheck && runtimeDetectedAfter(runtime, effectiveCheck?.checkedAt),
  );
  const updateAvailable = Boolean(
    usable && updatable && !manualProtected && effectiveCheck?.updateAvailable && latestVersion && !confirmedCheck,
  );
  const upToDate = Boolean(
    usable && updatable && !manualProtected && latestVersion &&
    runtimeVersionsMatch(runtime.version, latestVersion),
  );
  const checkError = effectiveCheck?.error && !staleCheckError ? effectiveCheck.error : null;
  const hasProgress = Boolean(updateState && (
    updateState.phase !== "idle" || updateState.logs.length > 0 || Boolean(updateState.error)
  ));
  const canRepair = needsRepair && updatable && !manualProtected;
  const repairAction = canRepair ? (canManage ? "manage" : runtimeUpdateAction(runtime)) : null;
  const requestAction: RuntimeUpdateAction | null = canManage ? "manage"
    : canRepair ? repairAction
    : updateAvailable ? "update"
    : !runtime.available && updatable && !manualProtected ? "install"
    : null;
  const requestTargetVersion = requestAction === "manage"
    ? manageTargetVersion
    : requestAction === null ? null : normalizedLatest ?? null;
  return {
    capability,
    source,
    updatable,
    manageable,
    canManage,
    manageTargetVersion,
    manualProtected,
    usable,
    broken,
    needsRepair,
    canRepair,
    repairAction,
    latestVersion,
    updateAvailable,
    upToDate,
    checkError,
    staleCheck,
    staleFailure,
    showProgress: hasProgress && !staleFailure,
    requestAction,
    requestTargetVersion,
  };
}
