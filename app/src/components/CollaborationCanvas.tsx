import { useEffect, useEffectEvent, useState } from "react";
import {
  Background, BaseEdge, ControlButton, Controls, EdgeLabelRenderer, getSmoothStepPath, getViewportForBounds,
  Handle, MarkerType, Position, ReactFlow, useReactFlow, useViewportStore,
  type Edge, type EdgeProps, type Node, type NodeProps, type Rect,
} from "@xyflow/react";
import { ArrowRightIcon, ExternalLinkIcon, ListTodoIcon, MinusIcon, PlusIcon, ScanIcon, XIcon } from "lucide-react";
import type { ElkNode } from "elkjs/lib/elk-api";
import { t } from "../lib/i18n";
import type { CollaborationEdge, CollaborationNode, CollaborationTask } from "./CollaborationGraph";
import { Avatar } from "./ui";
import "@xyflow/react/dist/style.css";

const nodeWidth = 222;
const nodeHeight = 110;
const edgeLabelWidth = 92;
const edgeLabelHeight = 25;
const minZoom = 0.15;
const maxZoom = 1.8;
const relationLabel = { delegation: "委派", dispatch: "派工", assignment: "分配" } as const;

type Point = { x: number; y: number };
type Route = { points: Point[]; label?: Point };
type Layout = { key: string; bounds: Rect; positions: Map<string, Point>; routes: Map<string, Route> };
type Selection = { type: "node" | "edge"; id: string };

let elk: Promise<InstanceType<typeof import("elkjs/lib/elk.bundled").default>> | undefined;

async function layoutGraph(
  nodes: readonly CollaborationNode[], edges: readonly CollaborationEdge[], key: string,
): Promise<Layout> {
  elk ??= import("elkjs/lib/elk.bundled").then(({ default: ELK }) => new ELK());
  const engine = await elk;
  const graph = await engine.layout<ElkNode>({
    id: "collaboration",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.layered.spacing.nodeNodeBetweenLayers": "72",
      "elk.layered.spacing.edgeNodeBetweenLayers": "24",
      "elk.spacing.nodeNode": "46",
      "elk.spacing.componentComponent": "56",
    },
    children: nodes.map(({ id }) => ({
      id,
      width: nodeWidth,
      height: nodeHeight,
      layoutOptions: { "elk.portConstraints": "FIXED_SIDE" },
      ports: [
        { id: `${id}:in`, width: 0, height: 0, layoutOptions: { "elk.port.side": "WEST" } },
        { id: `${id}:out`, width: 0, height: 0, layoutOptions: { "elk.port.side": "EAST" } },
      ],
    })),
    edges: edges.map(({ id, source, target, kind }) => ({
      id,
      sources: [`${source}:out`],
      targets: [`${target}:in`],
      labels: [{
        id: `${id}:label`,
        text: t(relationLabel[kind]),
        width: edgeLabelWidth,
        height: edgeLabelHeight,
        layoutOptions: { "elk.edgeLabels.placement": "CENTER" },
      }],
    })),
  });
  const positions = new Map((graph.children ?? []).map(({ id, x = 0, y = 0 }) => [id, { x, y }]));
  const routes = new Map<string, Route>();
  for (const edge of graph.edges ?? []) {
    const section = edge.sections?.[0];
    if (!section) continue;
    const label = edge.labels?.[0];
    routes.set(edge.id, {
      points: [section.startPoint, ...(section.bendPoints ?? []), section.endPoint],
      label: label?.x !== undefined && label.y !== undefined ? {
        x: label.x + edgeLabelWidth / 2,
        y: label.y + edgeLabelHeight / 2,
      } : undefined,
    });
  }
  const bounds = { x: 0, y: 0, width: graph.width ?? nodeWidth, height: graph.height ?? nodeHeight };
  return { key, bounds, positions, routes };
}

type ParticipantNode = Node<{
  participant: CollaborationNode;
  highlighted: boolean;
  dimmed: boolean;
  onSelect: () => void;
}, "participant">;

