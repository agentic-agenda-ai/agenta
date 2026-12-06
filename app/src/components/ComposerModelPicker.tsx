import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { t } from "../lib/i18n";
import { runtimeLabel } from "../lib/format";
import {
  formatModelTitle,
  loadFavoriteModels,
  normalizeEffort,
  pickEffortForModel,
  RUNTIME_ORDER,
  runtimeIsUsable,
  saveFavoriteModels,
  toggleFavoriteModel,
  type FavoriteModelRef,
  type UnifiedModelChoice,
} from "../lib/model-favorites";
import type { Agent, RuntimeInfo, RuntimeKind } from "../protocol";
import { reasoningName } from "./useCodexComposer";
import { RuntimeIcon, StarIcon } from "./RuntimeIcon";
import { Avatar } from "./ui";
import { useComposerPopover } from "./useComposerPopover";
import "./ComposerModelPicker.css";

type RailTab = "favorites" | RuntimeKind;

function modelKey(runtime: RuntimeKind, id: string) {
  return `${runtime}:${id}`;
}

function SearchLensIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="7.1" cy="7.1" r="4.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="m10.6 10.6 3.1 3.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function LightningIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M9.2 1.8 3.6 9.1h4.1l-1 5.1 5.7-7.3H8.3l.9-5.1Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  );
}

function ShieldSmallIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 2.1 13 4v3.8c0 3.1-2.1 5.1-5 6.1-2.9-1-5-3-5-6.1V4l5-1.9Z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
    </svg>
  );
}

