// Isolated renderer fixture for externalFilePreview.electron.cjs. Exercises the
// real ConversationArtifactWorkspace, useConversationTabs, useOpenConversationFile,
// ExternalFilePreview, Markdown, and MarkdownImage against a mocked RPC bridge.
import { useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ConversationArtifactWorkspace,
  useConversationTabs,
  useConversationWorkspace,
} from "../../../src/components/ConversationArtifacts";
import { Markdown } from "../../../src/components/Markdown";
import { DocumentSession } from "../../../src/components/MarkdownImage";
import { updatePreferences } from "../../../src/lib/preferences";
import { AppProvider, useApp } from "../../../src/state";
import type {
  ArtifactFormat,
  Bootstrap,
  ConversationArtifactPreview,
  ExternalFileView,
  FileResolutionOutcome,
  Session,
} from "../../../src/protocol";
import "../../../src/styles.css";
import "../../../src/theme.css";
import "../../../src/styles/t3-chat.css";
import "../../../src/components/conversation-artifacts.css";
import "../../../src/components/external-file-preview.css";
import "../../../src/components/markdown.css";

const SESSION_ID = "external-file-session";
const ASSET_TOKEN = "external-asset-token";
const AT = "2026-12-18T08:00:00Z";
const HOME = "/Users/test";
const PNG_DATA = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAYAAAChS3wfAAAAU0lEQVR42u3QMQEAAAQAMInEFFMVerBjBRZZPZ+FAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQcM8CCfLNwys9GJ0AAAAASUVORK5CYII=";

const session = {
  id: SESSION_ID,
  title: "External file fixture",
  todoId: null,
  agentId: "fake-agent",
  groupId: null,
  membershipId: null,
  workspaceId: "external-workspace",
  worktreePath: null,
  branch: null,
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
} as unknown as Session;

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
    agentaHome: HOME,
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
  home: HOME,
} as unknown as Bootstrap;

type RpcCall = { method: string; params: any };
type TabsApi = ReturnType<typeof useConversationTabs>;

const state = {
  calls: [] as RpcCall[],
  localCalls: [] as unknown[][],
  unexpected: [] as string[],
  clipboardWrites: [] as string[],
  previews: new Map<string, ConversationArtifactPreview>(),
  resolveOutcomes: new Map<string, FileResolutionOutcome>(),
  tabs: undefined as TabsApi | undefined,
  setMountKey: undefined as ((update: (value: number) => number) => void) | undefined,
  setRemote: undefined as ((value: string | undefined) => void) | undefined,
  setLegacy: undefined as ((value: boolean) => void) | undefined,
};

const bridge = {
  remoteId: undefined as string | undefined,
  listOpenApps: async () => [
    { id: "vscode", name: "Visual Studio Code", path: "/Applications/Visual Studio Code.app" },
    { id: "cursor", name: "Cursor", path: "/Applications/Cursor.app" },
  ],
  openLocalFile: async (...args: unknown[]) => {
    state.localCalls.push(args);
  },
  openSessionArtifact: async () => {
    throw new Error("openSessionArtifact must not be used for external files");
  },
};

Object.assign(window, { agenta: bridge });
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: { async writeText(text: string) { state.clipboardWrites.push(String(text)); } },
});

function basename(path: string) {
  return path.split("/").at(-1) || path;
}

function formatFor(path: string): ArtifactFormat {
  const lower = path.toLowerCase();
  if (/\.(?:md|markdown)$/.test(lower)) return "markdown";
  if (/\.(?:png|jpe?g|gif|webp)$/.test(lower)) return "image";
  if (/\.(?:html?|py|txt|json|tsx?|css|js)$/.test(lower)) return "text";
  return "file";
}

function resolveSimple(basePath: string, requested: string) {
  if (requested.startsWith("/")) return requested;
  if (requested.startsWith("~/")) return HOME + requested.slice(1);
  const baseDir = basePath.includes("/") ? basePath.slice(0, basePath.lastIndexOf("/")) : HOME;
  const parts = `${baseDir}/${requested}`.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  return "/" + stack.join("/");
}