function Participant({ data }: NodeProps<ParticipantNode>) {
  const { participant, highlighted, dimmed, onSelect } = data;
  const { tasks } = participant;
  const runningTask = tasks.find((task) => task.activities?.some(({ tone }) => tone === "running"));
  const waitingTask = tasks.find((task) => task.tone === "waiting" ||
    task.activities?.some(({ tone }) => tone === "waiting" || tone === "followup"));
  const current = runningTask ?? waitingTask ?? tasks.find((task) => task.current) ?? tasks[0];
  const status = current?.activities?.find(({ tone }) => tone === "running" || tone === "waiting" || tone === "followup") ?? current;
  const meta = [participant.role, tasks.length > 1 ? t("{0} 项任务", tasks.length) : undefined].filter(Boolean);
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} className="collaboration-port" />
      <button type="button" className="collaboration-participant nodrag nopan"
        data-kind={participant.kind} data-node-id={participant.id} data-dimmed={dimmed || undefined}
        aria-pressed={highlighted} onClick={onSelect}>
        <span className="collaboration-participant-top">
          <span className="collaboration-participant-avatar" aria-hidden="true">
            {participant.kind === "task" ? <ListTodoIcon aria-hidden="true" />
              : <Avatar name={participant.name} color={participant.color} />}
          </span>
          <span className="collaboration-participant-identity">
            <strong data-tooltip={participant.name} data-tooltip-overflow="">{participant.name}</strong>
            {meta.length ? <span className="collaboration-meta">{meta.join(" · ")}</span> : null}
          </span>
        </span>
        {current && status ? (
          <span className="collaboration-participant-work">
            {participant.kind !== "task" ? (
              <span className="collaboration-participant-task" data-tooltip={current.title} data-tooltip-overflow="">{current.title}</span>
            ) : null}
            <span className="collaboration-status" data-tone={status.tone} data-tooltip={status.status}>{status.status}</span>
          </span>
        ) : null}
      </button>
      <Handle type="source" position={Position.Right} isConnectable={false} className="collaboration-port" />
    </>
  );
}

type RelationEdge = Edge<{
  route?: Route;
  relation: CollaborationEdge;
  description: string;
  highlighted: boolean;
  dimmed: boolean;
  onSelect: () => void;
}, "relationship">;

function Relationship({ id, sourceX, sourceY, targetX, targetY, markerEnd, data }: EdgeProps<RelationEdge>) {
  const [fallback, labelX, labelY] = getSmoothStepPath({
    sourceX, sourceY, targetX, targetY, sourcePosition: Position.Right, targetPosition: Position.Left,
  });
  if (!data) return null;
  const { route, relation, highlighted, dimmed, description, onSelect } = data;
  const path = route ? route.points.map(({ x, y }, i) => `${i === 0 ? "M" : "L"} ${x} ${y}`).join(" ") : fallback;
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd}
        style={{
          opacity: dimmed ? 0.28 : 1, stroke: relation.kind === "delegation" ? "var(--accent)" : "var(--muted)",
          strokeWidth: highlighted ? 2.7 : 1.8,
          strokeDasharray: relation.kind === "assignment" ? "4 4" : undefined,
        }} />
      <EdgeLabelRenderer>
        <button type="button" className="collaboration-edge-label nodrag nopan"
          data-edge-id={id} data-edge-source={relation.source} data-edge-target={relation.target}
          data-kind={relation.kind} data-dimmed={dimmed || undefined}
          aria-label={description} data-tooltip={description} aria-pressed={highlighted}
          style={{ transform: `translate(-50%, -50%) translate(${route?.label?.x ?? labelX}px, ${route?.label?.y ?? labelY}px)` }}
          onClick={(event) => {
            event.stopPropagation();
            onSelect();
          }}>
          {t(relationLabel[relation.kind])}
          {relation.tasks.length > 1 ? <span> · {relation.tasks.length}</span> : null}
        </button>
      </EdgeLabelRenderer>
    </>
  );
}

const nodeTypes = { participant: Participant };
const edgeTypes = { relationship: Relationship };

