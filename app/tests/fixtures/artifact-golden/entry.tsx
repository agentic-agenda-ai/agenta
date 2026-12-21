// Isolated renderer fixture for artifactGolden.electron.cjs. The WebSocket mock
// supplies bootstrap.assetToken and RPC responses while the real ArtifactPreview,
// useOpenConversationFile, Markdown, and MarkdownImage render in the DOM.
import { useCallback, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useOpenConversationFile } from "../../../src/components/useOpenConversationFile";
import { ArtifactPreview } from "../../../src/components/ConversationArtifacts";
import { updatePreferences } from "../../../src/lib/preferences";
import { AppProvider, useApp } from "../../../src/state";
import type { Bootstrap, ConversationArtifact, Session } from "../../../src/protocol";
import goldenReport from "./workspace/diagnostics/golden-20261218/REPORT.md?raw";
import nativeReport from "./antigravity/diagnostics/golden-20261218/REPORT.md?raw";
import "../../../src/styles.css";
import "../../../src/theme.css";
import "../../../src/styles/t3-chat.css";
import "../../../src/components/conversation-artifacts.css";
import "../../../src/components/markdown.css";

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const ASSET_TOKEN = "golden-asset-token-4f8c2a";
const REPORT_PATH = "diagnostics/golden-20261218/REPORT.md";
const AT = "2026-12-18T08:00:00Z";

const session = {
  id: SESSION_ID,
  title: "Artifact golden fixture",
  todoId: null,
  agentId: "fake-agent",
  groupId: null,
  membershipId: null,
  workspaceId: "golden-workspace",
  worktreePath: "/fixture/worktree",
  branch: "fixture/artifact-golden",
  runtime: "fake",
  model: "fake-smart",
  effort: "medium",
  nativeSessionId: null,
  turnId: null,
  pendingApproval: null,
  unread: false,
  eventCount: 0,
  status: "waiting_input",
  createdAt: AT,
  updatedAt: AT,
  lastEventAt: null,
  defaultApprovalReviewer: "user",
} as Session;

const bootstrap = {
  assetToken: ASSET_TOKEN,
  codexAccounts: [],
  settings: {
    onboarded: true,
    defaultAgentId: null,
    defaultGroupId: null,
    routerAgentId: null,
    defaultWorkspaceId: null,
    inputCommands: [],
    quietHours: null,
    weeklyReview: false,
    chiefReview: false,
    runtimeEnv: {},
    theme: "dark",
    captureShortcut: "",
    agentaHome: "/fixture",
    createdAt: AT,
  },
  agents: [],
  groups: [],
  memberships: [],
  router: null,
  workspaces: [],
  projects: [],
  todos: [],
  sessions: [session],
  inbox: [],
  routines: [],
  memories: [],
  pendingActions: [],
  runtimes: [],
  machines: [],
  sources: [],
  appVersion: "test",
  home: "/fixture",
} as unknown as Bootstrap;

type Scenario = {
  artifact: ConversationArtifact;
  content: string;
  revision: number;
};

type RpcCall = { method: string; params: any };

const state = {
  calls: [] as RpcCall[],
  socketUrls: [] as string[],
  unexpected: [] as string[],
  opened: [] as ConversationArtifact[],
  scenario: {
    artifact: {
      source: "workspace",
      format: "markdown",
      path: REPORT_PATH,
      title: "Golden artifact report",
      updatedAt: AT,
    } as ConversationArtifact,
    content: "",
    revision: 0,
  } as Scenario,
  setScenario: undefined as ((next: Scenario) => void) | undefined,
};

function resolvedArtifact(params: any): ConversationArtifact {
  const requested = String(params?.path ?? "");
  let path = requested;
  if (requested.startsWith("file://")) {
    try {
      path = decodeURIComponent(new URL(requested).pathname);
    } catch {
      path = requested;
    }
  }
  if (path.startsWith("/fixture/worktree/")) path = path.slice("/fixture/worktree/".length);
  else if (path.startsWith("/fixture/antigravity/")) path = path.slice("/fixture/antigravity/".length);
  if (path.startsWith("./")) path = path.slice(2);
  if (!path) path = "resolved.txt";
  return {
    source: params?.baseSource === "antigravity" ? "antigravity" : "workspace",
    format: "text",
    path,
    title: path.split("/").pop() || path,
    updatedAt: AT,
  };
}

class FixtureSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 0;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;

  constructor(url: string) {
    state.socketUrls.push(String(url));
    queueMicrotask(() => {
      this.readyState = FixtureSocket.OPEN;
      this.onopen?.();
    });
  }

  close() {
    this.readyState = FixtureSocket.CLOSED;
  }

  send(raw: string) {
    const { id, method, params } = JSON.parse(raw);
    state.calls.push({ method, params });
    const reply = (payload: object) =>
      this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...payload }) });
    const ok = (result: unknown) => reply({ result });
    switch (method) {
      case "runtime.update.status":
        return ok([]);
      case "app.bootstrap":
        return ok(bootstrap);
      case "session.artifactPreview":
        return ok({ content: state.scenario.content, truncated: false });
      case "session.resolveLink":
        return ok({ status:"resolved", artifact: resolvedArtifact(params) });
      case "session.artifactLocation":
        return ok(`/fixture/worktree/${params?.path ?? ""}`);
      default:
        state.unexpected.push(method);
        return reply({ error: { code: -32601, message: `Unexpected fixture RPC: ${method}` } });
    }
  }
}

window.WebSocket = FixtureSocket as unknown as typeof WebSocket;

Object.assign(window, {
  artifactGolden: {
    sessionId: SESSION_ID,
    assetToken: ASSET_TOKEN,
    reportPath: REPORT_PATH,
    goldenReport,
    nativeReport,
    calls: state.calls,
    socketUrls: state.socketUrls,
    unexpected: state.unexpected,
    opened: state.opened,
    render(artifact: ConversationArtifact, content: string) {
      const next = { artifact, content, revision: state.scenario.revision + 1 };
      state.scenario = next;
      state.setScenario?.(next);
    },
    reset() {
      state.calls.length = 0;
      state.opened.length = 0;
    },
  },
});

function Harness() {
  const { bootstrap: snapshot, connection } = useApp();
  const [scenario, setScenario] = useState<Scenario>(() => state.scenario);

  useLayoutEffect(() => {
    state.setScenario = setScenario;
    return () => {
      state.setScenario = undefined;
    };
  }, []);

  const activeSession = snapshot?.sessions.find((entry) => entry.id === SESSION_ID);
  const openArtifact = useCallback((artifact: ConversationArtifact) => {
    state.opened.push(artifact);
  }, []);
  const { openFile } = useOpenConversationFile(activeSession, "artifact-golden", openArtifact);

  return (
    <main id="artifact-golden-fixture" className="t3-chat-scope" style={{ width: 960, padding: 24 }}>
      <output id="connection">{connection}</output>
      <output id="asset-token">{snapshot?.assetToken ?? ""}</output>
      {snapshot ? (
        <ArtifactPreview
          key={`${scenario.artifact.source}:${scenario.artifact.path}:${scenario.artifact.format}:${scenario.revision}`}
          artifact={scenario.artifact}
          onOpenFile={openFile}
          sessionId={SESSION_ID}
          active
        />
      ) : null}
    </main>
  );
}

updatePreferences({ language: "zh-CN" });
createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Harness />
  </AppProvider>,
);
