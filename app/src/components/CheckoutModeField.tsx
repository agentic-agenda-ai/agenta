import { Folder, GitBranch } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { t } from "../lib/i18n";
import type { SessionCheckoutMode, Workspace, WorkspaceBranchesResult } from "../protocol";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import "./QuickCapture.css";

export function CheckoutModeField({
  workspace,
  mode,
  baseBranch,
  disabled,
  online = true,
  idPrefix,
  hint,
  onChange,
}: {
  workspace: Workspace;
  mode: SessionCheckoutMode;
  baseBranch: string | null;
  disabled?: boolean;
  online?: boolean;
  idPrefix?: string;
  hint?: string;
  onChange: (next: { mode: SessionCheckoutMode; baseBranch: string | null }) => void;
}) {
  const { rpc } = useApp();
  const generatedId = useId();
  const prefix = idPrefix ?? generatedId;
  const modeLabelId = `${prefix}-checkout-mode-label`;
  const branchId = `${prefix}-base-branch`;
  const [branchesInfo, setBranchesInfo] = useState<WorkspaceBranchesResult>();

  useEffect(() => {
    setBranchesInfo(undefined);
    if (!online || workspace.kind !== "repo") return;
    let cancelled = false;
    void rpc<WorkspaceBranchesResult>(
      "workspace.branches",
      { workspaceId: workspace.id },
      { quiet: true },
    )
      .then((result) => {
        if (!cancelled) setBranchesInfo(result ?? undefined);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [online, rpc, workspace.id, workspace.kind]);

  const effectiveDefault =
    branchesInfo?.defaultBranch?.trim() || workspace.defaultBranch?.trim() || undefined;
  const normalizedBase = baseBranch?.trim() || null;

  const branches = useMemo(() => {
    const seen = new Set<string>();
    const items: string[] = [];
    for (const branch of branchesInfo?.branches ?? []) {
      const trimmed = branch.trim();
      if (!trimmed || trimmed === effectiveDefault || seen.has(trimmed)) continue;
      seen.add(trimmed);
      items.push(trimmed);
    }
    if (normalizedBase && normalizedBase !== effectiveDefault && !seen.has(normalizedBase)) {
      items.unshift(normalizedBase);
    }
    return items;
  }, [branchesInfo?.branches, effectiveDefault, normalizedBase]);

  const selectValue =
    normalizedBase && normalizedBase !== effectiveDefault ? normalizedBase : "";

  return (
    <div className="capture-checkout" data-checkout-field="">
      <div>
        <span className="field-label" id={modeLabelId}>
          {t("工作目录模式")}
        </span>
        <div
          role="radiogroup"
          aria-labelledby={modeLabelId}
          className="capture-checkout-toggle"
          data-todo-checkout-mode={mode}
        >
          <button
            type="button"
            role="radio"
            aria-checked={mode === "worktree"}
            data-checkout-option="worktree"
            disabled={disabled}
            onClick={() => onChange({ mode: "worktree", baseBranch: normalizedBase })}
          >
            <GitBranch size={13} aria-hidden="true" />
            <span>{t("独立分支")}</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={mode === "local"}
            data-checkout-option="local"
            disabled={disabled}
            onClick={() => onChange({ mode: "local", baseBranch: null })}
          >
            <Folder size={13} aria-hidden="true" />
            <span>{t("本地目录")}</span>
          </button>
        </div>
      </div>
      <div>
        {mode === "worktree" ? (
          <>
            <label className="field-label" htmlFor={branchId}>
              {t("基线分支")}
            </label>
            <ChoiceSelect
              id={branchId}
              value={selectValue}
              disabled={disabled}
              options={[
                {
                  value: "",
                  label: effectiveDefault
                    ? t("默认 · {0}", effectiveDefault)
                    : t("默认基线"),
                },
                ...branches.map((branch) => ({
                  value: branch,
                  label: branch,
                  detail: branchesInfo?.current === branch ? t("当前") : undefined,
                })),
              ]}
              onChange={(next) =>
                onChange({ mode: "worktree", baseBranch: next || null })
              }
            />
          </>
        ) : (
          <>
            <span className="field-label" aria-hidden="true">
              {t("执行说明")}
            </span>
            <p className="capture-checkout-hint">
              {branchesInfo?.current
                ? t("直接使用主仓库当前分支（{0}），不新建 worktree", branchesInfo.current)
                : t("直接在主仓库当前目录修改，不新建 worktree 或分支")}
            </p>
          </>
        )}
      </div>
      {hint ? (
        <p className="settings-row-meta capture-checkout-note">{hint}</p>
      ) : null}
    </div>
  );
}