function CanvasControls({ bounds }: { bounds: Rect }) {
  const width = useViewportStore((viewport) => viewport.width);
  const height = useViewportStore((viewport) => viewport.height);
  const zoom = useViewportStore((viewport) => viewport.transform[2]);
  const { zoomIn, zoomOut, setViewport, viewportInitialized } = useReactFlow();
  const viewport = getViewportForBounds(bounds, width, height, minZoom, 1.06, { x: 22, top: 22, bottom: 50 });
  const fitOnResize = useEffectEvent(() => { void setViewport(viewport); });

  useEffect(() => {
    if (viewportInitialized && width > 0 && height > 0) fitOnResize();
  }, [bounds, viewportInitialized, width, height]);

  return (
    <Controls position="bottom-left" orientation="horizontal" showZoom={false} showInteractive={false} showFitView={false}
      aria-label={t("画布缩放")}>
      {/* The built-in zoom buttons always add native title attributes. */}
      <ControlButton data-tooltip={t("放大")} aria-label={t("放大")} disabled={zoom >= maxZoom}
        onClick={() => { void zoomIn(); }}>
        <PlusIcon aria-hidden="true" />
      </ControlButton>
      <ControlButton data-tooltip={t("缩小")} aria-label={t("缩小")} disabled={zoom <= minZoom}
        onClick={() => { void zoomOut(); }}>
        <MinusIcon aria-hidden="true" />
      </ControlButton>
      <ControlButton data-tooltip={t("适应画布")} aria-label={t("适应画布")} onClick={() => { void setViewport(viewport); }}>
        <ScanIcon aria-hidden="true" />
      </ControlButton>
    </Controls>
  );
}

function TaskDetails({ task }: { task: CollaborationTask }) {
  return (
    <article className="collaboration-task" data-task-id={task.id} aria-current={task.current || undefined}>
      <div className="collaboration-task-heading">
        {task.onOpen ? (
          <button type="button" className="collaboration-task-title" onClick={task.onOpen}>
            <span>{task.title}</span>
            <ExternalLinkIcon aria-hidden="true" />
          </button>
        ) : <strong className="collaboration-task-title">{task.title}</strong>}
        <span className="collaboration-status" data-tone={task.tone}>{task.status}</span>
      </div>
      {task.meta?.length ? <div className="collaboration-meta">{task.meta.join(" · ")}</div> : null}
      {task.summary ? <p className="collaboration-summary">{task.summary}</p> : null}
      {task.activities?.map(({ id, title, status, tone, action }) => {
        const content = (
          <>
            <span>{title}</span>
            <span className="collaboration-status" data-tone={tone}>{status}</span>
            {action ? <ArrowRightIcon aria-hidden="true" /> : null}
          </>
        );
        return action ? (
          <button type="button" className="collaboration-activity" data-activity-id={id} key={id}
            aria-label={t("{0} · {1} · {2}", action.label, title, status)} onClick={action.onOpen}>{content}</button>
        ) : <div className="collaboration-activity" data-activity-id={id} key={id}>{content}</div>;
      })}
    </article>
  );
}

