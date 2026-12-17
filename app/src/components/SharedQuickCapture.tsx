import { useLayoutEffect, useState, type FormEvent, type ReactEventHandler, type RefObject } from "react";
import { t } from "../lib/i18n";
import type { SharedCaptureTarget } from "../lib/quickCaptureDraft";
import { captureIsComposing, firstCaptureLine } from "../lib/quickCaptureInput";
import { summarizeTodoTitle } from "../lib/todos";
import type { SpaceProject } from "../protocol/SpaceProject";
import type { SpaceSnapshot } from "../protocol/SpaceSnapshot";
import type { SpaceSummary } from "../protocol/SpaceSummary";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { MarkdownField } from "./MarkdownField";

type LoadResult<T> = T[] | "failed" | undefined;

export function SharedProjectPicker({ idPrefix, selection, reload, busy, onSelection, onTarget }: {
  idPrefix: string;
  selection?: SharedCaptureTarget;
  reload?: number;
  busy: boolean;
  onSelection?: (target?: SharedCaptureTarget) => void;
  onTarget: (target?: SharedCaptureTarget) => void;
}) {
  const { rpc, connection } = useApp();
  const [spaces, setSpaces] = useState<LoadResult<SpaceSummary>>();
  const [spaceId, setSpaceId] = useState(selection?.spaceId ?? "");
  const [projectId, setProjectId] = useState(selection?.projectId ?? "");
  const [projectLoad, setProjectLoad] = useState<{ spaceId: string; result: LoadResult<SpaceProject> }>();
  const [attempt, retry] = useState(0);
  const online = connection === "online";
  const space = Array.isArray(spaces) ? spaces.find((entry) => entry.id === spaceId) : undefined;
  const projects = space && projectLoad?.spaceId === space.id ? projectLoad.result : undefined;
  const project = Array.isArray(projects) ? projects.find((entry) => entry.id === projectId) : undefined;
  const spaceReady = online && Array.isArray(spaces);
  const projectReady = online && Array.isArray(projects);

  useLayoutEffect(() => {
    setSpaces(undefined);
    setProjectLoad(undefined);
    if (!online) return;
    let active = true;
    void rpc<SpaceSummary[]>("space.list", {}).then((result) => {
      if (active) setSpaces(result);
    }).catch(() => { if (active) setSpaces("failed"); });
    return () => { active = false; };
  }, [online, rpc, reload, attempt]);

  const availableSpaceId = space?.id;
  useLayoutEffect(() => {
    setProjectLoad(undefined);
    if (!online || !availableSpaceId) return;
    let active = true;
    void rpc<SpaceSnapshot>("space.get", { spaceId: availableSpaceId }).then((snapshot) => {
      if (active) setProjectLoad({ spaceId: availableSpaceId, result: snapshot.projects ?? [] });
    }).catch(() => { if (active) setProjectLoad({ spaceId: availableSpaceId, result: "failed" }); });
    return () => { active = false; };
  }, [online, rpc, availableSpaceId]);

  useLayoutEffect(() => {
    onTarget(online && space && project && !project.archived
      ? { spaceId: space.id, projectId: project.id, spaceName: space.name, projectName: project.name }
      : undefined);
  }, [online, space, project, onTarget]);

  const availableProjects = Array.isArray(projects) ? projects.filter((entry) => !entry.archived) : [];
  const notice = !online ? "连接恢复后可用"
    : spaces === "failed" ? "加载协作空间失败。"
    : !spaces ? "正在加载协作空间…"
    : !spaces.length ? "还没有协作空间，请先创建或加入一个空间。"
    : spaceId && !space ? "上次选择的协作空间已不可用。"
    : projects === "failed" ? "加载共享项目失败。"
    : space && !projects ? "正在加载共享项目…"
    : project?.archived ? "所选项目已归档，请选择其他项目。"
    : projectReady && projectId && !project ? "上次选择的共享项目已不可用。"
    : projectReady && availableProjects.length === 0 ? "此空间没有可用的共享项目。"
    : "";

  return (
    <>
      <div className="form-row-2">
        <div>
          <label className="field-label" htmlFor={`${idPrefix}-space`}>{t("协作空间")}</label>
          <ChoiceSelect id={`${idPrefix}-space`} value={space?.id ?? ""} disabled={busy || !spaceReady || !spaces.length}
            options={[
              { value: "", label: t("选择协作空间") },
              ...(Array.isArray(spaces) ? spaces.map((entry) => ({ value: entry.id, label: entry.name })) : []),
            ]} onChange={(id) => {
              onSelection?.(undefined);
              setProjectLoad(undefined);
              setProjectId("");
              setSpaceId(id);
            }} />
        </div>
        <div>
          <label className="field-label" htmlFor={`${idPrefix}-project`}>{t("共享项目")}</label>
          <ChoiceSelect id={`${idPrefix}-project`} value={project && !project.archived ? project.id : ""}
            disabled={busy || !projectReady || !availableProjects.length}
            options={[
              { value: "", label: t("选择共享项目") },
              ...availableProjects.map((entry) => ({ value: entry.id, label: entry.name })),
            ]} onChange={(id) => {
              const selected = availableProjects.find((entry) => entry.id === id);
              setProjectId(id);
              onSelection?.(space && selected
                ? { spaceId: space.id, projectId: selected.id, spaceName: space.name, projectName: selected.name }
                : undefined);
            }} />
        </div>
      </div>
      {notice ? (
        <div className="capture-target-status">
          <p className="capture-sharing-note" role="status">{t(notice)}</p>
          {online && (spaces === "failed" || projects === "failed") ? (
            <button className="ghost-button" type="button" disabled={busy} onClick={() => retry((value) => value + 1)}>
              {t("重试")}
            </button>
          ) : null}
        </div>
      ) : space && project ? (
        <p className="capture-sharing-note" role="status">{t("此 Todo 将对「{0}」的空间成员可见。", space.name)}</p>
      ) : null}
    </>
  );
}

