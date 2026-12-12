import { RefreshCwIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { cn } from "../lib/cn";
import {
  partitionChangeBranches,
  sourceKey,
  type ConversationChangeDiff,
  type ConversationChangeSource,
  type ConversationChangeSources,
} from "../lib/conversation-changes";
import { t } from "../lib/i18n";
import { ChangeSourcePicker } from "./ChangeSourcePicker";
import { DiffView, type DiffFeedback } from "./DiffView";

export type { DiffFeedback } from "./DiffView";
export { appendDiffFeedback } from "./DiffView";
export type {
  ConversationChangeDiff,
  ConversationChangeSource,
  ConversationChangeSources,
} from "../lib/conversation-changes";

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

export function ConversationChanges(props: ConversationChangesProps) {
  return <SessionChanges key={JSON.stringify([props.sessionId, sourceKey(props.initialSource)])} {...props} />;
}

function SessionChanges({
  sessionId,
  loadSources,
  loadDiff,
  initialSource,
  taskBase,
  preferTaskBase,
  preferReportedBase,
  revision,
  turnLabels,
  onFeedback,
}: ConversationChangesProps) {
  const [sources, setSources] = useState<ConversationChangeSources | null>();
  const [selection, setSelection] = useState(initialSource);
  const [refresh, setRefresh] = useState(0);
  const [sourceError, setSourceError] = useState(false);
  const [patch, setPatch] = useState<{
    request: object;
    value: ConversationChangeDiff | null;
    failed?: boolean;
  }>();

  useEffect(() => {
    let current = true;
    setSourceError(false);
    void loadSources(sessionId)
      .then((value) => {
        if (current) setSources(value);
      })
      .catch(() => {
        if (current) setSourceError(true);
      });
    return () => {
      current = false;
    };
  }, [sessionId, loadSources, revision, refresh]);

  const options = useMemo(() => {
    const result = new Map<string, ConversationChangeSource>();
    if (sources) {
      const push = (source: ConversationChangeSource) => result.set(sourceKey(source), source);
      if (sources.git) push({ kind: "uncommitted" });
      for (const turnId of sources.turns) push({ kind: "turn", turnId });
      for (const branch of sources.branches.filter(
        (name) => !taskBase || name === taskBase || !name.startsWith("agenta/"),
      )) {
        push({ kind: "base", branch });
      }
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
  const source =
    selection && (selection === initialSource || options.has(selectedKey))
      ? selection
      : defaultSource;
  const key = sourceKey(source);
  const request = useMemo(() => ({ source }), [source, revision, refresh, loadDiff, sessionId]);

  const { primary: primaryBranches, managed: managedBranches } = useMemo(
    () =>
      partitionChangeBranches(sources?.branches ?? [], {
        baseBranch: sources?.baseBranch,
        taskBase,
        selectedBranch: source?.kind === "base" ? source.branch : undefined,
      }),
    [sources?.branches, sources?.baseBranch, taskBase, source],
  );

  useEffect(() => {
    if (!request.source) return;
    let current = true;
    void loadDiff(sessionId, request.source)
      .then((value) => {
        if (current) setPatch({ request, value });
      })
      .catch(() => {
        if (current) setPatch({ request, value: null, failed: true });
      });
    return () => {
      current = false;
    };
  }, [sessionId, loadDiff, request]);

  const currentPatch = patch?.request === request ? patch : undefined;
  const failed = sourceError || currentPatch?.failed;
  const diff = failed ? undefined : currentPatch?.value;
  const loading = Boolean(
    !failed && ((source && diff === undefined) || (!source && sources === undefined)),
  );
  const unavailable =
    source?.kind === "turn"
      ? t("此回合没有可用的工作区变更记录。")
      : t("当前不可用");

  let message = "";
  if (failed) message = t("读取变更失败");
  else if (loading) message = t("读取变更…");
  else if (diff === null) message = unavailable;
  else if (!source && sources === null) message = t("当前不可用");
  else if (!diff?.diff.trim()) message = t("没有变更");

  const showUncommittedToggle = Boolean(sources?.git && source && source.kind !== "uncommitted");
  const showBaseToggle = Boolean(
    sources?.git &&
      source?.kind === "uncommitted" &&
      !taskBase &&
      sources.baseBranch &&
      options.has(`base:${sources.baseBranch}`),
  );

  return (
    <section className="conversation-changes" aria-label={t("变更")}>
      <div className="conversation-changes-controls">
        {taskBase && options.has(`base:${taskBase}`) ? (
          <button
            type="button"
            className="ghost-button conversation-changes-shortcut"
            aria-pressed={key === `base:${taskBase}`}
            onClick={() => setSelection({ kind: "base", branch: taskBase })}
          >
            {t("本任务分支差异")} · {taskBase}
          </button>
        ) : null}

        {source ? (
          <ChangeSourcePicker
            source={source}
            sources={sources}
            primaryBranches={primaryBranches}
            managedBranches={managedBranches}
            allowManaged={!taskBase}
            turnLabels={turnLabels}
            onSelect={(next) => setSelection(next)}
          />
        ) : null}

        {showUncommittedToggle ? (
          <button
            type="button"
            className="ghost-button conversation-changes-shortcut"
            onClick={() => setSelection({ kind: "uncommitted" })}
          >
            {t("未提交改动")}
          </button>
        ) : showBaseToggle && sources?.baseBranch ? (
          <button
            type="button"
            className="ghost-button conversation-changes-shortcut"
            onClick={() => setSelection({ kind: "base", branch: sources.baseBranch! })}
          >
            {t("对比 {0}", sources.baseBranch)}
          </button>
        ) : null}

        <button
          className="ghost-button conversation-changes-refresh"
          type="button"
          onClick={() => setRefresh((value) => value + 1)}
        >
          <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} aria-hidden="true" />
          <span>{t("刷新")}</span>
        </button>
      </div>

      {message ? (
        <p className="conversation-changes-message" role="status">
          {message}
        </p>
      ) : null}

      {source ? (
        <DiffView
          key={key}
          scope={JSON.stringify([sessionId, key])}
          diff={diff?.diff}
          onFeedback={onFeedback}
        />
      ) : null}
    </section>
  );
}
