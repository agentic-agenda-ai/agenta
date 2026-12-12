import { lazy, Suspense, type ReactNode } from "react";
import { t } from "../lib/i18n";
import { EmptyState } from "./ui";
import "./collaboration-graph.css";

const CollaborationCanvas = lazy(() => import("./CollaborationCanvas"));

export type CollaborationTone = "running" | "waiting" | "followup" | "completed" | "failed";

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

export type CollaborationNode = {
  id: string;
  name: string;
  kind: "agent" | "member" | "task";
  role?: string;
  color?: string;
  tasks: readonly CollaborationTask[];
};

export type CollaborationEdge = {
  id: string;
  source: string;
  target: string;
  kind: "delegation" | "dispatch" | "assignment";
  tasks: readonly CollaborationTask[];
  note?: string;
};

export function CollaborationGraph({ nodes, edges, summary, tools, scopeId }: {
  nodes: readonly CollaborationNode[];
  edges: readonly CollaborationEdge[];
  summary?: string;
  tools?: ReactNode;
  scopeId?: string;
}) {
  return (
    <section className="collaboration-graph" aria-label={t("协作关系")}>
      {summary || tools ? (
        <header className="collaboration-graph-heading">
          {summary ? <span>{summary}</span> : null}
          {tools ? <div className="collaboration-tools">{tools}</div> : null}
        </header>
      ) : null}
      {nodes.length ? (
        <Suspense fallback={<p className="collaboration-placeholder" role="status">{t("正在绘制关系图…")}</p>}>
          <CollaborationCanvas key={scopeId} nodes={nodes} edges={edges} />
        </Suspense>
      ) : <EmptyState icon="team" title={t("暂无协作记录")} />}
    </section>
  );
}
