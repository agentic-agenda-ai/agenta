/// <reference types="vite/client" />

interface AgentaBadges {
  needsMe: number;
  inbox: number;
  running: number;
  approvals: Array<{ id: string; sessionId: string; title: string }>;
}

type AgentaOpenTarget = {
  view: "needs_me" | "inbox" | "sessions";
  sessionId?: string;
  seq?: number;
  sessionMode?: "standalone" | "running";
};

type AgentaSshTarget = { host: string; port: number };

interface AgentaBridge {
  remotePort?: number;
  getEnvironment(): Promise<AgentaSshTarget | null>;
  switchEnvironment(target: AgentaSshTarget | null): Promise<string | null>;
  getPort(): Promise<number>;
  getToken(): Promise<string>;
  isCapture(): Promise<boolean>;
  closeCapture(): void;
  openStandaloneSessions(sessionId?: string): void;
  toggleCapture(): void;
  isCaptureVisible(): Promise<boolean>;
  notifyCreated(todoId: string): void;
  onTodoCreated(callback: (todoId: string) => void): () => void;
  focusMain(): void;
  updateBadges(badges: AgentaBadges): void;
  notify(payload: { title: string; body: string; target?: AgentaOpenTarget }): void;
  updateInterfacePreferences(theme: "system" | "light" | "dark", language: "en" | "zh-CN"): void;
  onOpenView(callback: (target: AgentaOpenTarget) => void): () => void;
  openExternal(url: string): Promise<void>;
  openPath?(target: string): Promise<void>;
  listSessionFiles(sessionId: string, directory: string): Promise<Array<{ name: string; directory: boolean }>>;
  openSessionFile(sessionId: string, target: string): Promise<void>;
  getPathForFile?(file: File): string;
  inspectLocalPath?(target: string): Promise<{ exists: boolean; isDirectory: boolean; isFile: boolean; name: string; path: string } | null>;
  pickDirectory?(): Promise<string | null>;
  onCaptureFocus(callback: () => void): () => void;
}

interface Window {
  agenta?: AgentaBridge;
}
