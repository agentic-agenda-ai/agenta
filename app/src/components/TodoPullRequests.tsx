import type { PullRequestLink, Todo } from "../protocol";
import { t } from "../lib/i18n";

const stateLabel: Record<string, string> = {
  open: "待合并",
  merged: "已合并",
  closed: "已关闭",
};

const reviewLabel: Record<string, string> = {
  none: "",
  required: "等待 review",
  approved: "已通过 review",
  changesRequested: "要求修改",
};

/**
 * The PR is where the work actually lands; the Todo only needs the state that
 * decides whether the Agent still has something to do.
 */
export function TodoPullRequests({
  todo,
  onOpenLink,
}: {
  todo: Todo;
  onOpenLink: (url: string) => void;
}) {
  const links = todo.pullRequests ?? [];
  if (links.length === 0) return null;

  const row = (link: PullRequestLink) => {
    const failing = link.failingChecks ?? [];
    const attention = failing.length > 0 || link.review === "changesRequested";
    return (
      <button
        type="button"
        className={`pr-row${attention ? " attention" : ""}`}
        key={`${link.repo}#${link.number}`}
        onClick={() => onOpenLink(link.url)}
      >
        <span className={`pr-state ${link.state}`}>{t(stateLabel[link.state] ?? "待合并")}</span>
        <span className="pr-title">
          <span className="pr-repo">{link.repo}</span>
          <span className="pr-number">#{link.number}</span>
        </span>
        <span className="pr-meta">
          {failing.length > 0
            ? t("CI 失败：{0}", failing.join("、"))
            : reviewLabel[link.review]
              ? t(reviewLabel[link.review])
              : ""}
        </span>
      </button>
    );
  };

  return (
    <div className="card todo-pull-requests">
      <h3>{t("Pull Request") + ` · ${links.length}`}</h3>
      <div className="pr-list">{links.map(row)}</div>
    </div>
  );
}
