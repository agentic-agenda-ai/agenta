import type { Todo } from "../protocol";
import { externalConversationUrl } from "./conversation-links";
import { dateTime, sourceKindLabel, todoStatusLabel } from "./format";
import { t } from "./i18n";
import { todoStepLabel, type TodoNextStep } from "./todoLifecycle";

function handoffLink(value: string | null, kind: "github" | "lark"): string | undefined {
  const target = value?.trim();
  // URL normalization can discard an explicitly empty userinfo component.
  if (!target || /^https?:\/+[^/?#]*@/i.test(target)) return;
  const href = externalConversationUrl(target);
  if (!href) return;
  const url = new URL(href);
  const allowedHost = kind === "github" ? url.hostname === "github.com"
    : /(?:^|\.)(?:feishu\.cn|larksuite\.com)$/.test(url.hostname);
  if (!allowedHost) return;
  // Only the Feishu message locator and standard GitHub discussion anchors are shareable.
  const query = [...url.searchParams];
  if (url.search && !(kind === "lark" && url.pathname === "/client/message/open" &&
    query.length === 1 && query[0][0] === "message_id" && /^om_[a-z0-9]+$/i.test(query[0][1]))) return;
  if (url.hash && !(kind === "github" && /^#(?:issuecomment-|pullrequestreview-|discussion_r)\d+$/.test(url.hash))) return;
  return href;
}

function handoffNextStep(step: TodoNextStep | undefined): string[] {
  if (!step) return [];
  if (step.kind === "followup") {
    return [t("下次跟进 · {0}", dateTime(step.at, step.timezone))];
  }
  const label = t(todoStepLabel[step.kind]);
  if (step.kind === "attention") return [label, step.reason ?? ""];
  if (step.kind === "review" || (step.kind === "approval" && step.actionId)) return [label, step.title];
  return [label];
}

export function todoHandoffMarkdown(todo: Todo, {
  owner, group, nextStep, prerequisite,
}: {
  owner?: string;
  group?: string;
  nextStep?: TodoNextStep;
  prerequisite?: string;
}): string {
  const title = todo.title.trim().replace(/\s+/g, " ").replace(/[\\`*_{}\[\]<>#]/g, "\\$&");
  const facts = [
    [t("状态"), t(todoStatusLabel[todo.status])],
    [t("负责人"), owner?.trim()],
    [t("小组"), group?.trim()],
  ].filter(([, value]) => value).map(([label, value]) => `- **${label}** — ${value}`);
  const sections = [`# ${title}`, facts.join("\n")];
  const section = (title: string, ...paragraphs: string[]) => {
    const content = paragraphs.map((text) => text.trim()).filter(Boolean);
    if (content.length) sections.push([`## ${title}`, ...content].join("\n\n"));
  };

  const report = todo.progressReport;
  section(t("最近进展"), report
    ? [`${report.percent}%`, report.summary.trim()].filter(Boolean).join(" · ")
    : todo.progress > 0 && todo.progress < 100 ? `${todo.progress}%` : "");
  if (todo.status !== "done" && todo.status !== "archived") {
    const waiting = handoffNextStep(nextStep);
    if (!nextStep && (todo.status === "needs_me" || todo.status === "blocked") && todo.needsMeReason) {
      waiting.push(todo.needsMeReason);
    }
    section(t("下一步"), ...waiting, prerequisite ?? "");
  }
  section(t("完成标准"), todo.doneWhen);

  const links = new Map<string, string>();
  const source = todo.source;
  if (source?.kind === "lark" || source?.kind === "github") {
    const url = handoffLink(source.url, source.kind);
    if (url) links.set(url, t(sourceKindLabel[source.kind]));
  }
  for (const pr of todo.pullRequests ?? []) {
    const url = handoffLink(pr.url, "github");
    if (url) links.set(url, `PR #${pr.number}`);
  }
  section(t("外部链接"), [...links].map(([url, label]) => `- [${label}](<${url}>)`).join("\n"));
  return sections.join("\n\n");
}
