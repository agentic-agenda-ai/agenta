import type { ReactNode } from "react";
import { t } from "../lib/i18n";
import { Avatar } from "./ui";
import "./collaboration-graph.css";

type CollaborationTone = "running" | "waiting" | "completed" | "failed";

export type CollaborationActivity = {
  id: string;
  title: string;
  status: string;
  tone?: CollaborationTone;
  action?: { label: string; onOpen: () => void };
};

export type CollaborationTask = {
  id: string;
  title: string;
  status: string;
  tone?: CollaborationTone;
  meta?: readonly string[];
  summary?: string;
  current?: boolean;
  onOpen?: () => void;
  activities?: readonly CollaborationActivity[];
};

export type CollaborationParticipant = {
  id: string;
  name: string;
  role?: string;
  color?: string;
  tasks: readonly CollaborationTask[];
};

function Participant({ participant }: { participant: CollaborationParticipant }) {
  return (
    <div className="collaboration-participant">
      <div className="collaboration-person">
        <span aria-hidden="true"><Avatar name={participant.name} color={participant.color} /></span>
        <strong>{participant.name}</strong>
        {participant.role ? <span>{participant.role}</span> : null}
      </div>
      <ul className="collaboration-tasks">
        {participant.tasks.map((task) => (
          <li key={task.id} className="collaboration-task" data-task-id={task.id} aria-current={task.current || undefined}>
            <div className="collaboration-task-heading">
              {task.onOpen ? (
                <button type="button" className="collaboration-task-title" onClick={task.onOpen}>{task.title}</button>
              ) : <span className="collaboration-task-title">{task.title}</span>}
              <span className="collaboration-status" data-tone={task.tone}>{task.status}</span>
            </div>
            {task.meta?.length ? <div className="collaboration-meta">{task.meta.join(" · ")}</div> : null}
            {task.summary ? <p className="collaboration-summary" title={task.summary}>{task.summary}</p> : null}
            {task.activities?.length ? (
              <ul className="collaboration-activities">
                {task.activities.map(({ id, title, status, tone, action }) => {
                  const content = <>
                    <span className="collaboration-activity-title">{title}</span>
                    <span className="collaboration-status" data-tone={tone}>{status}</span>
                  </>;
                  return (
                    <li key={id}>
                      {action ? (
                        <button type="button" className="collaboration-activity" data-activity-id={id}
                          title={title} aria-label={`${action.label} · ${title} · ${status}`} onClick={action.onOpen}>
                          {content}
                          <span aria-hidden="true" className="collaboration-open-arrow">→</span>
                        </button>
                      ) : <span className="collaboration-activity" data-activity-id={id}>{content}</span>}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function CollaborationGraph({ root, branches, summary, tools }: {
  root: CollaborationParticipant;
  branches: readonly CollaborationParticipant[];
  summary?: string;
  tools?: ReactNode;
}) {
  return (
    <section className="card collaboration-graph" aria-label={t("协作关系")}>
      <header className="collaboration-graph-heading">
        <h3>{t("协作关系")}</h3>
        {summary ? <span className="collaboration-meta">{summary}</span> : null}
        {tools}
      </header>
      <Participant participant={root} />
      {branches.length > 0 ? (
        <ul className="collaboration-branches">
          {branches.map((member) => <li key={member.id}><Participant participant={member} /></li>)}
        </ul>
      ) : null}
    </section>
  );
}
