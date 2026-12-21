import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { copyTextWithFeedback } from "../lib/clipboard";
import { artifactFileName, artifactKey, disambiguateArtifactLabels } from "../lib/conversation-artifacts";
import { t } from "../lib/i18n";
import type {
  ConversationArtifact,
  ExternalFileView,
  FileResolutionOutcome,
  ResolveSessionLinkParams,
  Session,
} from "../protocol";
import { useApp } from "../state";
import { ConversationFilesDialog } from "./ConversationFiles";
import "./artifact-link-choices.css";

type Panel = Extract<FileResolutionOutcome, { status: "ambiguous" | "directory" | "external_directory" }>;
type ExternalDirectoryResult = Extract<FileResolutionOutcome, { status: "external_directory" }>;
type AppRpc = ReturnType<typeof useApp>["rpc"];

async function resolveLink(rpc: AppRpc, params: ResolveSessionLinkParams): Promise<FileResolutionOutcome> {
  try {
    return await rpc<FileResolutionOutcome>("session.resolveLink", params, { quiet: true });
  } catch (error) {
    // Only older daemons lack the method. Never reinterpret a business outcome.
    if (params.baseExternalPath || !(error instanceof Error && "code" in error && error.code === -32601)) throw error;
    const artifact = await rpc<ConversationArtifact>("session.resolveFile", params, { quiet: true });
    return { status: "resolved", artifact };
  }
}

const MAX_CONVERSATION_FILE_PATH = 48;

function shortConversationFilePath(path: string) {
  const compact = path.replace(/\\/g, "/").replace(/\s+/g, " ").trim();
  if (compact.length <= MAX_CONVERSATION_FILE_PATH) return compact;
  const segments = compact.split("/").filter(Boolean);
  const tail = segments.slice(-2).join("/");
  const shortened = tail
    ? `…/${tail}`
    : `…${compact.slice(-(MAX_CONVERSATION_FILE_PATH - 1))}`;
  return shortened.length <= MAX_CONVERSATION_FILE_PATH
    ? shortened
    : `…${shortened.slice(-(MAX_CONVERSATION_FILE_PATH - 1))}`;
}

function LinkChoices({ candidates, anchor, select, close }: {
  candidates: ConversationArtifact[];
  anchor?: DOMRect;
  select: (artifact: ConversationArtifact) => void;
  close: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const hints = disambiguateArtifactLabels(candidates);
  useLayoutEffect(() => {
    const el = panel.current!;
    el.showPopover();
    if (anchor) {
      const left = Math.max(8, Math.min(anchor.left, window.innerWidth - el.offsetWidth - 8));
      const top = anchor.bottom + el.offsetHeight + 12 <= window.innerHeight
        ? anchor.bottom + 5 : Math.max(8, anchor.top - el.offsetHeight - 5);
      Object.assign(el.style, { inset: `${top}px auto auto ${left}px`, margin: "0" });
    }
    el.querySelector("button")?.focus({ preventScroll: true });
    return () => el.hidePopover();
  }, [anchor]);
  const role = { deliverable: t("交付物"), produced: t("已生成"), referenced: t("参考文件") };
  return <div ref={panel} popover="auto" className="artifact-link-choices" role="dialog"
    aria-label={t("选择要打开的文件")} onToggle={e => { if (e.newState === "closed") close(); }}>
    <strong>{t("选择要打开的文件")}</strong>
    {candidates.map(item => <button key={artifactKey(item)} type="button" data-tooltip={item.path}
      onClick={() => { close(); select(item); }}>
      <span><b>{artifactFileName(item)}</b><small>{role[item.role]}</small></span>
      <span className="artifact-choice-dir">{hints.get(artifactKey(item)) || item.path}</span>
      <span>{[item.agentName, item.sessionTitle].filter(Boolean).join(" · ")}</span>
    </button>)}
  </div>;
}

function ExternalDirectoryPanel({ directory, anchor, close }: {
  directory: ExternalDirectoryResult;
  anchor?: DOMRect;
  close: () => void;
}) {
  const { toast } = useApp();
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = panel.current!;
    el.showPopover();
    if (anchor) {
      const left = Math.max(8, Math.min(anchor.left, window.innerWidth - el.offsetWidth - 8));
      const top = anchor.bottom + el.offsetHeight + 12 <= window.innerHeight
        ? anchor.bottom + 5 : Math.max(8, anchor.top - el.offsetHeight - 5);
      Object.assign(el.style, { inset: `${top}px auto auto ${left}px`, margin: "0" });
    }
    el.querySelector("button")?.focus({ preventScroll: true });
    return () => el.hidePopover();
  }, [anchor]);
  const bridge = window.agenta;
  const openLocalFile = bridge?.remoteId ? undefined : bridge?.openLocalFile;
  return <div ref={panel} popover="auto" className="artifact-link-choices" role="dialog"
    aria-label={t("外部目录")} onToggle={event => { if (event.newState === "closed") close(); }}>
    <strong>{t("外部目录")}</strong>
    <button type="button" data-tooltip={directory.path} onClick={() => {
      void copyTextWithFeedback(directory.path, toast, "已复制路径");
      close();
    }}>
      <span><b>{directory.displayPath}</b><small>{t("复制路径")}</small></span>
      <span className="artifact-choice-dir">{t("位于当前会话目录之外")}</span>
    </button>
    {openLocalFile ? <button type="button" onClick={() => {
      void openLocalFile(directory.path, "reveal").catch(() => toast(t("无法打开路径"), "error"));
      close();
    }}>
      <span><b>{t("在 Finder 中显示")}</b></span>
    </button> : null}
  </div>;
}