export default function CollaborationCanvas({ nodes, edges }: {
  nodes: readonly CollaborationNode[];
  edges: readonly CollaborationEdge[];
}) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [layout, setLayout] = useState<Layout>();
  const byNode = new Map(nodes.map((node) => [node.id, node]));
  const relations = edges.filter(({ source, target }) => byNode.has(source) && byNode.has(target));
  const topology = JSON.stringify([nodes.map(({ id }) => id), relations.map(({ id, source, target }) => [id, source, target])]);
  const calculate = useEffectEvent((key: string) => layoutGraph(nodes, relations, key));

  useEffect(() => {
    let active = true;
    void calculate(topology).then((result) => {
      if (active) setLayout(result);
    }).catch(() => {
      if (!active) return;
      // Preserve the graph even if the automatic layout fails.
      const [ids] = JSON.parse(topology) as [string[]];
      setLayout({
        key: topology,
        bounds: {
          x: 0, y: 0,
          width: Math.min(3, ids.length) * (nodeWidth + 150) - 150,
          height: Math.ceil(ids.length / 3) * (nodeHeight + 60) - 60,
        },
        positions: new Map(ids.map((id, index) => [id, {
          x: (index % 3) * (nodeWidth + 150), y: Math.floor(index / 3) * (nodeHeight + 60),
        }])),
        routes: new Map(),
      });
    });
    return () => { active = false; };
  }, [topology]);

  const selectedEdge = selection?.type === "edge" ? relations.find(({ id }) => id === selection.id) : undefined;
  const selectedNode = selection?.type === "node" ? byNode.get(selection.id) : undefined;
  const relatedEdges = selectedEdge ? [selectedEdge] : selectedNode
    ? relations.filter(({ source, target }) => source === selectedNode.id || target === selectedNode.id) : relations;
  const relatedNodes = new Set(relatedEdges.flatMap(({ source, target }) => [source, target]));
  const shown = selectedEdge ?? selectedNode;
  const describe = (edge: CollaborationEdge) =>
    t("{0} → {1} · {2}", byNode.get(edge.source)?.name, byNode.get(edge.target)?.name, t(relationLabel[edge.kind]));

  function toggle(type: Selection["type"], id: string) {
    setSelection((current) => current?.type === type && current.id === id ? null : { type, id });
  }

  if (layout?.key !== topology) {
    return <p className="collaboration-placeholder" role="status">{t("正在绘制关系图…")}</p>;
  }
  const flowNodes: ParticipantNode[] = nodes.map((participant) => ({
    id: participant.id,
    type: "participant",
    position: layout.positions.get(participant.id) ?? { x: 0, y: 0 },
    width: nodeWidth,
    height: nodeHeight,
    data: {
      participant,
      highlighted: selectedNode?.id === participant.id,
      dimmed: Boolean(shown && selectedNode?.id !== participant.id && !relatedNodes.has(participant.id)),
      onSelect: () => toggle("node", participant.id),
    },
  }));
  const flowEdges: RelationEdge[] = relations.map((relation) => ({
    id: relation.id,
    type: "relationship",
    source: relation.source,
    target: relation.target,
    markerEnd: {
      type: MarkerType.ArrowClosed, width: 18, height: 18,
      color: relation.kind === "delegation" ? "var(--accent)" : "var(--muted)",
    },
    data: {
      route: layout.routes.get(relation.id),
      relation,
      description: describe(relation),
      highlighted: selectedEdge?.id === relation.id,
      dimmed: !relatedEdges.includes(relation),
      onSelect: () => toggle("edge", relation.id),
    },
  }));

  return (
    <div className="collaboration-workspace" data-inspecting={Boolean(shown) || undefined}>
      <div className="collaboration-canvas" data-edges={relations.length}>
        <ReactFlow<ParticipantNode, RelationEdge>
          key={layout.key}
          nodes={flowNodes} edges={flowEdges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
          nodesDraggable={false} nodesConnectable={false} nodesFocusable={false} edgesFocusable={false}
          elementsSelectable={false} deleteKeyCode={null}
          minZoom={minZoom} maxZoom={maxZoom} zoomOnDoubleClick={false} panOnScroll
          onPaneClick={() => setSelection(null)}
          onEdgeClick={(_, edge) => toggle("edge", edge.id)}
          aria-label={t("协作关系画布")}
        >
          <Background gap={18} size={1} color="var(--collaboration-grid)" />
          <CanvasControls bounds={layout.bounds} />
        </ReactFlow>
        {!relations.length ? <span className="collaboration-no-delegations">{t("暂无调用记录")}</span> : null}
      </div>
      {shown ? (
        <section className="collaboration-inspector" aria-label={t("协作详情")}>
          <div className="collaboration-inspector-heading">
            <div>
              {selectedNode?.role ? <span className="collaboration-meta">{selectedNode.role}</span> : null}
              <h3>{selectedEdge ? describe(selectedEdge) : selectedNode?.name}</h3>
            </div>
            <button type="button" className="ghost-button collaboration-close" aria-label={t("关闭详情")}
              onClick={() => setSelection(null)}><XIcon aria-hidden="true" /></button>
          </div>
          {selectedEdge?.note ? <p className="collaboration-note">{selectedEdge.note}</p> : null}
          {shown.tasks.map((task) => <TaskDetails key={task.id} task={task} />)}
        </section>
      ) : null}
    </div>
  );
}
