import { CheckIcon, SearchIcon, StarIcon as LucideStarIcon, XIcon } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { t } from "../lib/i18n";
import { runtimeLabel } from "../lib/format";
import {
  configuredEffort,
  formatModelTitle,
  loadFavoriteModels,
  normalizeEffort,
  pickEffortForModel,
  resolveModelChoice,
  runtimeIsUsable,
  saveFavoriteModels,
  searchModelChoices,
  toggleFavoriteModel,
  type FavoriteModelRef,
  type UnifiedModelChoice,
} from "../lib/model-favorites";
import type { Agent, CodexAccount, RuntimeInfo, RuntimeKind } from "../protocol";
import { runtimeCapabilities, supportsAccountIsolation, usesNativeTurnOptions } from "../lib/runtimeCapabilities";
import { RUNTIME_ORDER } from "../lib/runtimeRegistry";
import { cn } from "../lib/cn";
import { activeAgents } from "../lib/entityLifecycle";
import { reasoningName } from "./useCodexComposer";
import { RuntimeIcon } from "./RuntimeIcon";
import { Avatar } from "./ui";
import { useComposerPopover } from "./useComposerPopover";
import { FastBolt } from "./chat/EffortGlyph";
import {
  ComposerPermissionsMenu,
  modeSelectorTitle,
  type PermissionOptionItem,
} from "./chat/ComposerPermissions";
import { Kbd } from "./t3-ui/kbd";
import "./ComposerModelPicker.css";

type RailTab = "favorites" | RuntimeKind;

function modelKey(runtime: RuntimeKind, id: string) {
  return `${runtime}:${id}`;
}

function unavailableModel(runtime: RuntimeKind, id: string): UnifiedModelChoice {
  const { title, provider } = formatModelTitle(runtime, id, "");
  return {
    runtime, id, runtimeName: runtimeLabel[runtime], name: title, rawName: id, provider,
    description: "", efforts: [], codexFast: false, isDefault: false,
  };
}

