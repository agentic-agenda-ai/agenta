import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { SpaceGroup } from "../protocol/SpaceGroup";
import type { SpaceReviewDecision } from "../protocol/SpaceReviewDecision";
import type { SpaceSnapshot } from "../protocol/SpaceSnapshot";
import type { SpaceSummary } from "../protocol/SpaceSummary";
import type { SpaceTodo } from "../protocol/SpaceTodo";
import { copyTextWithFeedback } from "../lib/clipboard";
import { dateTime, runtimeLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { useApp } from "../state";
import "./spaces.css";

const stages = { open: "待开始", in_progress: "进行中", in_review: "待验收", done: "已完成" } as const;
const runStages = { queued: "排队中", running: "运行中", in_review: "待验收", failed: "执行失败" } as const;

type Mutation = (method: string, params: object, onSuccess?: () => void) => void;

function NameForm({ label, action, onCreate }: {
  label: string;
  action: string;
  onCreate: (name: string, reset: () => void) => void;
}) {
  const [name, setName] = useState("");
  return (
    <form className="space-actions" onSubmit={(event) => {
      event.preventDefault();
      if (name.trim()) onCreate(name.trim(), () => setName(""));
    }}>
      <input aria-label={t(label)} placeholder={t(label)} required value={name}
        onChange={(event) => setName(event.target.value)} />
      <button className="ghost-button" disabled={!name.trim()}>{t(action)}</button>
    </form>
  );
}

function TodoFields({ todo }: { todo?: SpaceTodo }) {
  return (
    <>
      <label>{t("标题")}<input name="title" defaultValue={todo?.title} required /></label>
      <label>{t("描述")}<textarea name="description" defaultValue={todo?.description} rows={3} /></label>
      <label>{t("完成标准")}<textarea name="doneWhen" defaultValue={todo?.doneWhen} rows={2} /></label>
    </>
  );
}

function todoFields(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
  const fields = new FormData(event.currentTarget);
  return {
    title: String(fields.get("title") ?? "").trim(),
    description: String(fields.get("description") ?? "").trim(),
    doneWhen: String(fields.get("doneWhen") ?? "").trim(),
  };
}

export function SpacesView() {
  const { connection, rpc } = useApp();
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [load, setLoad] = useState(0);
  const [listError, setListError] = useState(false);
  const online = connection === "online";

  useEffect(() => {
    if (!online) return;
    let current = true;
    setBusy(true);
    setListError(false);
    void rpc<SpaceSummary[]>("space.list").then((result) => {
      if (!current) return;
      setSpaces(result);
      setSelected((id) => result.some((space) => space.id === id) ? id : result[0]?.id ?? "");
    }).catch(() => {
      if (current) setListError(true);
    }).finally(() => {
      if (current) setBusy(false);
    });
    return () => { current = false; };
  }, [rpc, online, load]);

  async function create(name: string) {
    setBusy(true);
    try {
      const summary = await rpc<SpaceSummary>("space.create", { name });
      setSpaces((items) => [...items, summary]);
      setSelected(summary.id);
      setCreating(false);
    } catch {
      // The RPC toast displays the reason and the form keeps the entered name.
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="spaces-view" aria-label={t("协作空间")}>
      <header className="detail-header space-actions">
        <h1>{t("协作空间")}</h1>
        <fieldset className="space-actions" disabled={!online || busy}>
          {spaces.length > 0 ? (
            <select aria-label={t("切换空间")} value={selected} onChange={(event) => {
              setSelected(event.target.value);
              setCreating(false);
            }}>
              {spaces.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
            </select>
          ) : null}
          <button className="ghost-button" type="button" onClick={() => setCreating(!creating)}>
            {t(creating ? "取消" : "新建空间")}
          </button>
          {listError ? <button className="ghost-button" type="button" onClick={() => setLoad(load + 1)}>{t("重试")}</button> : null}
        </fieldset>
      </header>
      {creating ? (
        <fieldset className="space-create" disabled={!online || busy}>
          <NameForm label="空间名称" action="创建空间" onCreate={(name) => void create(name)} />
        </fieldset>
      ) : null}
      {!online ? <p className="space-note" role="status">{t("连接恢复后可用")}</p> : null}
      {selected ? <SpaceBoard key={selected} spaceId={selected} online={online} />
        : online && !busy && !creating && !listError ? <p className="space-note">{t("还没有协作空间")}</p> : null}
    </main>
  );
}

function SpaceBoard({ spaceId, online }: { spaceId: string; online: boolean }) {
  const { rpc, toast } = useApp();
  const [space, setSpace] = useState<SpaceSnapshot>();
  const [busy, setBusy] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [tab, setTab] = useState<"todos" | "manage">("todos");
  const [todoId, setTodoId] = useState("");
  const [creating, setCreating] = useState(false);
  const [invitation, setInvitation] = useState<{ url: string; method: string; local: boolean }>();
  const todo = space?.todos.find((item) => item.id === todoId);
  const locked = busy || !online;

  useEffect(() => {
    if (!online) return;
    let current = true;
    setBusy(true);
    void rpc<SpaceSnapshot>("space.get", { spaceId }).then((snapshot) => {
      if (current) {
        setSpace(snapshot);
        setNeedsRefresh(false);
      }
    }).catch(() => {
      if (current) setNeedsRefresh(true);
    }).finally(() => {
      if (current) setBusy(false);
    });
    return () => { current = false; };
  }, [rpc, spaceId, online]);

  async function read() {
    setSpace(await rpc<SpaceSnapshot>("space.get", { spaceId }));
    setNeedsRefresh(false);
  }

  async function run(work: () => Promise<void>) {
    if (locked) return;
    setBusy(true);
    try {
      await work();
    } catch {
      setNeedsRefresh(true);
    } finally {
      setBusy(false);
    }
  }

  const mutate: Mutation = (method, params, onSuccess) => {
    if (needsRefresh) return;
    void run(async () => {
      const result = await rpc<SpaceTodo | undefined>(method, { ...params, spaceId });
      onSuccess?.();
      if (method === "space.todoCreate") {
        setCreating(false);
        setTodoId(result?.id ?? "");
      }
      await read();
    });
  };

  function invite(method: "space.invite" | "space.agentInvite", params?: object, onSuccess?: () => void) {
    void run(async () => {
      const { url } = await rpc<{ url: string }>(method, { ...params, spaceId });
      const local = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
      setInvitation({ url, method, local });
      onSuccess?.();
      await copyTextWithFeedback(url, toast, "邀请链接已复制");
      await read();
    });
  }

  return (
    <>
      <div className="space-toolbar space-actions">
        {space ? (
          <>
            <button className="tab" aria-pressed={tab === "todos"} onClick={() => setTab("todos")}>{t("全部 Todo")}</button>
            <button className="tab" aria-pressed={tab === "manage"} onClick={() => setTab("manage")}>{t("成员、小组和 Agent")}</button>
          </>
        ) : null}
        {tab === "manage" && invitation ? (
          <button className="ghost-button" type="button" disabled={locked}
            onClick={() => void copyTextWithFeedback(invitation.url, toast, "邀请链接已复制")}>
            {t("再次复制上次邀请")}
          </button>
        ) : null}
        <button className="ghost-button space-refresh" disabled={locked} onClick={() => void run(read)}>{t("刷新")}</button>
      </div>
      {needsRefresh ? <p className="space-note todo-inline-error" role="alert">{t("请刷新空间后重试。")}</p> : null}
      {space && tab === "todos" ? (
        <div className="space-board">
          <section className="space-list" aria-label={t("全部 Todo")}>
            <div className="space-actions space-list-top">
              <button className="ghost-button" disabled={locked || needsRefresh} onClick={() => setCreating(true)}>{t("新建 Todo")}</button>
            </div>
            {!space.todos.length ? <p className="space-note">{t("还没有 Todo")}</p> : null}
            {space.todos.map((item) => (
              <button type="button" key={item.id} aria-current={!creating && todoId === item.id || undefined}
                className={`todo-row${!creating && todoId === item.id ? " selected" : ""}`}
                onClick={() => { setTodoId(item.id); setCreating(false); }}>
                <strong className="todo-title">{item.title}</strong>
                <span className="todo-meta"><span className={`chip ${item.status === "in_review" ? "orange" : "dim"}`}>{t(stages[item.status])}</span>
                  <span>{dateTime(item.updatedAt)}</span>
                </span>
              </button>
            ))}
          </section>
          <section className="space-detail">
            {creating ? (
              <fieldset disabled={locked || needsRefresh}>
                <form className="space-fields" onSubmit={(event) => {
                  const fields = todoFields(event);
                  if (fields.title) mutate("space.todoCreate", fields);
                }}>
                  <h2>{t("新建 Todo")}</h2>
                  <TodoFields />
                  <div className="space-actions">
                    <button className="primary primary-button">{t("创建 Todo")}</button>
                    <button type="button" className="ghost-button" onClick={() => setCreating(false)}>{t("取消")}</button>
                  </div>
                </form>
              </fieldset>
            ) : todo ? (
              <SpaceTodoDetail key={`${todo.id}:${todo.version}`} todo={todo} space={space}
                disabled={locked || needsRefresh} mutate={mutate} />
            ) : <p>{t("选择一条空间 Todo")}</p>}
          </section>
        </div>
      ) : null}
      {space && tab === "manage" ? (
        <fieldset className="space-management space-detail" disabled={locked || needsRefresh}>
          <section className="space-fields">
            <h2>{t("成员")}</h2>
            {space.role === "owner" ? <NameForm label="成员显示名" action="邀请并复制链接"
              onCreate={(name, reset) => invite("space.invite", { name }, reset)} /> : null}
            {invitation?.local && invitation.method === "space.invite" ? <LocalInvitationNote /> : null}
            {space.members.map((member) => (
              <SpaceRow key={member.id} title={member.name}
                meta={t(member.role === "owner" ? "空间所有者" : "成员") + (member.active ? "" : ` · ${t("已撤销")}`)}>
                {space.role === "owner" && member.active && member.role !== "owner" ? (
                  <Revoke name={member.name} onRevoke={() => mutate("space.memberRevoke", { memberId: member.id })} />
                ) : null}
              </SpaceRow>
            ))}
          </section>
          <section className="space-fields">
            <h2>{t("接入的 Agent")}</h2>
            <div className="space-actions">
              <button className="ghost-button" type="button" onClick={() => invite("space.agentInvite")}>{t("复制 Agent 接入邀请")}</button>

            </div>
            {invitation?.local && invitation.method === "space.agentInvite" ? <LocalInvitationNote /> : null}
            {space.agents.map((agent) => (
              <SpaceRow key={agent.id} title={agent.name}
                meta={[space.members.find((member) => member.id === agent.memberId)?.name, t(runtimeLabel[agent.runtime]),
                  t(!agent.active ? "已撤销" : agent.online ? "在线" : "离线")].filter(Boolean).join(" · ")}>
                {agent.active && (space.role === "owner" || agent.memberId === space.actorId) ? (
                  <Revoke name={agent.name} onRevoke={() => mutate("space.agentRevoke", { agentId: agent.id })} />
                ) : null}
              </SpaceRow>
            ))}
          </section>
          <section className="space-fields">
            <h2>{t("小组")}</h2>
            {space.role === "owner" ? <NameForm label="小组名称" action="新建小组"
              onCreate={(name, reset) => mutate("space.groupCreate", { name }, reset)} /> : null}
            {space.groups.map((group) => (
              <GroupAgents key={group.id + ":" + group.agentIds.join(",")} group={group} space={space} mutate={mutate} />
            ))}
          </section>
        </fieldset>
      ) : null}
    </>
  );
}

function LocalInvitationNote() {
  return <p className="settings-row-meta" role="status">{t("此邀请仅在当前设备有效。跨设备邀请需要配置专用 HTTPS 地址。")}</p>;
}

function SpaceRow({ title, meta, children }: { title: string; meta: string; children?: ReactNode }) {
  return <div className="space-row"><div><strong>{title}</strong><div className="settings-row-meta">{meta}</div></div>{children}</div>;
}

function Revoke({ name, onRevoke }: { name: string; onRevoke: () => void }) {
  const label = t("撤销 {0} 的访问权限", name);
  return <button type="button" className="ghost-button danger" aria-label={label}
    onClick={() => { if (window.confirm(label + "?")) onRevoke(); }}>{t("撤销")}</button>;
}

function GroupAgents({ group, space, mutate }: { group: SpaceGroup; space: SpaceSnapshot; mutate: Mutation }) {
  const [ids, setIds] = useState(group.agentIds);
  const agents = space.agents.filter((agent) => agent.active);
  return (
    <form className="space-group space-fields" onSubmit={(event) => {
      event.preventDefault();
      mutate("space.groupSetAgents", { groupId: group.id, agentIds: agents.filter((agent) => ids.includes(agent.id)).map((agent) => agent.id) });
    }}>
      <strong>{group.name}</strong>
      {space.role === "owner" ? (
        <>
          {agents.map((agent) => (
            <label className="space-check" key={agent.id}>
              <input type="checkbox" checked={ids.includes(agent.id)} onChange={(event) => {
                setIds(event.target.checked ? [...ids, agent.id] : ids.filter((id) => id !== agent.id));
              }} />
              {agent.name} · {t(agent.online ? "在线" : "离线")}
            </label>
          ))}
          <button className="ghost-button">{t("保存小组成员")}</button>
        </>
      ) : <span>{agents.filter((agent) => ids.includes(agent.id)).map((agent) => agent.name).join(" · ")}</span>}
    </form>
  );
}

function SpaceTodoDetail({ todo, space, disabled, mutate }: {
  todo: SpaceTodo;
  space: SpaceSnapshot;
  disabled: boolean;
  mutate: Mutation;
}) {
  const [feedback, setFeedback] = useState("");
  const [result, setResult] = useState("");
  const [criteriaMissing, setCriteriaMissing] = useState(false);
  const [groupId, setGroupId] = useState("");
  const [agentId, setAgentId] = useState("");
  const scope = { todoId: todo.id, version: todo.version };
  const runs = space.runs.filter((run) => run.todoId === todo.id);
  const running = runs.some((run) => run.status === "queued" || run.status === "running");
  const editable = todo.status === "open" || todo.status === "in_progress";
  const group = space.groups.find((entry) => entry.id === groupId);
  const agents = space.agents.filter((agent) => agent.active && agent.online && group?.agentIds.includes(agent.id));
  const selectedAgent = agents.find((agent) => agent.id === agentId);
  const assignee = space.members.find((member) => member.id === todo.assigneeId);
  const contributor = space.agents.find((agent) => agent.id === todo.submittedBy)?.memberId ?? todo.submittedBy;
  const ownSubmission = contributor === space.actorId;
  const review = (decision: SpaceReviewDecision) => mutate("space.todoReview", {
    ...scope, decision, feedback: feedback.trim() || undefined,
  });

  return (
    <div className="space-fields">
      <h2>{todo.title}</h2>
      <div className="space-actions">
        <span className={`chip ${todo.status === "in_review" ? "orange" : "dim"}`}>{t(stages[todo.status])}</span>
        {assignee ? <span className="settings-row-meta">{assignee.name}</span> : null}
      </div>
      {editable ? (
        <fieldset disabled={disabled || running}>
          <form className="space-fields" onSubmit={(event) => {
            const form = event.currentTarget;
            const fields = todoFields(event);
            const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value");
            const status = action === "in_progress" || action === "in_review" ? action : undefined;
            if (!fields.title) return;
            if (status === "in_review" && !fields.doneWhen) {
              setCriteriaMissing(true);
              (form.elements.namedItem("doneWhen") as HTMLTextAreaElement).focus();
              return;
            }
            setCriteriaMissing(false);
            const assigneeId = new FormData(form).get("assignee") || null;
            mutate("space.todoUpdate", {
              ...scope, ...fields, status,
              assigneeId: assigneeId === (todo.assigneeId ?? null) ? undefined : assigneeId,
              result: status === "in_review" ? result.trim() || undefined : undefined,
            });
          }}>
            <TodoFields todo={todo} />
            {criteriaMissing ? <p className="todo-inline-error" role="alert">{t("请填写完成标准")}</p> : null}
            <label>{t("负责人")}
              <select name="assignee" defaultValue={todo.assigneeId ?? ""}>
                <option value="">{t("未指派")}</option>
                {space.members.filter((member) => member.active || member.id === todo.assigneeId).map((member) => (
                  <option key={member.id} value={member.id}>{member.name}</option>
                ))}
              </select>
            </label>
            {todo.status === "in_progress" ? (
              <label>{t("执行结果")}<textarea value={result} onChange={(event) => setResult(event.target.value)} rows={2} /></label>
            ) : null}
            <div className="space-actions">
              <button className="primary primary-button">{t("保存")}</button>
              {todo.status === "open" ? (
                <button className="ghost-button" value="in_progress">{t("开始")}</button>
              ) : (
                <button className="ghost-button" value="in_review">{t("提交验收")}</button>
              )}
            </div>
          </form>
        </fieldset>
      ) : (
        <dl className="space-summary">
          <dt>{t("描述")}</dt><dd>{todo.description}</dd>
          <dt>{t("完成标准")}</dt><dd>{todo.doneWhen}</dd>
        </dl>
      )}
      {todo.result ? <SpaceNote label="执行结果" value={todo.result} /> : null}
      {todo.review?.feedback ? <SpaceNote label="验收意见" value={todo.review.feedback} /> : null}
      {todo.status === "in_review" && ownSubmission ? <p>{t("等待其他成员验收")}</p> : null}
      {todo.status === "in_review" && !ownSubmission ? (
        <fieldset className="space-fields" disabled={disabled}>
          <h3>{t("待验收")}</h3>
          <label>{t("验收意见")}<textarea value={feedback} onChange={(event) => setFeedback(event.target.value)} rows={2} /></label>
          <div className="space-actions">
            <button className="primary primary-button" onClick={() => review("approve")}>{t("验收并完成")}</button>
            <button className="ghost-button" disabled={!feedback.trim()} onClick={() => review("changes")}>{t("要求修改")}</button>
          </div>
        </fieldset>
      ) : null}
      {editable && space.groups.length ? (
        <fieldset className="space-fields" disabled={disabled || running}>
          <h3>{t("指派给 Agent")}</h3>
          <div className="space-actions">
            <select aria-label={t("小组")} value={groupId} onChange={(event) => { setGroupId(event.target.value); setAgentId(""); }}>
              <option value="">{t("选择小组")}</option>
              {space.groups.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select>
            <select aria-label={t("Agent")} value={selectedAgent?.id ?? ""} onChange={(event) => setAgentId(event.target.value)}>
              <option value="">{t("选择在线 Agent")}</option>
              {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select>
            <button className="ghost-button" disabled={!selectedAgent}
              onClick={() => mutate("space.todoDispatch", { ...scope, groupId, agentId })}>{t("指派执行")}</button>
          </div>
        </fieldset>
      ) : null}
      {runs.length ? (
        <section className="space-fields">
          <h3>{t("执行记录")}</h3>
          {runs.map((run) => (
            <div key={run.id} className="space-group">
              <SpaceRow title={space.agents.find((agent) => agent.id === run.agentId)?.name ?? t("Agent")}
                meta={t(runStages[run.status])} />
              {run.result ? <p className="space-text">{run.result}</p> : null}
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}

function SpaceNote({ label, value }: { label: string; value: string }) {
  return <section><h3>{t(label)}</h3><p className="space-text">{value}</p></section>;
}
