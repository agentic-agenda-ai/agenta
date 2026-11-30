/// <reference types="vite/client" />

interface AgentaBridge {
  getPort(): Promise<number>;
  isCapture(): Promise<boolean>;
  closeCapture(): void;
  toggleCapture(): void;
  isCaptureVisible(): Promise<boolean>;
  notifyCreated(todoId: string): void;
  onTodoCreated(callback: (todoId: string) => void): () => void;
  focusMain(): void;
  openExternal(url: string): Promise<void>;
  openPath(target: string): Promise<void>;
  pickDirectory(): Promise<string | null>;
  onCaptureFocus(callback: () => void): () => void;
}

interface Window {
  agenta?: AgentaBridge;
}
