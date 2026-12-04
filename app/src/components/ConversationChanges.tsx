import { useEffect, useMemo, useState } from "react";
import { t } from "../lib/i18n";
import { interfaceLanguage } from "../lib/preferences";
import { DiffView, type DiffFeedback } from "./DiffView";

export type { DiffFeedback } from "./DiffView";
export { appendDiffFeedback } from "./DiffView";

export type ConversationChangeSource =
  | { kind: "turn"; turnId: string }
  | { kind: "uncommitted" }
  | { kind: "base"; branch: string }
  | { kind: "commit"; commit: string };

export type ConversationChangeSources = {
  git: boolean;
  baseBranch: string | null;
  branches: readonly string[];
  commits: readonly { id: string; summary: string }[];
  turns: readonly string[];
};

export type ConversationChangeDiff = { diff: string; stat: string };

export type ConversationChangesProps = {
  sessionId: string;
  loadSources: (sessionId: string) => Promise<ConversationChangeSources | null>;
  loadDiff: (sessionId: string, source: ConversationChangeSource) => Promise<ConversationChangeDiff | null>;
  taskBase?: string;
  preferTaskBase?: boolean;
  preferReportedBase?: boolean;
  initialSource?: ConversationChangeSource;
  revision?: string | number;
  turnLabels?: Readonly<Record<string, string>>;
  onFeedback?: (feedback: DiffFeedback) => void;
};

function sourceKey(source: ConversationChangeSource | undefined) {
  switch (source?.kind) {
    case "turn": return `turn:${source.turnId}`;
    case "base": return `base:${source.branch}`;
    case "commit": return `commit:${source.commit}`;
    case "uncommitted": return "uncommitted";
    default: return "";
  }
}

export function ConversationChanges(props: ConversationChangesProps) {
  return <SessionChanges key={JSON.stringify([props.sessionId, sourceKey(props.initialSource)])} {...props} />;
}

