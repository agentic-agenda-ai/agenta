import { CheckIcon, SearchIcon, StarIcon as LucideStarIcon, XIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { t } from "../lib/i18n";
import { runtimeLabel } from "../lib/format";
import {
  configuredEffort,
  formatModelTitle,
  loadFavoriteModels,
  matchesModel,
  normalizeEffort,
  pickEffortForModel,
  RUNTIME_ORDER,
  runtimeIsUsable,
  saveFavoriteModels,
  toggleFavoriteModel,
  type FavoriteModelRef,
  type UnifiedModelChoice,
} from "../lib/model-favorites";
import { RefreshCodexButton } from "./ModelControls";
import type { Agent, CodexAccount, RuntimeInfo, RuntimeKind } from "../protocol";
import { cn } from "../lib/cn";
import { reasoningName } from "./useCodexComposer";
import { RuntimeIcon } from "./RuntimeIcon";
import { Avatar } from "./ui";
import { useComposerPopover } from "./useComposerPopover";
import { FastBolt } from "./chat/EffortGlyph";
import { ComposerPermissionsMenu, type PermissionOptionItem } from "./chat/ComposerPermissions";
import { Kbd } from "./t3-ui/kbd";
import "./ComposerModelPicker.css";

type RailTab = "favorites" | RuntimeKind;

function modelKey(runtime: RuntimeKind, id: string) {
  return `${runtime}:${id}`;
}

export function ComposerModelPicker({
  anchor,
  models,
  runtimes,
  accountId,
  accountName,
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
  const effectiveFast = optimisticTarget?.fast ?? codexFast;

  const [favorites, setFavorites] = useState<FavoriteModelRef[]>(() => loadFavoriteModels(models, undefined, accountId));
  const [railTab, setRailTab] = useState<RailTab>(effectiveRuntime ?? "favorites");
  const [search, setSearch] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  const modelByKey = useMemo(
    () => new Map(models.map((entry) => [modelKey(entry.runtime, entry.id), entry])),
    [models],
  );
  const favoriteSet = useMemo(
    () => new Set(favorites.map((entry) => modelKey(entry.runtime, entry.modelId))),
    [favorites],
  );
  const runtimeByKind = useMemo(
    () => new Map(runtimes.map((entry) => [entry.kind, entry])),
    [runtimes],
  );

  const query = search.trim().toLowerCase();
  const visibleModels = useMemo(() => {
    if (query) {
      return models.filter((entry) =>
        matchesModel(query, entry.name, entry.rawName, entry.id, entry.provider, entry.runtimeName, runtimeLabel[entry.runtime]),
      );
    }
    if (railTab === "favorites") {
      return favorites.flatMap((fav) => {
        const entry = modelByKey.get(modelKey(fav.runtime, fav.modelId));
        return entry ? [entry] : [];
      });
    }
    return models.filter((entry) => entry.runtime === railTab);
  }, [favorites, modelByKey, models, query, railTab]);

  useLayoutEffect(() => {
    searchInput.current?.focus({ preventScroll: true });
  }, [anchor]);

  useEffect(() => {
    setFavorites((current) => {
      const next = current.filter((fav) => modelByKey.has(modelKey(fav.runtime, fav.modelId)));
      return next.length === current.length ? current : next;
    });
  }, [modelByKey]);

  useLayoutEffect(() => {
    const activeIndex = visibleModels.findIndex(
      (entry) => entry.runtime === effectiveRuntime && entry.id === effectiveModelId,
    );
    const index = Math.max(0, activeIndex);
    setHighlightedIndex(index);
    if (modelList.current) modelList.current.scrollTop = 0;
    revealModel(index);
  }, [railTab, query, visibleModels.length]);

  function revealModel(index: number) {
    const list = modelList.current;
    const row = list?.children[index];
    if (!list || !row) return;
    const viewport = list.getBoundingClientRect();
    const option = row.getBoundingClientRect();
    if (option.top < viewport.top) list.scrollTop += option.top - viewport.top;
    else if (option.bottom > viewport.bottom) list.scrollTop += option.bottom - viewport.bottom;
  }

  function focusEffort(target: "levels" | "any" = "levels") {
    const container = effortColumnRef.current;
    if (!container) return;
    const checkedLevel = container.querySelector<HTMLElement>(
      '[data-effort-level][aria-checked="true"]:not(:disabled)',
    );
    const firstLevel = container.querySelector<HTMLElement>('[data-effort-level]:not(:disabled)');
    const anyRow =
      target === "any" ? container.querySelector<HTMLElement>('[data-effort-row]:not(:disabled)') : null;
    const targetEl = checkedLevel ?? firstLevel ?? anyRow;
    if (targetEl) {
      targetEl.focus({ preventScroll: true });
    } else {
      popover.current?.focus({ preventScroll: true });
    }
  }

  // Right Effort column + Footer always follow the active selected model (never pointer hover).
  const activeModel = useMemo(() => {
    if (effectiveRuntime && effectiveModelId) {
      const exact = modelByKey.get(modelKey(effectiveRuntime, effectiveModelId));
      if (exact) return exact;
    }
    return visibleModels[0] ?? models[0];
  }, [effectiveModelId, effectiveRuntime, modelByKey, models, visibleModels]);

  const selectedOrDefaultEffort = activeModel
    ? pickEffortForModel(activeModel, effectiveEffort)
    : undefined;

  function modelBlockedReason(model: UnifiedModelChoice): string | undefined {
    if (!connected) return t("连接恢复后可用");
    if (isSession && runtimeBusy && model.runtime !== sessionRuntime) {
      return t("当前回合结束后可切换运行时");
    }
    if (isSession && runtimeBusy && model.runtime !== "codex") {
      return t("当前回合结束后可用");
    }
    return undefined;
  }

  function handleSelectModel(model: UnifiedModelChoice, chosenEffort?: string) {
    if (modelBlockedReason(model)) return;
    const effort = chosenEffort ?? pickEffortForModel(model, effectiveEffort);
    const nextFast =
      model.runtime === "codex"
        ? model.codexFast
          ? effectiveRuntime === "codex"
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
    const visibleIndex = visibleModels.findIndex(
      (entry) => entry.runtime === model.runtime && entry.id === model.id,
    );
    if (visibleIndex >= 0) setHighlightedIndex(visibleIndex);
    onSelectTarget(nextTarget);
    if (chosenEffort === undefined) {
      requestAnimationFrame(() => focusEffort("levels"));
    }
  }

  function handleSelectFast(nextFast: boolean) {
    if (!activeModel || activeModel.runtime !== "codex" || modelBlockedReason(activeModel)) return;
    if (nextFast === effectiveFast) return;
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
    setFavorites((current) => {
      const next = toggleFavoriteModel(current, ref);
      saveFavoriteModels(next, undefined, accountId);
      return next;
    });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && /^[1-9]$/.test(event.key)) {
      const favIndex = Number(event.key) - 1;
      const fav = favorites[favIndex];
      const model = fav ? modelByKey.get(modelKey(fav.runtime, fav.modelId)) : undefined;
      if (model && !modelBlockedReason(model)) {
        event.preventDefault();
        event.stopPropagation();
        handleSelectModel(model);
      }
      return;
    }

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
      searchInput.current.selectionEnd === search.length
    ) {
      event.preventDefault();
      focusEffort("any");
      return;
    }
    if (visibleModels.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = (highlightedIndex + step + visibleModels.length) % visibleModels.length;
      setHighlightedIndex(next);
      revealModel(next);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      const chosen = visibleModels[highlightedIndex];
      if (chosen && !modelBlockedReason(chosen)) {
        event.preventDefault();
        handleSelectModel(chosen);
      }
    }
  }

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

  const showSpeedControl =
    activeModel?.runtime === "codex" && (activeModel.codexFast || effectiveFast);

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
            onClick={() => {
              setRailTab("favorites");
              setSearch("");
            }}
          >
            <LucideStarIcon className="size-4 fill-current" aria-hidden="true" />
          </button>
          <div className="picker-rail-divider" aria-hidden="true" />
          {RUNTIME_ORDER.map((kind) => {
            const info = runtimeByKind.get(kind);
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
                title={!usable ? info?.detail || t("运行时当前不可用") : undefined}
                data-tooltip={usable ? runtimeLabel[kind] : undefined}
                aria-label={runtimeLabel[kind]}
                onClick={() => {
                  setRailTab(kind);
                  setSearch("");
                }}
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
              className="picker-search-input"
              value={search}
              aria-label={t("搜索模型…")}
              placeholder={t("搜索模型…")}
              onChange={(event) => {
                setSearch(event.currentTarget.value);
                setHighlightedIndex(0);
              }}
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
                  setSearch("");
                  searchInput.current?.focus();
                }}
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
            {runtimeByKind.has("codex") && (query || railTab === "codex" || railTab === "favorites") ? (
              <RefreshCodexButton accountId={accountId} disabled={!connected} />
            ) : null}
          </div>
          {railTab === "codex" && (accountName || runtimeByKind.get("codex")?.modelSource === "cache") ? (
            <div className="picker-catalog-note">
              {accountName ?? t("默认账号")}
              {runtimeByKind.get("codex")?.modelSource === "cache" ? ` · ${t("本地缓存")}` : ""}
            </div>
          ) : null}
          <div ref={modelList} className="picker-model-list" role="listbox" aria-label={t("模型列表")}>
            {visibleModels.length === 0 ? (
              <div className="picker-model-empty">
                {query
                  ? t("没有匹配的模型")
                  : railTab === "favorites"
                    ? t("暂无收藏模型，请在左侧运行时列表中点击星标收藏。")
                    : t("当前运行时暂无可用模型")}
              </div>
            ) : (
              visibleModels.map((entry, index) => {
                const key = modelKey(entry.runtime, entry.id);
                const isActive = entry.runtime === effectiveRuntime && entry.id === effectiveModelId;
                const isHighlighted = index === highlightedIndex;
                const blocked = modelBlockedReason(entry);
                const starred = favoriteSet.has(key);
                const showShortcut = railTab === "favorites" && !query && index < 9;
                const showCrossRuntime =
                  isSession && sessionRuntime && entry.runtime !== sessionRuntime;
                return (
                  <div
                    key={key}
                    className="picker-model-row"
                    data-active={isActive || undefined}
                    data-highlighted={isHighlighted || undefined}
                    data-disabled={blocked ? true : undefined}
                    onPointerMove={() => {
                      setHighlightedIndex(index);
                    }}
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      aria-disabled={Boolean(blocked) || undefined}
                      disabled={Boolean(blocked)}
                      className="picker-model-main"
                      title={
                        blocked ??
                        (entry.name !== entry.rawName
                          ? `${entry.name} (${entry.rawName})`
                          : entry.description || entry.name)
                      }
                      onClick={() => handleSelectModel(entry)}
                    >
                      <RuntimeIcon runtime={entry.runtime} size={15} className="picker-model-icon" />
                      <span className="picker-model-name">{entry.name}</span>
                      {query || showCrossRuntime ? (
                        <span className="picker-model-runtime-tag">{runtimeLabel[entry.runtime]}</span>
                      ) : null}
                      {isActive ? (
                        <CheckIcon className="picker-model-check size-3.5 shrink-0" aria-hidden="true" />
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className={`picker-star-btn${starred ? " is-starred" : ""}`}
                      aria-label={starred ? t("取消收藏") : t("收藏到常用")}
                      title={starred ? t("取消收藏") : t("收藏到常用")}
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
              <span className="picker-effort-model" title={activeModel.name}>
                {activeModel.name}
              </span>
            ) : null}
          </div>

          <div className="picker-effort-list" role="radiogroup" aria-label={t("推理强度")}>
            {!activeModel || activeModel.efforts.length === 0 ? (
              <div className="picker-effort-empty">{t("没有可选的推理强度")}</div>
            ) : (
              activeModel.efforts.map((effort) => {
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
                    title={activeBlocked}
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
              })
            )}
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
                disabled={!connected || Boolean(activeBlocked)}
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
                disabled={!connected || Boolean(activeBlocked)}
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
              disabled={!connected}
              title={t("将当前模型设为当前工作区下此 Agent 的默认模型")}
              onClick={() => {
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
              title={agentDefaultLabel
                ? t("清除此工作区覆盖，恢复使用 Agent 默认配置（{0}）", agentDefaultLabel)
                : t("清除此工作区覆盖，恢复使用 Agent 默认配置")}
              onClick={onResetWorkspaceDefault}
            >
              {t("恢复 Agent 默认")}
            </button>
          ) : null}
        </div>
        {fallbackPermissionOptions.length > 1 && onSelectPermission ? (
          <ComposerPermissionsMenu
            variant="picker-footer"
            title={permissionTitle ?? t("权限")}
            value={activePermissionMode}
            selectedLabel={
              permissionSelectedLabel ?? permissionName?.(activePermissionMode) ?? activePermissionMode
            }
            options={fallbackPermissionOptions}
            hint={permissionHint}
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
        {agents.map((agent) => {
          const active = agent.id === activeAgentId;
          const accountId = active ? activeAccountId : agent.codexAccountId;
          const account = accounts?.find((entry) => entry.id === accountId);
          const runtime = agent.runtime === "codex" && accountId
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
              title={disabled && !active ? disabledReason : agent.description || agent.name}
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
