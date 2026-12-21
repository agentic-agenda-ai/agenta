import { CopyIcon, FolderOpenIcon, SparklesIcon, SquareArrowOutUpRightIcon, XIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { copyTextWithFeedback } from "../lib/clipboard";
import { t } from "../lib/i18n";
import type { ConversationSkillDetail, ConversationSkillParams } from "../protocol";
import { useApp } from "../state";
import type { useConversationWorkspace } from "./ConversationArtifacts";
import type { SkillLinks } from "./ConversationSkillLink";
import { Markdown } from "./Markdown";
import { ModalBackdrop, ResizableDialog } from "./ui";
import type { useConversationSkills } from "./useConversationSkills";
import "./ConversationSkillDialog.css";

export function useSkillInspector(
  { scope, params, skills }: ReturnType<typeof useConversationSkills>,
  available?: ReadonlyMap<string, string | undefined>,
  openFile?: ReturnType<typeof useConversationWorkspace>["openFile"],
) {
  const trigger = useRef<HTMLElement>(null);
  const [chosen, setChosen] = useState<{ scope: string; name: string; afterClose?: () => void }>();
  useEffect(() => setChosen(undefined), [scope]);

  const links = useMemo<SkillLinks>(() => ({
    names: new Set(available ? available.keys() : skills.map((skill) => skill.name)),
    byPath: new Map(skills.flatMap(({ path, aliasPath, name }) =>
      [path, aliasPath].flatMap((file) => file ? [[file, name] as const] : []))),
    open(name, element, afterClose) {
      trigger.current = element;
      setChosen({ scope, name, afterClose });
    },
  }), [scope, skills, available]);

  const selected = chosen?.scope === scope ? chosen.name : undefined;
  const request = useMemo(() => selected && params ? { ...params, name: selected } : undefined, [selected, params]);
  const skill = skills.find((entry) => entry.name === selected);
  const dialog = request && links.names.has(request.name) ? (
    <SkillDialog key={request.name} params={request} description={skill?.description ?? available?.get(request.name)}
      openFile={openFile ? (path, base) => openFile(path, undefined, request.sessionId ?? undefined, base) : undefined}
      hasFile={Boolean(skill?.path)} trigger={trigger} onClose={() => {
        setChosen(undefined);
        chosen?.afterClose?.();
      }} />
  ) : null;
  return { links, dialog };
}

function SkillDialog({ params, description, hasFile, trigger, onClose, openFile }: {
  openFile?: (path: string, base: string) => void;
  params: ConversationSkillParams;
  description?: string;
  hasFile: boolean;
  trigger: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const titleId = useId();
  const { connection, rpc, toast } = useApp();
  const [source, setSource] = useState(false);
  const [detail, setDetail] = useState<ConversationSkillDetail>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const online = connection === "online";
  useEffect(() => {
    if (!online || !hasFile) return;
    let active = true;
    setFailed(false);
    void rpc<ConversationSkillDetail>("runtime.conversationSkill", params, { quiet: true }).then((result) => {
      if (active) setDetail(result);
    }).catch(() => {
      if (active) {
        setDetail(undefined);
        setFailed(true);
      }
    });
    return () => { active = false; };
  }, [hasFile, online, params, revision, rpc]);

  const desktop = window.agenta?.remoteId ? undefined : window.agenta?.openLocalFile;
  const open = (action: "default" | "reveal") => {
    if (detail) void desktop?.(detail.path, action).catch(() => toast(t("文件不可用"), "error"));
  };
  const body = detail?.content.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "").trim();
  return (
    <ModalBackdrop onClose={onClose} returnFocus={trigger}>
      <ResizableDialog className="modal conversation-skill-dialog" width={660} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="modal-head">
          <SparklesIcon size={19} aria-hidden="true" />
          <h2 id={titleId}>{params.name}</h2>
          <button type="button" className="close" onClick={onClose} aria-label={t("关闭")}><XIcon size={17} /></button>
        </header>
        {(detail?.description || description) && <p className="skill-summary">{detail?.description || description}</p>}
        {detail && (
          <div className="skill-toolbar">
            <div className="skill-switch" role="group" aria-label={t("技能视图")}>
              <button type="button" aria-pressed={!source} onClick={() => setSource(false)}>{t("说明")}</button>
              <button type="button" aria-pressed={source} onClick={() => setSource(true)}>{t("源文件")}</button>
            </div>
            {desktop && <button type="button" onClick={() => open("default")} disabled={!online}>
              {t("打开 SKILL.md")} <SquareArrowOutUpRightIcon size={13} />
            </button>}
          </div>
        )}
        {detail ? (
          <div className="skill-document t3-chat-scope" key={String(source)} tabIndex={0}>
            {source ? <pre>{detail.content}</pre> : <Markdown text={body || t("技能文件中没有正文。")}
              documentContext={{ mode: "external" }}
              onOpenFile={openFile ? path => { onClose(); openFile(path, detail.path); } : undefined} />}
          </div>
        ) : (
          <div className="skill-status" role="status">
            {!hasFile ? t("此技能由运行时提供，没有可查看的本地文件。")
              : !online ? t("连接恢复后将自动加载技能说明")
              : failed ? <>{t("无法读取技能文件")} <button type="button" onClick={() => setRevision((n) => n + 1)}>{t("重试")}</button></>
              : t("正在读取技能说明…")}
          </div>
        )}
        {detail && (
          <footer>
            <span data-tooltip={detail.path} data-tooltip-overflow="" dir="ltr">{detail.path}</span>
            <button type="button" aria-label={t("复制路径")} data-tooltip={t("复制路径")}
              onClick={() => void copyTextWithFeedback(detail.path, toast)}><CopyIcon size={15} /></button>
            {desktop && <button type="button" aria-label={t("在 Finder 中显示")} data-tooltip={t("在 Finder 中显示")}
              onClick={() => open("reveal")} disabled={!online}><FolderOpenIcon size={16} /></button>}
          </footer>
        )}
      </ResizableDialog>
    </ModalBackdrop>
  );
}
