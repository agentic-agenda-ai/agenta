/// <reference types="vite/client" />

interface AgentaBadges {
  needsMe: number;
  inbox: number;
  running: number;
  approvals: Array<{ id: string; sessionId: string; title: string }>;
}

type AgentaSharedTodoTarget = {
  spaceId: string;
  projectId: string;
  todoId: string;
  spaceName: string;
  projectName: string;
};

type AgentaOpenTarget = { view: "spaces" } & AgentaSharedTodoTarget | {
  view: "needs_me" | "inbox" | "sessions";
  sessionId?: string;
  seq?: number;
  sessionMode?: "standalone" | "running";
};

type AgentaSshTarget = { host: string; port: number };

type AgentaRemoteStatus = AgentaSshTarget & (
  | { phase: "ready" | "connecting" }
  | { phase: "backoff"; retryAt: number }
  | { phase: "failed"; error: string }
);

interface AgentaBridge {
  remoteId?: string;
  getEnvironment(): Promise<AgentaRemoteStatus | null>;
  onEnvironmentChanged(callback: (status: AgentaRemoteStatus | null) => void): () => void;
  retryEnvironment(): Promise<void>;
  onFlushDrafts(flush: () => Promise<void>): () => void;
  switchEnvironment(target: AgentaSshTarget | null): Promise<string | null>;
  getPort(): Promise<number | null>;
  getToken(): Promise<string>;
  isCapture(): Promise<boolean>;
  closeCapture(): void;
  openStandaloneSessions(sessionId?: string): void;
  toggleCapture(): void;
  isCaptureVisible(): Promise<boolean>;
  getCaptureShortcut?(): Promise<import("./lib/shortcuts").CaptureShortcutState | null>;
  setCaptureShortcut?(shortcut: string): Promise<"unavailable" | "saveFailed" | null>;
  notifyCreated(todoId: string): void;
  openSharedTodo(target: AgentaSharedTodoTarget): void;
  onTodoCreated(callback: (todoId: string) => void): () => void;
  focusMain(): void;
  updateBadges(badges: AgentaBadges): void;
  notify(payload: { title: string; body: string; target?: AgentaOpenTarget }): void;
  updateInterfacePreferences(theme: "system" | "light" | "dark", language: "en" | "zh-CN"): void;
  onTabShortcut(callback: (command: "close" | "next" | "previous") => void): () => void;
  onOpenView(callback: (target: AgentaOpenTarget) => void): () => void;
  openExternal(url: string): Promise<void>;
  openPath?(target: string, reveal?: boolean): Promise<void>;
  listSessionFiles(sessionId: string, directory: string): Promise<Array<{ name: string; directory: boolean }>>;
  openSessionFile(sessionId: string, target: string): Promise<void>;
  openWorkspaceFile?(workspaceId: string, target: string): Promise<void>;
  openLocalFile?(requestedPath: string, action: "reveal" | "app" | "default" | "choose", appPath?: string): Promise<void>;
  listOpenApps?(): Promise<Array<{ id: string; name: string; path: string }>>;
  openSessionArtifact?(
    sessionId: string,
    source: import("./protocol").ArtifactSource,
    path: string,
    action: "default" | "choose" | "reveal" | "app" | "browser",
    appPath?: string,
  ): Promise<void>;
  getPathForFile?(file: File): string;
  inspectLocalPath?(target: string): Promise<{ exists: boolean; isDirectory: boolean; isFile: boolean; name: string; path: string } | null>;
  pickDirectory?(): Promise<string | null>;
  pickFile?(): Promise<string | null>;
  onCaptureFocus(callback: () => void): () => void;
}

interface Window {
  agenta?: AgentaBridge;
}
