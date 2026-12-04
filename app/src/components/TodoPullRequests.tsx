import type { PullRequestLink, Todo } from "../protocol";
import { externalConversationUrl } from "../lib/conversation-links";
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

// The PR watcher links GitHub PRs. Keep standard evidence anchors and reject
// credentials or arbitrary query strings before offering links to the browser.
export function todoPullRequestUrl(value: string, link?: Pick<PullRequestLink, "repo" | "number">): string | undefined {
  if (/^https?:\/+[^/?#]*@/i.test(value.trim())) return;
  const href = externalConversationUrl(value);
  if (!href) return;
  const url = new URL(href);
  const match = /^\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (url.origin !== "https://github.com" || !match || url.search ||
      (url.hash && !/^#(?:issuecomment-|pullrequestreview-|discussion_r)\d+$/.test(url.hash))) return;
  if (!link || (match[1].toLowerCase() === link.repo.toLowerCase() && match[2] === String(link.number))) return href;
}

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
    const url = todoPullRequestUrl(link.url, link);
    const open = link.state === "open";
    const attention = open && (failing.length > 0 || link.review === "changesRequested");
    const key = `${link.repo}#${link.number}`;
    const className = `pr-row${attention ? " attention" : ""}`;
    const content = (
      <>
        <span className="todo-pr-heading">
          <span className={`pr-state ${link.state}`}>{t(stateLabel[link.state] ?? "待合并")}</span>
          <span className="pr-title">
            <span className="pr-repo">{link.repo}</span>
            <span className="pr-number">#{link.number}</span>
          </span>
          {url ? <span aria-hidden="true">↗</span> : null}
        </span>
        {open && (failing.length > 0 || Boolean(reviewLabel[link.review])) ? (
          <span className="pr-meta">
            {failing.length > 0 ? <span>{t("CI 失败：{0}", failing.join(", "))}</span> : null}
            {reviewLabel[link.review] ? <span>{t(reviewLabel[link.review])}</span> : null}
          </span>
        ) : null}
        {!url ? <span className="settings-row-meta">{t("链接不可用")}</span> : null}
      </>
    );
    return url ? (
      <a key={key} className={className} href={url} target="_blank" rel="noreferrer" onClick={(event) => {
        if (!window.agenta?.openExternal) return;
        event.preventDefault();
        onOpenLink(url);
      }}>{content}</a>
    ) : (
      <div key={key} className={className}>{content}</div>
    );
  };

  return (
    <div className="card todo-pull-requests">
      <h3>{t("Pull Request") + ` · ${links.length}`}</h3>
      <div className="pr-list">{links.map(row)}</div>
    </div>
  );
}