export function useOpenConversationFile(
  session: Session | undefined,
  activeTab: string | undefined,
  openArtifact: (artifact: ConversationArtifact) => void,
  openExternal: (file: ExternalFileView, sessionId: string) => void,
) {
  const { bootstrap, rpc, toast } = useApp();
  const [panel, setPanel] = useState<{ result: Panel; anchor?: DOMRect }>();
  const requests = useRef<{ latest?: string; pending: Set<string> }>({ pending: new Set() });
  const failureToastUntil = useRef(new Map<string, number>());
  const sessionId = session?.id;
  useLayoutEffect(() => {
    setPanel(undefined);
    return () => { requests.current = { pending: new Set() }; };
  }, [activeTab, sessionId]);

  const openFile = useCallback(async (
    path: string,
    base?: ConversationArtifact,
    owner = base?.sessionId ?? sessionId,
    baseExternalPath?: string,
  ) => {
    if (!owner) return;
    const scope = requests.current;
    const params: ResolveSessionLinkParams = { sessionId: owner, path,
      ...(base && { basePath: base.path, baseSource: base.source }),
      ...(baseExternalPath && { baseExternalPath }) };
    const key = JSON.stringify(params);
    scope.latest = key;
    if (scope.pending.has(key)) return;
    scope.pending.add(key);
    setPanel(undefined);
    const anchor = document.querySelector(".conversation-file-link:is(:focus, :hover)")?.getBoundingClientRect();
    const current = () => requests.current === scope && scope.latest === key;
    function fail(message: string) {
      const now = Date.now();
      for (const [file, expiry] of failureToastUntil.current) {
        if (expiry <= now) failureToastUntil.current.delete(file);
      }
      if (failureToastUntil.current.has(key)) return;
      failureToastUntil.current.set(key, now + 7000);
      toast(message, "error");
    }
    try {
      const result = await resolveLink(rpc, params);
      if (!current()) return;
      switch (result.status) {
        case "resolved": return openArtifact(result.artifact);
        case "external_file": return openExternal(result.file, owner);
        case "ambiguous":
        case "directory":
        case "external_directory": return setPanel({ result, anchor });
        case "outside_scope": return fail(t("链接指向会话目录外的文件：{0}。请让 Agent 将文件保存到当前会话目录。", shortConversationFilePath(result.requested)));
        case "not_found": {
          const name = shortConversationFilePath(result.requested);
          return fail(baseExternalPath || /^(?:\/|~\/|file:)/.test(path)
            ? t("未找到文件：{0}。请确认路径是否正确。", name)
            : t("未找到文件：{0}。请确认文件在当前会话目录中。", name));
        }
        default: result satisfies never;
      }
    } catch (error) {
      if (current()) fail(error instanceof Error && "code" in error ? error.message : t("无法打开文件，请检查连接后重试。"));
    } finally {
      scope.pending.delete(key);
    }
  }, [openArtifact, openExternal, rpc, sessionId, toast]);

  const result = panel?.result;
  const directoryOwner = result?.status === "directory"
    ? session?.id === result.sessionId ? session : bootstrap?.sessions.find(s => s.id === result.sessionId)
    : undefined;
  const close = () => setPanel(undefined);
  const linkPanel = result?.status === "ambiguous"
    ? <LinkChoices candidates={result.candidates} anchor={panel?.anchor} select={openArtifact} close={close} />
    : result?.status === "directory" && directoryOwner
      ? <ConversationFilesDialog key={JSON.stringify(result)} session={directoryOwner} initialPath={result.path}
          close={close} onOpenFile={file => void openFile("./" + file, undefined, result.sessionId)} />
      : result?.status === "external_directory"
        ? <ExternalDirectoryPanel key={result.path} directory={result} anchor={panel?.anchor} close={close} />
        : null;
  return { openFile: session?.id ? openFile : undefined, linkPanel };
}
