import { useEffect, useState, type FormEvent } from "react";
import { t } from "../lib/i18n";
import { firstCaptureLine } from "../lib/quickCaptureInput";
import { summarizeTodoTitle } from "../lib/todos";
import type { SpaceProject } from "../protocol/SpaceProject";
import type { SpaceSnapshot } from "../protocol/SpaceSnapshot";
import type { SpaceSummary } from "../protocol/SpaceSummary";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";

export type SharedCaptureTarget = {
  spaceId: string;
  projectId: string;
  spaceName: string;
  projectName: string;
};

export function SharedQuickCapture({ text, doneWhen, busy, onText, onDoneWhen, onBack, onSave }: {
  text: string;
  doneWhen: string;
  busy: boolean;
  onText: (text: string) => void;
  onDoneWhen: (value: string) => void;
  onBack: () => void;
  onSave: (target: SharedCaptureTarget, fields: { title: string; description: string; doneWhen: string }) => void;
}) {
  const { rpc, connection } = useApp();
  const [spaces, setSpaces] = useState<SpaceSummary[]>();
  const [spaceId, setSpaceId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [projects, setProjects] = useState<SpaceProject[]>();
  const [failed, setFailed] = useState(false);
  const online = connection === "online";
  const space = spaces?.find((entry) => entry.id === spaceId);
  const project = projects?.find((entry) => entry.id === projectId);
  const title = summarizeTodoTitle(firstCaptureLine(text.trim()));

  useEffect(() => {
    if (!online) return;
    let active = true;
    void rpc<SpaceSummary[]>("space.list", {}).then((result) => {
      if (active) setSpaces(result);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [online, rpc]);

  useEffect(() => {
    if (!online || !spaceId) return;
    let active = true;
    void rpc<SpaceSnapshot>("space.get", { spaceId }).then((snapshot) => {
      if (active) setProjects((snapshot.projects ?? []).filter((project) => !project.archived));
    }).catch(() => { if (active) setProjects([]); });
    return () => { active = false; };
  }, [online, rpc, spaceId]);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!online || busy || !space || !project || !title) return;
    onSave({ spaceId, projectId, spaceName: space.name, projectName: project.name },
      { title, description: text.trim(), doneWhen });
  }

  return (
    <form className="capture-panel" onSubmit={save} onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onBack();
    }}>
      <div className="capture-input">
        <div className="capture-command-field">
          <textarea aria-label={t("Todo 内容")} value={text} readOnly={busy} rows={2}
            onChange={(event) => onText(event.currentTarget.value)} />
        </div>
      </div>
      <div className="capture-body">
        <div className="row-2">
          <div>
            <label className="field-label" htmlFor="capture-shared-space">{t("协作空间")}</label>
            <ChoiceSelect id="capture-shared-space" value={spaceId} disabled={busy || !online || !spaces?.length}
              options={[
                { value: "", label: t("选择协作空间") },
                ...(spaces ?? []).map((entry) => ({ value: entry.id, label: entry.name })),
              ]} onChange={(id) => {
                setProjects(undefined);
                setProjectId("");
                setSpaceId(id);
              }} />
          </div>
          <div>
            <label className="field-label" htmlFor="capture-shared-project">{t("共享项目")}</label>
            <ChoiceSelect id="capture-shared-project" value={projectId} disabled={busy || !online || !projects?.length}
              options={[
                { value: "", label: t("选择共享项目") },
                ...(projects ?? []).map((entry) => ({ value: entry.id, label: entry.name })),
              ]} onChange={setProjectId} />
          </div>
        </div>
        <div>
          <label className="field-label" htmlFor="capture-shared-criteria">{t("完成标准")}</label>
          <textarea id="capture-shared-criteria" className="textarea" rows={2} value={doneWhen}
            readOnly={busy} onChange={(event) => onDoneWhen(event.currentTarget.value)} />
        </div>
        {space && project ? (
          <p className="capture-sharing-note" role="status">{t("此 Todo 将对「{0}」的空间成员可见。", space.name)}</p>
        ) : !online || failed || spaces?.length === 0 || (space && projects?.length === 0) ? (
          <p className="capture-sharing-note" role="status">{t(!online ? "连接恢复后可用" : failed
            ? "加载协作空间失败。" : "没有可保存的共享项目。")}</p>
        ) : null}
      </div>
      <div className="capture-footer">
        <button className="ghost-button" type="button" disabled={busy} onClick={onBack}>{t("返回个人快录")}</button>
        <button className="primary-button" type="submit" disabled={!online || busy || !space || !project || !title}>
          {t(busy ? "保存中…" : "保存到共享项目")}
        </button>
      </div>
    </form>
  );
}