export function ComposerModelPicker({
  anchor,
  models,
  runtimes,
  activeRuntime,
  activeModelId,
  activeEffort,
  codexFast = false,
  isSession,
  sessionRuntime,
  runtimeBusy = false,
  busy = false,
  connected = true,
  agentName,
  hasWorkspace = false,
  effectivePermissions = [],
  activePermissionMode = "on-request",
  permissionName,
  onSelectTarget,
  onSaveWorkspaceDefault,
  onSelectPermission,
  onClose,
}: {
  anchor: HTMLElement | null;
  models: UnifiedModelChoice[];
  runtimes: RuntimeInfo[];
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
  effectivePermissions?: string[];
  activePermissionMode?: string;
  permissionName?: (mode: string) => string;
  onSelectTarget: (target: {
    runtime: RuntimeKind;
    modelId: string;
    effort?: string;
    fast?: boolean;
  }) => void;
  onSaveWorkspaceDefault?: (runtime: RuntimeKind, modelId: string, effort?: string) => void;
  onSelectPermission?: (mode: string) => void;
  onClose: () => void;
}) {
  const searchInput = useRef<HTMLInputElement>(null);
  const modelList = useRef<HTMLDivElement>(null);
  const popover = useComposerPopover(anchor);
  const composing = useRef(false);
  const [favorites, setFavorites] = useState<FavoriteModelRef[]>(() => loadFavoriteModels(models));
  const [railTab, setRailTab] = useState<RailTab>(() => {
    const activeKey = activeRuntime && activeModelId ? modelKey(activeRuntime, activeModelId) : undefined;
    const isFav = activeKey && favorites.some((fav) => modelKey(fav.runtime, fav.modelId) === activeKey);
    return isFav ? "favorites" : activeRuntime ?? "favorites";
  });
  const [search, setSearch] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [inspectedKey, setInspectedKey] = useState<string | undefined>(() =>
    activeRuntime && activeModelId ? modelKey(activeRuntime, activeModelId) : undefined,
  );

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
        [entry.name, entry.rawName, entry.id, entry.provider, entry.runtimeName, runtimeLabel[entry.runtime]]
          .some((part) => part?.toLowerCase().includes(query)),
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
      (entry) => entry.runtime === activeRuntime && entry.id === activeModelId,
    );
    const index = Math.max(0, activeIndex);
    const entry = visibleModels[index];
    setHighlightedIndex(index);
    setInspectedKey(entry && modelKey(entry.runtime, entry.id));
    if (modelList.current) modelList.current.scrollTop = 0;
    revealModel(index);
  }, [railTab, query, activeRuntime, activeModelId]);

  function revealModel(index: number) {
    const list = modelList.current;
    const row = list?.children[index];
    if (!list || !row) return;
    const viewport = list.getBoundingClientRect();
    const option = row.getBoundingClientRect();
    if (option.top < viewport.top) list.scrollTop += option.top - viewport.top;
    else if (option.bottom > viewport.bottom) list.scrollTop += option.bottom - viewport.bottom;
  }

  const inspectedModel = useMemo(() => {
    if (inspectedKey) {
      const fromVisible = visibleModels.find((entry) => modelKey(entry.runtime, entry.id) === inspectedKey);
      if (fromVisible) return fromVisible;
      const fromAll = modelByKey.get(inspectedKey);
      if (fromAll && (query || railTab === "favorites" || fromAll.runtime === railTab)) {
        return fromAll;
      }
    }
    return visibleModels[highlightedIndex] ?? visibleModels[0] ?? (
      activeRuntime && activeModelId ? modelByKey.get(modelKey(activeRuntime, activeModelId)) : undefined
    );
  }, [activeModelId, activeRuntime, highlightedIndex, inspectedKey, modelByKey, query, railTab, visibleModels]);

  const isInspectingActive = Boolean(
    inspectedModel && inspectedModel.runtime === activeRuntime && inspectedModel.id === activeModelId,
  );
  const normalizedActiveEffort = normalizeEffort(activeEffort);
  const selectedOrDefaultEffort = inspectedModel ? pickEffortForModel(inspectedModel, normalizedActiveEffort) : undefined;

  function modelBlockedReason(model: UnifiedModelChoice): string | undefined {
    if (!connected) return t("连接恢复后可用");
    if (busy) return t("请等待当前操作完成");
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
    const effort = chosenEffort ?? pickEffortForModel(model, normalizedActiveEffort);
    const nextFast = model.runtime === "codex"
      ? (model.codexFast
          ? (model.runtime === activeRuntime && model.id === activeModelId ? codexFast : false)
          : false)
      : undefined;
    onSelectTarget({
      runtime: model.runtime,
      modelId: model.id,
      effort,
      fast: nextFast,
    });
    onClose();
  }

  function handleToggleFavorite(ref: FavoriteModelRef) {
    setFavorites((current) => {
      const next = toggleFavoriteModel(current, ref);
      saveFavoriteModels(next);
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
    if (event.target !== searchInput.current) return;
    if (visibleModels.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = (highlightedIndex + step + visibleModels.length) % visibleModels.length;
      setHighlightedIndex(next);
      const nextModel = visibleModels[next];
      if (nextModel) setInspectedKey(modelKey(nextModel.runtime, nextModel.id));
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

  const inspectedBlocked = inspectedModel ? modelBlockedReason(inspectedModel) : undefined;
  const inspectedPermissionTarget = inspectedModel?.runtime === "codex" || railTab === "codex" || activeRuntime === "codex";
  const nextPermissionMode = effectivePermissions.length > 1
    ? effectivePermissions[(effectivePermissions.indexOf(activePermissionMode) + 1) % effectivePermissions.length]
    : undefined;

  return (
    <div
      ref={popover}
      popover="manual"
      className="composer-popover composer-model-picker"
      role="dialog"
      aria-label={t("选择模型与思考强度")}
      onKeyDown={handleKeyDown}
      onMouseDown={(event) => {
        if (event.target instanceof Element && event.target.closest("button")) {
          event.preventDefault();
        }
      }}
    >
      <div className="composer-model-picker__body">
        <div className="composer-model-picker__rail" role="tablist" aria-orientation="vertical" aria-label={t("运行时")}>
          <button
            type="button"
            role="tab"
            aria-selected={railTab === "favorites" && !query}
            className={`picker-rail-btn${railTab === "favorites" && !query ? " is-active" : ""}`}
            data-tooltip={t("常用模型")}
            aria-label={t("常用模型")}
            onClick={() => { setRailTab("favorites"); setSearch(""); }}
          >
            <StarIcon filled size={16} />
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
                title={!usable ? (info?.detail || t("运行时当前不可用")) : undefined}
                data-tooltip={usable ? runtimeLabel[kind] : undefined}
                aria-label={runtimeLabel[kind]}
                onClick={() => { setRailTab(kind); setSearch(""); }}
              >
                <RuntimeIcon runtime={kind} size={17} />
              </button>
            );
          })}
        </div>

        <div className="composer-model-picker__models">
          <div className="picker-search-wrap">
            <SearchLensIcon />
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
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
            />
            {search ? (
              <button
                type="button"
                className="picker-search-clear"
                aria-label={t("清空")}
                onClick={() => { setSearch(""); searchInput.current?.focus(); }}
              >
                ×
              </button>
            ) : null}
          </div>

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
                const isActive = entry.runtime === activeRuntime && entry.id === activeModelId;
                const isHighlighted = index === highlightedIndex;
                const isInspected = inspectedModel && modelKey(inspectedModel.runtime, inspectedModel.id) === key;
                const blocked = modelBlockedReason(entry);
                const starred = favoriteSet.has(key);
                const showShortcut = railTab === "favorites" && !query && index < 9;
                const showCrossRuntime = isSession && sessionRuntime && entry.runtime !== sessionRuntime;
                return (
                  <div
                    key={key}
                    className="picker-model-row"
                    data-active={isActive || undefined}
                    data-highlighted={isHighlighted || isInspected || undefined}
                    data-disabled={blocked ? true : undefined}
                    onPointerMove={() => {
                      setHighlightedIndex(index);
                      setInspectedKey(key);
                    }}
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      aria-disabled={Boolean(blocked) || undefined}
                      disabled={Boolean(blocked)}
                      className="picker-model-main"
                      title={blocked ?? (entry.name !== entry.rawName ? `${entry.name} (${entry.rawName})` : entry.description || entry.name)}
                      onClick={() => handleSelectModel(entry)}
                    >
                      <RuntimeIcon runtime={entry.runtime} size={15} className="picker-model-icon" />
                      <span className="picker-model-name">{entry.name}</span>
                      {(query || showCrossRuntime) ? (
                        <span className="picker-model-runtime-tag">{runtimeLabel[entry.runtime]}</span>
                      ) : null}
                      {isActive ? <span className="picker-model-check" aria-hidden="true">✓</span> : null}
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
                      <StarIcon filled={starred} size={13} />
                    </button>
                    {showShortcut ? <kbd className="picker-shortcut">⌘{index + 1}</kbd> : null}
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="composer-model-picker__effort">
          <div className="picker-effort-head">
            <span className="picker-effort-title">{t("推理强度")}</span>
            {inspectedModel ? (
              <span className="picker-effort-model" title={inspectedModel.name}>{inspectedModel.name}</span>
            ) : null}
          </div>

          <div className="picker-effort-list" role="listbox" aria-label={t("推理强度")}>
            {!inspectedModel || inspectedModel.efforts.length === 0 ? (
              <div className="picker-effort-empty">{t("没有可选的推理强度")}</div>
            ) : (
              inspectedModel.efforts.map((effort) => {
                const selected = isInspectingActive
                  ? normalizedActiveEffort === effort
                  : selectedOrDefaultEffort === effort;
                return (
                  <button
                    key={effort}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    disabled={Boolean(inspectedBlocked)}
                    title={inspectedBlocked}
                    className={`picker-effort-option${selected ? " is-selected" : ""}`}
                    onClick={() => handleSelectModel(inspectedModel, effort)}
                  >
                    <span>{reasoningName(effort)}</span>
                    {selected ? <span className="picker-model-check" aria-hidden="true">✓</span> : null}
                  </button>
                );
              })
            )}
          </div>

          {inspectedModel?.runtime === "codex" && inspectedModel.codexFast ? (
            <div className="picker-effort-extra">
              <button
                type="button"
                className={`picker-fast-row${isInspectingActive && codexFast ? " is-active" : ""}`}
                disabled={!connected || busy}
                aria-pressed={isInspectingActive ? codexFast : false}
                onClick={() => {
                  const effort = isInspectingActive
                    ? normalizedActiveEffort
                    : pickEffortForModel(inspectedModel);
                  onSelectTarget({
                    runtime: inspectedModel.runtime,
                    modelId: inspectedModel.id,
                    effort,
                    fast: isInspectingActive ? !codexFast : true,
                  });
                  onClose();
                }}
              >
                <LightningIcon />
                <span>{t("快速模式")}</span>
                <span className="picker-fast-badge">{isInspectingActive && codexFast ? "ON" : "OFF"}</span>
              </button>
            </div>
          ) : null}

          {isSession && sessionRuntime && inspectedModel && inspectedModel.runtime !== sessionRuntime ? (
            <p className="picker-handoff-note">
              {t("切换后会保留对话。较长的历史会优先交接最初请求和近期消息。")}
            </p>
          ) : null}
        </div>
      </div>

      <div className="composer-model-picker__footer">
        <div className="picker-footer-left">
          {agentName ? (
            <span className="picker-footer-agent" title={agentName}>
              {t("Agent")} · {agentName}
            </span>
          ) : null}
          {hasWorkspace && onSaveWorkspaceDefault && activeRuntime && activeModelId ? (
            <button
              type="button"
              className="picker-footer-action"
              disabled={!connected || busy}
              title={t("用于该 Agent 在此工作区的新会话")}
              onClick={() => {
                onSaveWorkspaceDefault(activeRuntime, activeModelId, normalizedActiveEffort);
              }}
            >
              {t("设为此工作区默认")}
            </button>
          ) : null}
        </div>
        {inspectedPermissionTarget && nextPermissionMode && onSelectPermission && permissionName ? (
          <button
            type="button"
            className="picker-footer-permission"
            data-mode={activePermissionMode}
            disabled={!connected || busy || (isSession && runtimeBusy)}
            title={isSession && runtimeBusy ? t("当前回合结束后可用") : t("点击切换此会话审批策略")}
            onClick={() => onSelectPermission(nextPermissionMode)}
          >
            <ShieldSmallIcon />
            <span>{permissionName(activePermissionMode)}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function ComposerAgentPicker({
  anchor,
  agents,
  models,
  activeAgentId,
  disabled = false,
  disabledReason,
  onSelectAgent,
  onClose,
}: {
  anchor: HTMLElement | null;
  agents: Agent[];
  models?: UnifiedModelChoice[];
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
      className="composer-popover composer-agent-picker"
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
          const catalogEntry = models?.find((entry) => entry.runtime === agent.runtime && entry.id === agent.model);
          const modelTitle = catalogEntry?.name ?? formatModelTitle(agent.runtime, agent.model, agent.model).title;
          const effort = catalogEntry ? pickEffortForModel(catalogEntry, agent.effort) : agent.effort;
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
                  <span>{runtimeLabel[agent.runtime]} · {modelTitle}{effort ? ` · ${reasoningName(effort)}` : ""}</span>
                </span>
              </span>
              {active ? <span className="picker-model-check" aria-hidden="true">✓</span> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
