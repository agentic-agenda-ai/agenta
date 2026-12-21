import type { ModeSwitchScope } from "../protocol";

export type AgentPermissionChoice = {
  value: string;
  name?: string | null;
  description?: string | null;
  disabled?: boolean;
  switchScope?: ModeSwitchScope;
  elevated?: boolean;
};

export type AgentPermissionCatalog = {
  options?: ReadonlyArray<{
    id?: string;
    category?: string;
    choices?: ReadonlyArray<AgentPermissionChoice>;
  }>;
};

export type AgentPermissionModeOption = {
  value: string;
  choice?: AgentPermissionChoice;
  historical: boolean;
  elevated: boolean;
  disabled: boolean;
};

export function modeChoicesFromCatalog(catalog: AgentPermissionCatalog | undefined): AgentPermissionChoice[] {
  const mode = catalog?.options?.find((option) => option.category === "mode");
  if (!mode || !Array.isArray(mode.choices)) return [];
  // Keep every reported mode in provider order. New runtime modes must be
  // visible and selectable without an Agenta-side allowlist.
  return mode.choices.filter((choice) => typeof choice?.value === "string" && choice.value.trim().length > 0);
}

export function agentPermissionModeOptions(
  choices: ReadonlyArray<AgentPermissionChoice> | undefined,
  current: string | undefined,
  isElevated: (value: string) => boolean = () => false,
): AgentPermissionModeOption[] {
  if (!choices?.length) return [];
  const options: AgentPermissionModeOption[] = choices.map((choice) => ({
    value: choice.value,
    choice,
    historical: false,
    elevated: Boolean(choice.elevated) || isElevated(choice.value),
    disabled: choice.disabled === true,
  }));
  const normalized = current?.trim();
  if (normalized && !options.some((option) => option.value === normalized)) {
    // Saved history or a mode from a newer runtime must stay visible instead
    // of disappearing or promoting the first catalog choice.
    options.push({
      value: normalized,
      historical: true,
      elevated: isElevated(normalized),
      disabled: false,
    });
  }
  return options;
}

export function resolvePermissionModeChoice(
  mode: string | undefined,
  choices: ReadonlyArray<AgentPermissionChoice> | undefined,
): { mode: string | undefined; choice: AgentPermissionChoice | undefined; unsupported: boolean } {
  const normalized = mode?.trim() || undefined;
  const choice = normalized ? choices?.find((entry) => entry.value === normalized) : undefined;
  return {
    mode: normalized,
    choice,
    unsupported: Boolean(normalized && choices?.length && !choice),
  };
}

export type DefaultPermissionModeChange =
  | { include: false }
  | { include: true; value: string | null };

export function defaultPermissionModeChange(input: {
  isCreate: boolean;
  initialMode: string | undefined;
  initialRuntime: string;
  runtime: string;
  selectedMode: string | undefined;
  dirty: boolean;
}): DefaultPermissionModeChange {
  const normalized = input.selectedMode?.trim() || undefined;
  if (input.isCreate) {
    return normalized === undefined ? { include: false } : { include: true, value: normalized };
  }
  const runtimeChanged = input.runtime !== input.initialRuntime;
  if (!input.dirty && !runtimeChanged) return { include: false };
  // Clearing is an explicit null so the daemon can distinguish it from an
  // omitted field that leaves the saved default untouched.
  return { include: true, value: normalized ?? null };
}
