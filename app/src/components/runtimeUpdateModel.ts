import type {
  RuntimeInfo,
  RuntimeInstallSource,
  RuntimeUpdateCapability,
  RuntimeUpdateCheck,
  RuntimeUpdateState,
} from "../protocol";

export type RuntimeUpdateAction = "install" | "update";

export type RuntimeUpdateView = {
  capability: RuntimeUpdateCapability | null;
  source: RuntimeInstallSource | null;
  updatable: boolean;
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
  staleFailure: boolean;
  showProgress: boolean;
};

export function normalizeRuntimeVersion(version: string | null | undefined): string | undefined {
  const cleaned = version?.trim().replace(/^codex-cli\s+/i, "").replace(/^v/i, "").trim();
  return cleaned || undefined;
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

export function runtimeUpdateView(
  runtime: RuntimeInfo,
  check?: RuntimeUpdateCheck | null,
  updateState?: RuntimeUpdateState | null,
): RuntimeUpdateView {
  const capability = runtime.updateCapability ?? check?.updateCapability ?? null;
  const source = runtime.installSource ?? check?.installSource ?? null;
  const updatable = capability === "auto_managed" || capability === "package_manager";
  // Manual binaries are owned by the user; never offer an automated install
  // or update that could overwrite or bypass the selected path.
  const manualProtected = capability === "manual" || source === "custom" ||
    (source === "path" && capability !== "app_external");
  const usable = runtimeUsable(runtime);
  const broken = runtimeBroken(runtime);
  const needsRepair = runtimeNeedsRepair(runtime);
  const latestVersion = check?.latestVersion?.trim() || null;
  const confirmedCheck = usable && runtimeVersionsMatch(runtime.version, latestVersion);
  // Only a detection that happened after the failure can prove the runtime
  // recovered; matching versions alone must not hide an error.
  const failureTarget = updateState?.targetVersion ?? latestVersion;
  const staleFailure = Boolean(
    usable && updateState?.phase === "failed" && runtimeVersionsMatch(runtime.version, failureTarget) &&
    runtimeDetectedAfter(runtime, updateState?.updatedAt),
  );
  const staleCheckError = Boolean(
    check?.error && confirmedCheck && runtimeDetectedAfter(runtime, check?.checkedAt),
  );
  const updateAvailable = Boolean(
    usable && updatable && !manualProtected && check?.updateAvailable && latestVersion && !confirmedCheck,
  );
  const upToDate = Boolean(
    usable && updatable && !manualProtected && latestVersion &&
    runtimeVersionsMatch(runtime.version, latestVersion),
  );
  const checkError = check?.error && !staleCheckError ? check.error : null;
  const hasProgress = Boolean(updateState && (
    updateState.phase !== "idle" || updateState.logs.length > 0 || Boolean(updateState.error)
  ));
  const canRepair = needsRepair && updatable && !manualProtected;
  return {
    capability,
    source,
    updatable,
    manualProtected,
    usable,
    broken,
    needsRepair,
    canRepair,
    repairAction: canRepair ? runtimeUpdateAction(runtime) : null,
    latestVersion,
    updateAvailable,
    upToDate,
    checkError,
    staleFailure,
    showProgress: hasProgress && !staleFailure,
  };
}