function resolveLink(params: any): FileResolutionOutcome {
  const requested = String(params?.path ?? "");
  const baseExternalPath = typeof params?.baseExternalPath === "string" ? params.baseExternalPath : undefined;
  const configured = state.resolveOutcomes.get(`${baseExternalPath ?? ""}\u0000${requested}`) ??
    state.resolveOutcomes.get(requested);
  if (configured) return configured;
  const absolute = resolveSimple(baseExternalPath ?? `${HOME}/fixture`, requested);
  const displayPath = absolute.startsWith(`${HOME}/`) ? "~" + absolute.slice(HOME.length) : absolute;
  return {
    status: "external_file",
    file: {
      path: absolute,
      displayPath,
      title: basename(absolute),
      format: formatFor(absolute),
      updatedAt: AT,
    },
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

  constructor() {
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
      case "app.bootstrap":
        return ok(bootstrap);
      case "runtime.update.status":
        return ok([]);
      case "session.artifacts":
        return ok([]);
      case "session.resolveLink":
        return ok(resolveLink(params));
      case "file.preview": {
        const preview = state.previews.get(String(params?.path ?? ""));
        if (!preview) {
          return reply({ error: { code: -32602, message: `missing preview fixture: ${params?.path}` } });
        }
        return ok(preview);
      }
      default:
        state.unexpected.push(method);
        return reply({ error: { code: -32601, message: `Unexpected fixture RPC: ${method}` } });
    }
  }
}

window.WebSocket = FixtureSocket as unknown as typeof WebSocket;

Object.assign(window, {
  externalFileFixture: {
    sessionId: SESSION_ID,
    assetToken: ASSET_TOKEN,
    calls: state.calls,
    localCalls: state.localCalls,
    unexpected: state.unexpected,
    clipboardWrites: state.clipboardWrites,
    pngData: PNG_DATA,
    setPreview(path: string, preview: ConversationArtifactPreview) {
      state.previews.set(path, preview);
    },
    setResolveOutcome(key: string, outcome: FileResolutionOutcome) {
      state.resolveOutcomes.set(key, outcome);
    },
    openFileTab(file: ExternalFileView) {
      state.tabs?.open({ kind: "file", sessionId: SESSION_ID, file });
    },
    closeTab(key: string) {
      state.tabs?.close(key);
    },
    tabsState() {
      const tabs = state.tabs;
      return tabs ? {
        tabs: tabs.tabs,
        activeKey: tabs.activeKey,
        remembered: tabs.rememberedUtilityTabs ?? null,
      } : null;
    },
    restoreUtilityTabs() {
      state.tabs?.restoreUtilityTabs(state.tabs.rememberedUtilityTabs, true);
    },
    remount() {
      state.setMountKey?.((value) => value + 1);
    },
    setRemote(remote: string | undefined) {
      bridge.remoteId = remote;
      state.setRemote?.(remote);
    },
    setLegacy(legacy: boolean) {
      state.setLegacy?.(legacy);
    },
    reset() {
      state.calls.length = 0;
      state.localCalls.length = 0;
      state.unexpected.length = 0;
      state.clipboardWrites.length = 0;
    },
  },
});

function WorkspaceContent() {
  const { openFile } = useConversationWorkspace();
  return (
    <div className="detail-body fixture-chat-panel" style={{ padding: 16 }}>
      <DocumentSession.Provider value={SESSION_ID}>
        <Markdown
          text={"[Skill script](/Users/test/.agents/skills/demo/scripts/verify_dataset.py)"}
          onOpenFile={openFile}
        />
      </DocumentSession.Provider>
    </div>
  );
}

function WorkspaceView({ remote, legacy }: { remote?: string; legacy?: boolean }) {
  const { bootstrap: snapshot } = useApp();
  const activeSession = snapshot?.sessions.find((entry) => entry.id === SESSION_ID);
  const tabs = useConversationTabs(SESSION_ID, { memoryKey: "external-file-fixture" });
  state.tabs = tabs;
  // The bridge object is read during render; keep these props to force rerenders.
  void remote;
  void legacy;
  return (
    <ConversationArtifactWorkspace
      session={activeSession}
      heading={<div className="fixture-heading">External file fixture</div>}
      navigation={legacy ? undefined : { sessions: activeSession ? [activeSession] : [], tabs }}
    >
      <WorkspaceContent />
    </ConversationArtifactWorkspace>
  );
}

function Harness() {
  const [mountKey, setMountKey] = useState(0);
  const [remote, setRemote] = useState<string | undefined>();
  const [legacy, setLegacy] = useState(false);
  useLayoutEffect(() => {
    state.setMountKey = setMountKey;
    state.setRemote = setRemote;
    state.setLegacy = setLegacy;
    return () => {
      state.setMountKey = undefined;
      state.setRemote = undefined;
      state.setLegacy = undefined;
    };
  }, []);
  return (
    <div id="fixture-root" style={{ width: 1100, height: 760, display: "flex" }}>
      <WorkspaceView key={mountKey} remote={remote} legacy={legacy} />
    </div>
  );
}

updatePreferences({ language: "zh-CN" });
createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Harness />
  </AppProvider>,
);