export function SharedQuickCapture({
  text, doneWhen, busy, inputRef, composing, selection, reload, failure, onSelection,
  onText, onSelect, onDoneWhen, onBack, onSave,
}: {
  text: string;
  doneWhen: string;
  busy: boolean;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  composing: RefObject<boolean>;
  selection?: SharedCaptureTarget;
  reload: number;
  failure: string;
  onSelection: (target?: SharedCaptureTarget) => void;
  onText: (text: string) => void;
  onSelect: ReactEventHandler<HTMLTextAreaElement>;
  onDoneWhen: (value: string) => void;
  onBack: () => void;
  onSave: (target: SharedCaptureTarget, fields: { title: string; description: string; doneWhen: string }) => void;
}) {
  const { connection } = useApp();
  const [target, setTarget] = useState<SharedCaptureTarget>();
  const online = connection === "online";
  const title = summarizeTodoTitle(firstCaptureLine(text.trim()));

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!online || busy || !target || !title || composing.current) return;
    onSave(target, { title, description: text.trim(), doneWhen });
  }

  return (
    <form className="capture-panel" onSubmit={save} onKeyDown={(event) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        if (composing.current || captureIsComposing(event.nativeEvent)) return;
        event.preventDefault();
        if (!busy && !event.repeat) onBack();
      } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) &&
        !event.altKey && !event.shiftKey && !composing.current && !captureIsComposing(event.nativeEvent)) {
        event.preventDefault();
        if (!event.repeat) event.currentTarget.requestSubmit();
      }
    }}>
      <div className="capture-content">
        <div className="capture-input">
          <div className="capture-command-field">
            <textarea ref={inputRef} aria-label={t("Todo 内容")} value={text} readOnly={busy} rows={2}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onSelect={onSelect} onChange={(event) => {
                onText(event.currentTarget.value);
                onSelect(event);
              }} />
          </div>
        </div>
        <div className="capture-body">
          <SharedProjectPicker idPrefix="capture-shared" selection={selection} reload={reload} busy={busy}
            onSelection={onSelection} onTarget={setTarget} />
          <div>
            <label className="field-label" htmlFor="capture-shared-criteria">{t("完成标准")}</label>
            <MarkdownField id="capture-shared-criteria" className="textarea" rows={2}
              aria-label={t("完成标准")} value={doneWhen} readOnly={busy}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onChange={onDoneWhen} />
          </div>
          {failure ? <p className="capture-error" role="alert">{failure}</p> : null}
        </div>
      </div>
      <div className="capture-footer">
        <button className="ghost-button" type="button" disabled={busy} onClick={onBack}>{t("返回个人快录")}</button>
        <button className="primary-button" type="submit" disabled={!online || busy || !target || !title}>
          {t(busy ? "保存中…" : "保存到共享项目")}
        </button>
      </div>
    </form>
  );
}
