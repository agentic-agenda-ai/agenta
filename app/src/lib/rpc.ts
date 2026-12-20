import { t } from "./i18n";
import type { RpcResponse, ServerEvent } from "../protocol";

export type ConnectionStatus = "connecting" | "online" | "offline";

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: number;
};

type EventListener = (event: ServerEvent) => void;
type StatusListener = (status: ConnectionStatus) => void;

export class RpcClient {
  private ws: WebSocket | null = null;
  private readonly remote = Boolean(window.agenta?.remoteId);
  private port = this.remote ? 0 : 4719;
  private offEnvironment?: () => void;
  private token = "";
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Set<EventListener>();
  private statusListeners = new Set<StatusListener>();
  private status: ConnectionStatus = "connecting";
  private openPromise: Promise<void> | null = null;
  private openResolve: (() => void) | null = null;
  private openReject: ((error: Error) => void) | null = null;
  private openTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private reconnecting = false;
  private started = false;
  private closed = false;

  get assetPort() { return this.port; }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (this.remote) {
      this.offEnvironment = window.agenta?.onEnvironmentChanged((status) => {
        if (status?.phase === "ready") {
          this.scheduleReconnect(0);
        } else {
          this.port = 0;
          this.setStatus("offline");
          this.ws?.close();
        }
      });
    }
    await this.reconnect();
  }

  private async refreshEndpoint(): Promise<void> {
    if (this.remote) {
      this.port = await window.agenta?.getPort().catch(() => null) ?? 0;
      // Electron supplies remote authorization in the handshake.
      this.token = "";
      return;
    }
    this.port = await this.resolvePort();
    this.token = await this.resolveToken();
  }

  private async resolvePort(): Promise<number> {
    const queryPort = Number(new URLSearchParams(window.location.search).get("port"));
    if (Number.isFinite(queryPort) && queryPort > 0) return queryPort;
    try {
      if (window.agenta?.getPort) {
        const port = await window.agenta.getPort();
        if (port) return port;
      }
    } catch {
      // fall through
    }
    const envPort = Number(import.meta.env.VITE_AGENTAD_PORT);
    return Number.isFinite(envPort) && envPort > 0 ? envPort : 4719;
  }

  private async resolveToken(): Promise<string> {
    const queryToken = new URLSearchParams(window.location.search).get("token");
    if (queryToken) return queryToken;
    try {
      if (window.agenta?.getToken) {
        const token = await window.agenta.getToken();
        if (token) return token;
      }
    } catch {
      // fall through
    }
    return import.meta.env.VITE_AGENTAD_TOKEN || "";
  }

  private setStatus(status: ConnectionStatus) {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }

  private connect() {
    if (this.closed || !this.port) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.setStatus("connecting");
    const token = this.token ? `?token=${encodeURIComponent(this.token)}` : "";
    const socket = new WebSocket(`ws://127.0.0.1:${this.port}/ws${token}`);
    this.ws = socket;
    const handshake = window.setTimeout(() => {
      if (this.ws === socket && socket.readyState === WebSocket.CONNECTING) socket.close();
    }, 15000);

    socket.onopen = () => {
      window.clearTimeout(handshake);
      if (this.ws !== socket || this.closed) return;
      this.setStatus("online");
      if (this.reconnectTimer) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.openTimer) {
        window.clearTimeout(this.openTimer);
        this.openTimer = null;
      }
      this.openResolve?.();
      this.openResolve = null;
      this.openReject = null;
    };

    socket.onmessage = (message) => {
      if (this.ws !== socket || this.closed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(message.data as string);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      const value = parsed as Record<string, unknown>;
      if (value.jsonrpc === "2.0" && "id" in value) {
        const response = parsed as RpcResponse;
        const id = Number(response.id);
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        window.clearTimeout(pending.timer);
        if (response.error) {
          pending.reject(Object.assign(new Error(response.error.message), { code: response.error.code }));
        } else {
          pending.resolve(response.result);
        }
        return;
      }
      if (typeof value.type === "string") {
        for (const listener of this.listeners) listener(parsed as ServerEvent);
      }
    };

    socket.onerror = () => {
      // onclose handles the retry
    };

    socket.onclose = () => {
      window.clearTimeout(handshake);
      if (this.ws !== socket) return;
      this.ws = null;
      this.setStatus("offline");
      this.openPromise = null;
      this.openReject?.(new Error(t("与 Agenta 后台服务的连接已断开")));
      this.openResolve = null;
      this.openReject = null;
      if (this.openTimer) {
        window.clearTimeout(this.openTimer);
        this.openTimer = null;
      }
      for (const [id, pending] of this.pending) {
        window.clearTimeout(pending.timer);
        pending.reject(new Error(t("与 Agenta 后台服务的连接已断开")));
        this.pending.delete(id);
      }
      if (!this.remote || this.port) this.scheduleReconnect();
    };
  }

  private scheduleReconnect(delay = 1200) {
    if (this.reconnectTimer || this.closed) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect();
    }, delay);
  }

  private async reconnect(): Promise<void> {
    if (this.closed || this.ws?.readyState === WebSocket.OPEN) return;
    if (this.reconnecting) {
      this.scheduleReconnect();
      return;
    }
    this.reconnecting = true;
    try {
      // agentad rotates auth.token on every start. Re-read it so a daemon
      // restart recovers without reloading the Electron window.
      await this.refreshEndpoint();
    } finally {
      this.reconnecting = false;
    }
    if (this.port) this.connect();
    else if (!this.closed) this.setStatus("offline");
  }

  private ensureOpen(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    // A closing socket still owns its outstanding requests. Don't replace it
    // with a new socket using the old token before onclose has rejected them.
    if (this.closed || (this.ws && this.ws.readyState >= WebSocket.CLOSING)) {
      return Promise.reject(new Error(t("与 Agenta 后台服务的连接已断开")));
    }
    if (!this.openPromise) {
      this.openPromise = new Promise<void>((resolve, reject) => {
        this.openResolve = resolve;
        this.openReject = reject;
        this.openTimer = window.setTimeout(() => {
          this.openReject?.(new Error(t("连接 Agenta 后台服务超时")));
          this.openPromise = null;
          this.openResolve = null;
          this.openReject = null;
          this.openTimer = null;
        }, 15000);
      });
      void this.reconnect();
    }
    return this.openPromise;
  }

  async rpc<T>(method: string, params?: unknown): Promise<T> {
    // Remote mutations must fail immediately offline instead of waiting to send
    // on whichever socket opens next. Bootstrap is a read, including at startup.
    if (this.remote && method !== "app.bootstrap" && this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error(t("Agenta 后台服务未连接"));
    }
    if (this.ws?.readyState !== WebSocket.OPEN) await this.ensureOpen();
    const id = this.nextId++;
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error(t("Agenta 后台服务未连接"));
    }
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(t("请求超时：{0}", method)));
      }, 60000);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params: params ?? {},
        }),
      );
    });
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => this.statusListeners.delete(listener);
  }

  close() {
    this.closed = true;
    this.offEnvironment?.();
    if (this.openTimer) window.clearTimeout(this.openTimer);
    this.openReject?.(new Error(t("与 Agenta 后台服务的连接已断开")));
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ws?.close();
    for (const pending of this.pending.values()) {
      window.clearTimeout(pending.timer);
      pending.reject(new Error(t("与 Agenta 后台服务的连接已断开")));
    }
    this.pending.clear();
    this.ws = null;
  }
}
