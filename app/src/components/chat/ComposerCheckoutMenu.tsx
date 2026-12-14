import { CheckIcon, ChevronUpIcon, FolderIcon, GitBranchIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { t } from "../../lib/i18n";
import type { SessionCheckoutMode, WorkspaceBranchesResult } from "../../protocol";
import { Menu, MenuPopup, MenuTrigger } from "../t3-ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../t3-ui/tooltip";

export type DraftCheckoutChoice = {
  mode: SessionCheckoutMode;
  baseBranch?: string;
};

export function ComposerCheckoutMenu({
  workspaceId,
  defaultBranch,
  inheritBaseBranch,
  value,
  disabled,
  loadBranches,
  onChange,
}: {
  workspaceId: string;
  defaultBranch?: string | null;
  inheritBaseBranch?: string | null;
  value: DraftCheckoutChoice;
  disabled?: boolean;
  loadBranches: () => Promise<WorkspaceBranchesResult>;
  onChange: (next: DraftCheckoutChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const [branchesInfo, setBranchesInfo] = useState<WorkspaceBranchesResult>();
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const loadRef = useRef(loadBranches);
  loadRef.current = loadBranches;

  useEffect(() => {
    setBranchesInfo(undefined);
    setQuery("");
  }, [workspaceId]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    void loadRef
      .current()
      .then((result) => {
        if (!cancelled) setBranchesInfo(result);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, workspaceId]);

  const normalizedDefault = defaultBranch?.trim() || undefined;
  const effectiveDefault = branchesInfo?.defaultBranch || normalizedDefault;
  const effectiveBase = value.baseBranch ?? effectiveDefault;

  const branches = useMemo(() => {
    const items = branchesInfo?.branches.length
      ? [...branchesInfo.branches]
      : effectiveDefault
        ? [effectiveDefault]
        : [];
    if (value.baseBranch && !items.includes(value.baseBranch)) {
      items.unshift(value.baseBranch);
    }
    return items;
  }, [branchesInfo?.branches, effectiveDefault, value.baseBranch]);

  const filteredBranches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return branches;
    return branches.filter((branch) => branch.toLowerCase().includes(needle));
  }, [branches, query]);

  const isWorktree = value.mode === "worktree";
  const triggerLabel = isWorktree
    ? effectiveBase
      ? t("独立分支 · {0}", effectiveBase)
      : t("独立分支")
    : t("本地目录");
  const tooltipText = isWorktree
    ? effectiveBase
      ? t("独立分支工作目录（基线：{0}，点击切换）", effectiveBase)
      : t("独立分支工作目录（点击切换）")
    : t("直接使用主仓库本地目录（点击切换）");

  const selectedBranch = value.baseBranch ?? effectiveDefault;

  const trigger = (
    <MenuTrigger
      disabled={disabled}
      render={
        <button
          type="button"
          data-composer-checkout-trigger=""
          data-checkout-mode={value.mode}
          aria-label={triggerLabel}
          className="composer-footer-pill inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground disabled:pointer-events-none disabled:opacity-50"
        />
      }
    >
      {isWorktree ? (
        <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
      ) : (
        <FolderIcon className="size-3 shrink-0" aria-hidden="true" />
      )}
      <span>{triggerLabel}</span>
      <ChevronUpIcon
        className={cn("size-3 shrink-0 transition-transform", !open && "rotate-180")}
        aria-hidden="true"
      />
    </MenuTrigger>
  );

  return (
    <Menu
      open={open}
      onOpenChange={(next) => {
        if (!disabled) setOpen(next);
      }}
    >
      <Tooltip>
        <TooltipTrigger render={trigger} />
        <TooltipPopup side="top">{tooltipText}</TooltipPopup>
      </Tooltip>
      <MenuPopup
        side="top"
        align="start"
        sideOffset={6}
        data-composer-floating-layer="true"
        onKeyDown={(event) => {
          if (event.key === "Escape") event.stopPropagation();
        }}
      >
        <div data-composer-checkout-menu="" className="grid w-72 gap-2 px-2 py-1.5">
          <div className="font-medium text-muted-foreground text-xs">{t("工作目录模式")}</div>
          <div
            role="radiogroup"
            aria-label={t("工作目录模式")}
            className="grid grid-cols-2 rounded-lg bg-input/40 p-0.5"
          >
            <button
              type="button"
              role="radio"
              aria-checked={isWorktree}
              onClick={() => onChange({ mode: "worktree", baseBranch: value.baseBranch })}
              className={cn(
                "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                isWorktree
                  ? "bg-input/72 text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
              <span>{t("独立分支")}</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={!isWorktree}
              onClick={() => onChange({ mode: "local" })}
              className={cn(
                "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                !isWorktree
                  ? "bg-input/72 text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <FolderIcon className="size-3 shrink-0" aria-hidden="true" />
              <span>{t("本地目录")}</span>
            </button>
          </div>
          <p className="m-0 text-xs leading-4 text-muted-foreground">
            {isWorktree
              ? t("从选定基线切出独立 worktree 与 agenta/* 分支")
              : t("直接在主仓库当前目录修改，不新建 worktree 或分支")}
          </p>

          {isWorktree ? (
            <div className="grid gap-1.5 border-t border-border/60 pt-2">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="font-medium">{t("基线分支")}</span>
                {loading ? <span>{t("加载中…")}</span> : null}
              </div>
              {branches.length > 6 ? (
                <input
                  type="search"
                  value={query}
                  placeholder={t("搜索分支…")}
                  aria-label={t("搜索分支…")}
                  onChange={(event) => setQuery(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape") event.stopPropagation();
                  }}
                  className="h-7 w-full rounded-md border border-border/70 bg-background/60 px-2 text-xs text-foreground outline-none focus:border-ring"
                />
              ) : null}
              <div className="grid max-h-52 gap-0.5 overflow-y-auto">
                {filteredBranches.length > 0 ? (
                  filteredBranches.map((branch) => {
                    const active = selectedBranch === branch;
                    const isDefault = effectiveDefault === branch;
                    const isCurrent = branchesInfo?.current === branch;
                    return (
                      <button
                        key={branch}
                        type="button"
                        data-checkout-branch={branch}
                        aria-pressed={active}
                        onClick={() => {
                          onChange({
                            mode: "worktree",
                            baseBranch: branch === effectiveDefault && !inheritBaseBranch ? undefined : branch,
                          });
                          setOpen(false);
                        }}
                        className={cn(
                          "flex min-h-7 w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1 text-left text-xs transition-colors outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring",
                          active ? "bg-accent/70 text-foreground" : "text-muted-foreground",
                        )}
                      >
                        <span className="min-w-0 flex-1 truncate font-mono">{branch}</span>
                        <span className="flex shrink-0 items-center gap-1">
                          {isDefault ? (
                            <span className="rounded bg-foreground/8 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              {t("默认")}
                            </span>
                          ) : null}
                          {isCurrent ? (
                            <span className="rounded bg-foreground/8 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              {t("当前")}
                            </span>
                          ) : null}
                          {active ? (
                            <CheckIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                          ) : null}
                        </span>
                      </button>
                    );
                  })
                ) : (
                  <div className="px-2 py-1.5 text-xs text-muted-foreground">
                    {loading
                      ? t("正在读取分支…")
                      : branches.length
                        ? t("没有匹配的分支")
                        : t("将使用仓库默认基线")}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="rounded-md bg-foreground/[0.04] px-2.5 py-2 text-xs text-muted-foreground">
              {branchesInfo?.current
                ? t("当前本地分支：{0}", branchesInfo.current)
                : t("直接使用主仓库当前分支")}
            </div>
          )}
        </div>
      </MenuPopup>
    </Menu>
  );
}