export function ComposerModelPicker({
  anchor,
  models,
  runtimes,
  accountId,
  accountName,
  refreshControl,
  activeRuntime,
  activeModelId,
  activeEffort,
  codexFast = false,
  isSession,
  sessionRuntime,
  runtimeBusy = false,
  busy = false,
  connected = true,
  hasWorkspace = false,
  hasWorkspaceDefault = false,
  agentDefaultLabel,
  effectivePermissions = [],
  activePermissionMode = "on-request",
  permissionName,
  permissionTitle,
  permissionOptions,
  permissionSelectedLabel,
  permissionDisabled,
  permissionDisabledTitle,
  permissionHint,
  permissionNotice,
  permissionLocked = false,
  onSelectTarget,
  onSaveWorkspaceDefault,
  onResetWorkspaceDefault,
  onSelectPermission,
  onClose,
}: {
  anchor: HTMLElement | null;
  models: UnifiedModelChoice[];
  runtimes: RuntimeInfo[];
  accountId?: string | null;
  accountName?: string;
  refreshControl?: ReactNode;
  activeRuntime?: RuntimeKind;
  activeModelId?: string;
  activeEffort?: string;
  codexFast?: boolean;
  isSession: boolean;
  sessionRuntime?: RuntimeKind;
  runtimeBusy?: boolean;
  busy?: boolean;
  connected?: boolean;
  agentName?: string;
  hasWorkspace?: boolean;
  hasWorkspaceDefault?: boolean;
  agentDefaultLabel?: string;
  effectivePermissions?: string[];
  activePermissionMode?: string;
  permissionName?: (mode: string) => string;
  permissionTitle?: string;
  permissionOptions?: readonly PermissionOptionItem[];
  permissionSelectedLabel?: string;
  permissionDisabled?: boolean;
  permissionDisabledTitle?: string;
  permissionHint?: string;
  permissionNotice?: string;
  permissionLocked?: boolean;
  onSelectTarget: (target: {
    runtime: RuntimeKind;
    modelId: string;
    effort?: string;
    fast?: boolean;
  }) => void;
  onSaveWorkspaceDefault?: (runtime: RuntimeKind, modelId: string, effort?: string) => void;
  onResetWorkspaceDefault?: () => void;
  onSelectPermission?: (mode: string) => void;
  onClose: () => void;
}) {
  const searchInput = useRef<HTMLInputElement>(null);
  const modelList = useRef<HTMLDivElement>(null);
  const effortColumnRef = useRef<HTMLDivElement>(null);
  const popover = useComposerPopover(anchor);
  const composing = useRef(false);
  const listId = useId();
  const [optimisticTarget, setOptimisticTarget] = useState<{
    runtime: RuntimeKind;
    modelId: string;
    effort?: string;
    fast?: boolean;
  } | null>(null);
  const prevBusyRef = useRef(busy);
  useEffect(() => {
    const wasBusy = prevBusyRef.current;
    prevBusyRef.current = busy;
    if (wasBusy && !busy) {
      setOptimisticTarget(null);
    }
  }, [busy]);
  useEffect(() => {
    if (!optimisticTarget || busy) return;
    if (
      optimisticTarget.runtime === activeRuntime &&
      optimisticTarget.modelId === activeModelId &&
      normalizeEffort(optimisticTarget.effort) === normalizeEffort(activeEffort) &&
      (optimisticTarget.fast === undefined || optimisticTarget.fast === codexFast)
    ) {
      setOptimisticTarget(null);
    }
  }, [optimisticTarget, busy, activeRuntime, activeModelId, activeEffort, codexFast]);

  const effectiveRuntime = optimisticTarget?.runtime ?? activeRuntime;
  const effectiveModelId = optimisticTarget?.modelId ?? activeModelId;
  const effectiveEffort = normalizeEffort(optimisticTarget ? optimisticTarget.effort : activeEffort);

  const catalogSelection = useMemo(
    () => effectiveRuntime && effectiveModelId ? resolveModelChoice(models, effectiveRuntime, effectiveModelId) : undefined,
    [effectiveRuntime, effectiveModelId, models],
  );
  const runtimeByKind = useMemo(
    () => new Map(runtimes.map((entry) => [entry.kind, entry])),
    [runtimes],
  );
  const capabilitiesFor = (kind: RuntimeKind | undefined) => runtimeCapabilities(kind, runtimes);
  const refreshKind = runtimes.find((entry) =>
    usesNativeTurnOptions(runtimeCapabilities(entry.kind, runtimes)))?.kind;
  const effectiveFast = catalogSelection?.codexFast === true
    && usesNativeTurnOptions(capabilitiesFor(catalogSelection.runtime))
    ? (optimisticTarget?.fast ?? codexFast)
    : false;
  const activeModel = useMemo(() => {
    if (!effectiveRuntime || !effectiveModelId) return undefined;
    return catalogSelection ?? unavailableModel(effectiveRuntime, effectiveModelId);
  }, [catalogSelection, effectiveRuntime, effectiveModelId]);
  const activeKey = activeModel && modelKey(activeModel.runtime, activeModel.id);

  const [favorites, setFavorites] = useState<FavoriteModelRef[]>(() => loadFavoriteModels(models, undefined, accountId));
  const [railTab, setRailTab] = useState<RailTab>(effectiveRuntime ?? "favorites");
  const [search, setSearch] = useState("");
  const [highlightedKey, setHighlightedKey] = useState<string>();

  const modelByKey = useMemo(
    () => new Map(models.map((entry) => [modelKey(entry.runtime, entry.id), entry])),
    [models],
  );
  const favoriteSet = useMemo(
    () => new Set(favorites.map((entry) => modelKey(entry.runtime, entry.modelId))),
    [favorites],
  );
  const favoriteModels = useMemo(() => favorites.map(({ runtime, modelId }) =>
    modelByKey.get(modelKey(runtime, modelId)) ?? unavailableModel(runtime, modelId),
  ), [favorites, modelByKey]);

  const query = search.trim();
  const visibleModels = useMemo(() => {
    if (!query && railTab === "favorites") return favoriteModels;
    const candidates = new Map(modelByKey);
    for (const entry of favoriteModels) candidates.set(modelKey(entry.runtime, entry.id), entry);
    if (activeModel && activeKey) candidates.set(activeKey, activeModel);
    const choices = [...candidates.values()];
    return query ? searchModelChoices(choices, query) : choices.filter((entry) => entry.runtime === railTab);
  }, [activeKey, activeModel, favoriteModels, modelByKey, query, railTab]);
  const rows = visibleModels.map((model) => ({
    model, key: modelKey(model.runtime, model.id), blocked: modelBlockedReason(model),
  }));
  const selectableRows = rows.filter((row) => !row.blocked);
  const highlighted = selectableRows.find((row) => row.key === highlightedKey)
    ?? (!query ? selectableRows.find((row) => row.key === activeKey) : undefined)
    ?? selectableRows[0];
  const highlightedIndex = highlighted ? rows.indexOf(highlighted) : -1;

  useLayoutEffect(() => {
    searchInput.current?.focus({ preventScroll: true });
  }, [anchor]);

  useLayoutEffect(() => {
    if (highlightedKey !== highlighted?.key) setHighlightedKey(highlighted?.key);
    revealModel(highlightedIndex);
  }, [highlighted?.key, highlightedIndex, highlightedKey, visibleModels]);

  function revealModel(index: number) {
    const list = modelList.current;
    const row = list?.children[index];
    if (!list || !row) return;
    const viewport = list.getBoundingClientRect();
    const option = row.getBoundingClientRect();
    if (option.top < viewport.top) list.scrollTop += option.top - viewport.top;
    else if (option.bottom > viewport.bottom) list.scrollTop += option.bottom - viewport.bottom;
  }

  function focusEffort() {
    const container = effortColumnRef.current;
    const level = container?.querySelector<HTMLElement>(
      '[data-effort-level][aria-checked="true"]:not(:disabled)',
    ) ?? container?.querySelector<HTMLElement>('[data-effort-level]:not(:disabled)');
    level?.focus({ preventScroll: true });
    level?.scrollIntoView({ block: "nearest" });
    return Boolean(level);
  }

  const selectedOrDefaultEffort = pickEffortForModel(activeModel, effectiveEffort);

  function modelAvailabilityReason(model: UnifiedModelChoice): string | undefined {
    if (!connected) return t("连接恢复后可用");
    if (!runtimeIsUsable(runtimeByKind.get(model.runtime))) return t("运行时当前不可用");
    if (!modelByKey.has(modelKey(model.runtime, model.id))) return t("当前不可用");
    return undefined;
  }

  function modelBlockedReason(model: UnifiedModelChoice): string | undefined {
    const unavailable = modelAvailabilityReason(model);
    if (unavailable) return unavailable;
    if (isSession && runtimeBusy && model.runtime !== sessionRuntime) {
      return t("当前回合结束后可切换运行时");
    }
    if (isSession && runtimeBusy && !usesNativeTurnOptions(capabilitiesFor(model.runtime))) {
      return t("当前回合结束后可用");
    }
    return undefined;
  }

  function handleSelectModel(model: UnifiedModelChoice, chosenEffort?: string) {
    if (modelBlockedReason(model) || (chosenEffort !== undefined && !model.efforts.includes(chosenEffort))) return;
    const effort = chosenEffort ?? pickEffortForModel(model, effectiveEffort);
    const nextFast = usesNativeTurnOptions(capabilitiesFor(model.runtime))
      ? model.codexFast
        ? usesNativeTurnOptions(capabilitiesFor(effectiveRuntime))
          ? effectiveFast
          : false
        : false
      : undefined;
    const nextTarget = {
      runtime: model.runtime,
      modelId: model.id,
      effort,
      fast: nextFast,
    };
    setOptimisticTarget(nextTarget);
    const key = modelKey(model.runtime, model.id);
    if (rows.some((row) => row.key === key)) setHighlightedKey(key);
    onSelectTarget(nextTarget);
    if (chosenEffort === undefined) {
      requestAnimationFrame(() => {
        if (!focusEffort()) searchInput.current?.focus({ preventScroll: true });
      });
    }
  }

  function handleSelectFast(nextFast: boolean) {
    if (!activeModel || !usesNativeTurnOptions(capabilitiesFor(activeModel.runtime)) || !activeModel.codexFast
      || modelBlockedReason(activeModel)) return;
    if (nextFast === effectiveFast || (nextFast && !activeModel.codexFast)) return;
    const nextTarget = {
      runtime: activeModel.runtime,
      modelId: activeModel.id,
      effort: selectedOrDefaultEffort,
      fast: nextFast,
    };
    setOptimisticTarget(nextTarget);
    onSelectTarget(nextTarget);
  }

  function handleToggleFavorite(ref: FavoriteModelRef) {
    const next = toggleFavoriteModel(favorites, ref);
    if (railTab === "favorites" && !query && next.length < favorites.length) {
      searchInput.current?.focus({ preventScroll: true });
    }
    setFavorites(next);
    saveFavoriteModels(next, undefined, accountId);
  }

  function changeSearch(value: string) {
    setSearch(value);
    setHighlightedKey(undefined);
    if (modelList.current) modelList.current.scrollTop = 0;
  }

  function selectRailTab(tab: RailTab) {
    setRailTab(tab);
    changeSearch("");
    searchInput.current?.focus({ preventScroll: true });
  }

  function optionId(key: string) {
    return `${listId}-${encodeURIComponent(JSON.stringify(key))}`;
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && /^[1-9]$/.test(event.key)) {
      const model = favoriteModels[Number(event.key) - 1];
      if (model) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) handleSelectModel(model);
      }
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;

    const insideEffort =
      event.target instanceof Node && effortColumnRef.current?.contains(event.target);
    if (insideEffort && effortColumnRef.current) {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        searchInput.current?.focus({ preventScroll: true });
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const rows = Array.from(
          effortColumnRef.current.querySelectorAll<HTMLElement>('[data-effort-row="true"]:not(:disabled)'),
        );
        const index = rows.findIndex((row) => row === document.activeElement);
        if (rows.length > 0 && index >= 0) {
          event.preventDefault();
          const step = event.key === "ArrowDown" ? 1 : -1;
          const next = rows[(index + step + rows.length) % rows.length];
          next?.focus({ preventScroll: true });
        }
        return;
      }
    }

    if (event.target !== searchInput.current) return;
    if (
      event.key === "ArrowRight" &&
      searchInput.current.selectionStart === searchInput.current.selectionEnd &&
      searchInput.current.selectionEnd === search.length &&
      focusEffort()
    ) {
      event.preventDefault();
      return;
    }
    if (highlighted && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const index = selectableRows.indexOf(highlighted);
      const next = (index + step + selectableRows.length) % selectableRows.length;
      setHighlightedKey(selectableRows[next].key);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (highlighted && !event.repeat) handleSelectModel(highlighted.model);
    }
  }

  const activeUnavailable = activeModel ? modelAvailabilityReason(activeModel) : undefined;
  const activeBlocked = activeModel ? modelBlockedReason(activeModel) : undefined;
  const fallbackPermissionOptions: PermissionOptionItem[] = useMemo(() => {
    if (permissionOptions?.length) return [...permissionOptions];
    if (!effectivePermissions.length || !permissionName) return [];
    return effectivePermissions.map((mode) => ({
      value: mode,
      label: permissionName(mode),
      description: permissionName(mode),
      icon: () => null,
    }));
  }, [effectivePermissions, permissionName, permissionOptions]);

  const showSpeedControl = catalogSelection?.codexFast === true
    && usesNativeTurnOptions(capabilitiesFor(catalogSelection.runtime));
  const railRuntime = railTab === "favorites" ? undefined : runtimeByKind.get(railTab);
  const railRefreshable = Boolean(railTab !== "favorites" && railTab === refreshKind);

  return (
    <div
      ref={popover}
      popover="manual"
      tabIndex={-1}
      data-composer-floating-layer="true"
      className="t3-portal dropdown-glass composer-popover composer-model-picker"
      role="dialog"
      aria-label={t("选择模型与思考强度")}
      onKeyDown={handleKeyDown}
    >
      <div className="composer-model-picker__body">
        <div
          className="composer-model-picker__rail"
          role="tablist"
          aria-orientation="vertical"
          aria-label={t("运行时")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={railTab === "favorites" && !query}
            className={`picker-rail-btn${railTab === "favorites" && !query ? " is-active" : ""}`}
            data-tooltip={t("常用模型")}
            aria-label={t("常用模型")}
            onClick={() => selectRailTab("favorites")}
          >
            <LucideStarIcon className="size-4 fill-current" aria-hidden="true" />
          </button>
          <div className="picker-rail-divider" aria-hidden="true" />
          {RUNTIME_ORDER.map((kind) => {
            const info = runtimeByKind.get(kind);
            if (info?.enabled === false) return null;
            const usable = runtimeIsUsable(info);
            const selected = railTab === kind && !query;
            return (
              <button
                key={kind}
                type="button"
                role="tab"
                disabled={!usable}
                aria-selected={selected}
                className={`picker-rail-btn${selected ? " is-active" : ""}`}
                data-tooltip={usable ? runtimeLabel[kind] : info?.detail || t("运行时当前不可用")}
                aria-label={runtimeLabel[kind]}
                onClick={() => selectRailTab(kind)}
              >
                <RuntimeIcon runtime={kind} size={16} />
              </button>
            );
          })}
        </div>

        <div className="composer-model-picker__models">
          <div className="picker-search-wrap">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <input
              ref={searchInput}
              type="text"
              role="combobox"
              aria-expanded={true}
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={highlighted ? optionId(highlighted.key) : undefined}
              className="picker-search-input"
              value={search}
              aria-label={t("搜索模型…")}
              placeholder={t("搜索模型…")}
              onChange={(event) => changeSearch(event.currentTarget.value)}
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={() => {
                composing.current = false;
              }}
            />
            {search ? (
              <button
                type="button"
                className="picker-search-clear"
                aria-label={t("清空")}
                onClick={() => {
                changeSearch("");
                searchInput.current?.focus({ preventScroll: true });
                }}
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
            {refreshKind && (query || railRefreshable || railTab === "favorites") ? (
              refreshControl
            ) : null}
          </div>
          {railRefreshable && (accountName || railRuntime?.modelSource === "cache") ? (
            <div className="picker-catalog-note">
              {accountName ?? t("默认账号")}
              {railRuntime?.modelSource === "cache" ? ` · ${t("本地缓存")}` : ""}
            </div>
          ) : null}
          <div ref={modelList} id={listId} className="picker-model-list" role="listbox" aria-label={t("模型列表")}>
            {rows.length === 0 ? (
              <div className="picker-model-empty">
                {query
                  ? t("没有匹配的模型")
                  : railTab === "favorites"
                    ? t("暂无收藏模型，请在左侧运行时列表中点击星标收藏。")
                    : t("当前运行时暂无可用模型")}
              </div>
            ) : (
              rows.map(({ model: entry, key, blocked }, index) => {
                const id = optionId(key);
                const isActive = key === activeKey;
                const isHighlighted = key === highlighted?.key;
                const starred = favoriteSet.has(key);
                const showShortcut = railTab === "favorites" && !query && index < 9;
                const showCrossRuntime =
                  isSession && sessionRuntime && entry.runtime !== sessionRuntime;
                const source = entry.provider ?? (query || showCrossRuntime ? runtimeLabel[entry.runtime] : undefined);
                return (
                  <div
                    key={key}
                    className="picker-model-row"
                    data-active={isActive || undefined}
                    data-highlighted={isHighlighted || undefined}
                    data-disabled={blocked ? true : undefined}
                    onPointerMove={() => {
                      if (!blocked) setHighlightedKey(key);
                    }}
                  >
                    <button
                      type="button"
                      id={id}
                      role="option"
                      aria-label={[entry.name, runtimeLabel[entry.runtime], entry.provider].filter(Boolean).join(", ")}
                      aria-describedby={blocked ? `${id}-reason` : undefined}
                      aria-selected={isActive}
                      aria-disabled={Boolean(blocked) || undefined}
                      disabled={Boolean(blocked)}
                      className="picker-model-main"
                      data-tooltip={
                        blocked ??
                        (entry.name !== entry.rawName
                          ? `${entry.name} (${entry.rawName})`
                          : entry.description || entry.name)
                      }
                      onClick={() => handleSelectModel(entry)}
                    >
                      <RuntimeIcon runtime={entry.runtime} size={15} className="picker-model-icon" />
                      <span className="picker-model-label">
                        <span className="picker-model-name">{entry.name}</span>
                        {blocked ? <span className="picker-model-reason" id={`${id}-reason`}>{blocked}</span> : null}
                      </span>
                      {source ? <span className="picker-model-runtime-tag" data-tooltip={source}>{source}</span> : null}
                      {isActive ? (
                        <CheckIcon className="picker-model-check size-3.5 shrink-0" aria-hidden="true" />
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className={`picker-star-btn${starred ? " is-starred" : ""}`}
                      aria-label={starred ? t("取消收藏") : t("收藏到常用")}
                      data-tooltip={starred ? t("取消收藏") : t("收藏到常用")}
                      onClick={(event) => {
                        event.stopPropagation();
                        handleToggleFavorite({ runtime: entry.runtime, modelId: entry.id });
                      }}
                    >
                      <LucideStarIcon
                        className={cn("size-3.5", starred && "fill-current")}
                        aria-hidden="true"
                      />
                    </button>
                    {showShortcut ? <Kbd className="picker-shortcut">⌘{index + 1}</Kbd> : null}
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div
          ref={effortColumnRef}
          className="composer-model-picker__effort"
          data-model-picker-effort=""
        >
          <div className="picker-effort-head">
            <span className="picker-effort-title">{t("推理强度")}</span>
            {activeModel ? (
              <span className="picker-effort-model" data-tooltip={activeModel.name} data-tooltip-overflow="">
                {activeModel.name}
              </span>
            ) : null}
          </div>

          <div className="picker-effort-list" role="radiogroup" aria-label={t("推理强度")}>
            {activeBlocked || !activeModel?.efforts.length ? (
              <div className="picker-effort-empty" role="status">{activeBlocked ?? t("没有可选的推理强度")}</div>
            ) : null}
            {activeModel?.efforts.map((effort) => {
              const selected = selectedOrDefaultEffort === effort;
              const isDefaultEffort = activeModel.defaultEffort === effort;
              return (
                <button
                  key={effort}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-effort-row="true"
                  data-effort-level={effort}
                  tabIndex={selected ? 0 : -1}
                  disabled={Boolean(activeBlocked)}
                  data-tooltip={activeBlocked}
                  className={`picker-effort-option${selected ? " is-selected" : ""}`}
                  onClick={() => handleSelectModel(activeModel, effort)}
                >
                  <span className="min-w-0 flex-1 truncate">{reasoningName(effort)}</span>
                  <span className="inline-flex shrink-0 items-center gap-1.5">
                    {!selected && isDefaultEffort ? (
                      <span className="picker-effort-default">{t("默认")}</span>
                    ) : null}
                    {selected ? (
                      <CheckIcon className="picker-model-check size-3.5 shrink-0" aria-hidden="true" />
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>

          {isSession && sessionRuntime && activeModel && activeModel.runtime !== sessionRuntime ? (
            <p className="picker-handoff-note">
              {t("切换后会保留对话。较长的历史会优先交接最初请求和近期消息。")}
            </p>
          ) : null}
        </div>
      </div>

      <div className="composer-model-picker__footer">
        <div className="picker-footer-left">
          {showSpeedControl ? (
            <div
              role="radiogroup"
              aria-label={t("响应速度")}
              className="picker-speed-group flex rounded-lg bg-input/40 p-0.5"
            >
              <button
                type="button"
                role="radio"
                aria-checked={!effectiveFast}
                data-checked={!effectiveFast || undefined}
                disabled={Boolean(activeBlocked)}
                className="picker-speed-segment"
                onClick={() => handleSelectFast(false)}
              >
                {t("标准")}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={effectiveFast}
                data-checked={effectiveFast || undefined}
                disabled={Boolean(activeBlocked) || !catalogSelection.codexFast}
                data-tooltip={activeBlocked ?? (!catalogSelection.codexFast ? t("当前不可用") : undefined)}
                className="picker-speed-segment"
                onClick={() => handleSelectFast(true)}
              >
                <FastBolt filled={effectiveFast} />
                <span>{t("快速")}</span>
              </button>
            </div>
          ) : null}
          {hasWorkspace && onSaveWorkspaceDefault && activeModel ? (
            <button
              type="button"
              className="picker-footer-action"
              disabled={Boolean(activeUnavailable)}
              data-tooltip={activeUnavailable ?? t("将当前模型设为当前工作区下此 Agent 的默认模型")}
              onClick={() => {
                if (activeUnavailable) return;
                onSaveWorkspaceDefault(activeModel.runtime, activeModel.id, selectedOrDefaultEffort);
              }}
            >
              {t("设为工作区默认")}
            </button>
          ) : null}
          {hasWorkspaceDefault && onResetWorkspaceDefault ? (
            <button
              type="button"
              className="picker-footer-action"
              disabled={!connected}
              data-tooltip={agentDefaultLabel
                ? t("清除此工作区覆盖，恢复使用 Agent 默认配置（{0}）", agentDefaultLabel)
                : t("清除此工作区覆盖，恢复使用 Agent 默认配置")}
              onClick={onResetWorkspaceDefault}
            >
              {t("恢复 Agent 默认")}
            </button>
          ) : null}
        </div>
        {fallbackPermissionOptions.length > 0 && onSelectPermission ? (
          <ComposerPermissionsMenu
            variant="picker-footer"
            title={permissionTitle ?? modeSelectorTitle(fallbackPermissionOptions)}
            value={activePermissionMode}
            selectedLabel={
              permissionSelectedLabel ?? permissionName?.(activePermissionMode) ?? activePermissionMode
            }
            options={fallbackPermissionOptions}
            hint={permissionHint}
            notice={permissionNotice}
            locked={permissionLocked}
            disabled={permissionDisabled ?? (!connected || (isSession && runtimeBusy))}
            disabledTitle={permissionDisabledTitle}
            onChange={onSelectPermission}
          />
        ) : null}
      </div>
    </div>
  );
}

export function ComposerAgentPicker({
  anchor,
  agents,
  accounts,
  activeAccountId,
  runtimes,
  activeAgentId,
  disabled = false,
  disabledReason,
  onSelectAgent,
  onClose,
}: {
  anchor: HTMLElement | null;
  agents: Agent[];
  accounts?: CodexAccount[];
  activeAccountId?: string | null;
  runtimes?: RuntimeInfo[];
  activeAgentId?: string;
  disabled?: boolean;
  disabledReason?: string;
  onSelectAgent: (agent: Agent) => void;
  onClose: () => void;
}) {
  const popover = useComposerPopover(anchor);
  const selectableAgents = activeAgents(agents);
  useLayoutEffect(() => {
    popover.current?.focus({ preventScroll: true });
  }, [anchor, popover]);

  return (
    <div
      ref={popover}
      popover="manual"
      data-composer-floating-layer="true"
      className="t3-portal dropdown-glass composer-popover composer-agent-picker"
      tabIndex={-1}
      role="dialog"
      aria-label={t("选择 Agent")}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="composer-agent-picker__head">
        <strong>{t("承担 Agent")}</strong>
        <span>{t("使用所选 Agent 的提示词、技能和默认模型与强度")}</span>
      </div>
      <div className="composer-agent-picker__list" role="listbox" aria-label={t("承担 Agent")}>
        {selectableAgents.map((agent) => {
          const active = agent.id === activeAgentId;
          const accountId = active ? activeAccountId : agent.codexAccountId;
          const account = accounts?.find((entry) => entry.id === accountId);
          const runtime = supportsAccountIsolation(runtimeCapabilities(agent.runtime, runtimes)) && accountId
            ? account?.runtime : runtimes?.find((entry) => entry.kind === agent.runtime);
          const catalogEntry = runtime?.models.find((model) => model.id === agent.model);
          const modelTitle = formatModelTitle(agent.runtime, agent.model, catalogEntry?.name ?? agent.model).title;
          const preferred = configuredEffort(agent);
          const effort = catalogEntry ? pickEffortForModel(catalogEntry, preferred) : preferred;
          return (
            <button
              key={agent.id}
              type="button"
              role="option"
              aria-selected={active}
              disabled={disabled && !active}
              data-tooltip={disabled && !active ? disabledReason : agent.description || agent.name}
              className={`composer-agent-picker__item${active ? " is-selected" : ""}`}
              onClick={() => {
                if (disabled) return;
                onSelectAgent(agent);
                onClose();
              }}
            >
              <Avatar name={agent.name} color={agent.color} />
              <span className="composer-agent-picker__copy">
                <span className="composer-agent-picker__name">{agent.name}</span>
                <span className="composer-agent-picker__meta">
                  <RuntimeIcon runtime={agent.runtime} size={12} />
                  <span>
                    {account?.name ?? runtimeLabel[agent.runtime]} · {modelTitle}
                    {effort ? ` · ${reasoningName(effort)}` : ""}
                  </span>
                </span>
              </span>
              {active ? <CheckIcon className="picker-model-check size-3.5 shrink-0" aria-hidden="true" /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