function SessionChanges({ sessionId, loadSources, loadDiff, initialSource, taskBase, preferTaskBase, preferReportedBase, revision, turnLabels, onFeedback }: ConversationChangesProps) {
  const [sources, setSources] = useState<ConversationChangeSources | null>();
  const [selection, setSelection] = useState(initialSource);
  const [refresh, setRefresh] = useState(0);
  const [sourceError, setSourceError] = useState(false);
  const [patch, setPatch] = useState<{
    request: object; value: ConversationChangeDiff | null; failed?: boolean;
  }>();
  const english = interfaceLanguage() === "en";

  useEffect(() => {
    let current = true;
    setSourceError(false);
    void loadSources(sessionId).then((value) => {
      if (current) setSources(value);
    }).catch(() => {
      if (current) setSourceError(true);
    });
    return () => { current = false; };
  }, [sessionId, loadSources, revision, refresh]);

  const options = useMemo(() => {
    const result = new Map<string, ConversationChangeSource>();
    if (sources) {
      const push = (source: ConversationChangeSource) => result.set(sourceKey(source), source);
      if (sources.git) push({ kind: "uncommitted" });
      for (const turnId of sources.turns) push({ kind: "turn", turnId });
      for (const branch of sources.branches.filter((name) => !taskBase || name === taskBase || !name.startsWith("agenta/"))) push({ kind: "base", branch });
      for (const { id } of sources.commits) push({ kind: "commit", commit: id });
    }
    return result;
  }, [sources, taskBase]);
  const git = sources?.git;
  const latestTurn = sources?.turns[0];
  const base = preferTaskBase ? taskBase : preferReportedBase ? sources?.baseBranch : undefined;
  const availableBase = base && sources?.branches.includes(base) ? base : undefined;
  const defaultSource = useMemo<ConversationChangeSource | undefined>(() => {
    if (git && availableBase) return { kind: "base", branch: availableBase };
    if (git) return { kind: "uncommitted" };
    if (latestTurn) return { kind: "turn", turnId: latestTurn };
  }, [git, latestTurn, availableBase]);
  const selectedKey = sourceKey(selection);
  const source = selection && (selection === initialSource || options.has(selectedKey)) ? selection : defaultSource;
  const key = sourceKey(source);
  const request = useMemo(() => ({ source }), [source, revision, refresh, loadDiff, sessionId]);

  useEffect(() => {
    if (!request.source) return;
    let current = true;
    void loadDiff(sessionId, request.source).then((value) => {
      if (current) setPatch({ request, value });
    }).catch(() => {
      if (current) setPatch({ request, value: null, failed: true });
    });
    return () => { current = false; };
  }, [sessionId, loadDiff, request]);

  const labelSource = (entry: ConversationChangeSource) => {
    switch (entry.kind) {
      case "uncommitted": return english ? "Uncommitted" : "未提交改动";
      case "turn": return turnLabels?.[entry.turnId] ??
        `${english ? "Turn" : "回合"} ${entry.turnId.slice(0, 8)}`;
      case "base": return entry.branch === sources?.baseBranch
        ? `${entry.branch} (${english ? "default" : "默认"})` : entry.branch;
      case "commit": {
        const summary = sources?.commits.find(({ id }) => id === entry.commit)?.summary;
        return [entry.commit.slice(0, 8), summary].filter(Boolean).join(" · ");
      }
    }
  };
  const groupLabels = { turn: english ? "Completed turns" : "已结束回合",
    base: english ? "Compare with base branch" : "与基准分支比较", commit: english ? "Commit" : "提交" };
  const currentPatch = patch?.request === request ? patch : undefined;
  const failed = sourceError || currentPatch?.failed;
  const diff = failed ? undefined : currentPatch?.value;
  const unavailable = source?.kind === "turn"
    ? (english ? "This turn has no saved workspace changes." : "此回合没有可用的工作区变更记录。")
    : t("当前不可用");
  let message = "";
  if (failed) message = t("读取变更失败");
  else if ((source && diff === undefined) || (!source && sources === undefined)) message = t("读取变更…");
  else if (diff === null) message = unavailable;
  else if (!source && sources === null) message = t("当前不可用");
  else if (!diff?.diff.trim()) message = t("没有变更");

  return (
    <section className="conversation-changes" aria-label={t("变更")}>
      <div className="conversation-changes-controls">
        {taskBase && options.has(`base:${taskBase}`) ? <button type="button" className="ghost-button" aria-pressed={key === `base:${taskBase}`}
          onClick={() => setSelection({ kind: "base", branch: taskBase })}>
          {english ? "Task branch diff" : "本任务分支差异"} · {taskBase}
        </button> : null}
        {source ? <select value={key}
          aria-label={english ? "Change source" : "变更来源"} onChange={(event) => setSelection(options.get(event.target.value))}>
          {!options.has(key) ? <option value={key}>{labelSource(source)}</option> : null}
          {sources?.git ? <option value="uncommitted">{labelSource({ kind: "uncommitted" })}</option> : null}
          {(["turn", "base", "commit"] as const).map((kind) => {
            const entries = [...options].filter(([, entry]) => entry.kind === kind);
            return entries.length ? <optgroup key={kind} label={groupLabels[kind]}>
              {entries.map(([id, entry]) => <option key={id} value={id}>{labelSource(entry)}</option>)}
            </optgroup> : null;
          })}
        </select> : null}
        <button className="ghost-button" type="button" onClick={() => setRefresh((value) => value + 1)}>{t("刷新")}</button>
      </div>
      {message ? <p className="conversation-changes-message" role="status">{message}</p> : null}
      {diff?.stat.trim() ? <details className="conversation-changes-stat">
        <summary>{t("变更统计")}</summary>
        <pre className="diff-stat">{diff.stat}</pre>
      </details> : null}
      {diff?.diff.trim() ? <>
        {onFeedback ? <p className="conversation-changes-message">
          {english ? "Select a line number to comment. Shift-click to extend within the same hunk."
            : "点击行号添加反馈，按住 Shift 点击可在同一变更块中扩展范围。"}
        </p> : null}
        <DiffView key={key} diff={diff.diff} onFeedback={onFeedback} />
      </> : null}
    </section>
  );
}
