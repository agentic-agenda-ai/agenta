import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FolderOpenIcon, LogOutIcon, ExternalLinkIcon } from "lucide-react";
import { t } from "../lib/i18n";
import { runtimeLabel } from "../lib/format";
import { runtimeCapabilities, supportsAccountIsolation } from "../lib/runtimeCapabilities";
import { useApp } from "../state";
import type { RuntimeInfo, RuntimeSettings, RuntimeAuthState, RuntimeAuthLoginParams, RuntimeKind } from "../protocol";
import { ChoiceSelect } from "./ChoiceControls";
import { SettingsDisclosure } from "./SettingsPage";
import { settingsParams } from "./runtimeViewUtils";

const methods: Partial<Record<RuntimeKind, Array<[string, string]>>> = {
  codex: [["chatgpt", "ChatGPT"], ["apiKey", "OpenAI API 密钥"]],
  antigravity: [["oauth-personal", "Google 个人账号"], ["oauth-business", "Gemini Enterprise"],
    ["gemini-api-key", "Gemini API 密钥"], ["agent-platform", "Agent Platform"]],
  claude: [["local", "本机 Claude 登录"], ["api-key", "API 密钥"]],
};

function openLogin(url: string) {
  if (!/^https:\/\/(auth\.openai\.com|chatgpt\.com|accounts\.google\.com|claude\.ai|console\.anthropic\.com)\//i.test(url)) return;
  if (window.agenta) void window.agenta.openExternal(url);
  else window.open(url, "_blank", "noopener,noreferrer");
}

export function useRuntimeAuth() {
  const { connection, onEvent, rpc, toast, refresh } = useApp();
  const [states, setStates] = useState<Partial<Record<RuntimeKind, RuntimeAuthState>>>({});
  const lastUrl = useRef("");
  useEffect(() => {
    if (connection !== "online" || window.agenta?.remoteId) return;
    let disposed = false;
    const seen = new Set<RuntimeKind>();
    const off = onEvent((event) => {
      if (event.type !== "runtimeAuthUpdated") return;
      const { auth } = event;
      seen.add(auth.runtime);
      setStates((prev) => ({ ...prev, [auth.runtime]: auth }));
      if (supportsAccountIsolation(runtimeCapabilities(auth.runtime)) && auth.authUrl && auth.authUrl !== lastUrl.current) {
        lastUrl.current = auth.authUrl;
        openLogin(auth.authUrl);
      }
      if (auth.phase === "succeeded") toast(t("{0} 已登录", runtimeLabel[auth.runtime]), "success");
      if (["succeeded", "failed", "cancelled", "idle"].includes(auth.phase)) {
        lastUrl.current = "";
        void refresh();
      }
    });
    void rpc<RuntimeAuthState[]>("runtime.auth.status", {}, { quiet: true }).then((items) => {
      if (!disposed) setStates((prev) => {
        const next = { ...prev };
        for (const item of items) if (!seen.has(item.runtime)) next[item.runtime] = item;
        return next;
      });
    }).catch(() => {});
    return () => { disposed = true; off(); };
  }, [connection, onEvent, rpc, toast, refresh]);
  return states;
}

export function authBusy(auth?: RuntimeAuthState) {
  return !!auth && ["starting", "awaiting_browser", "verifying"].includes(auth.phase);
}

export function RuntimeAccess({
  runtime,
  config,
  accountId,
  accountName,
  auth,
  disabled,
  detect,
  showBinaryPath = true,
  onDirtyChange,
}: {
  runtime: RuntimeInfo;
  config?: RuntimeSettings;
  accountId?: string;
  accountName?: string;
  auth?: RuntimeAuthState;
  disabled: boolean;
  detect: () => Promise<void>;
  showBinaryPath?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { rpc, toast } = useApp();
  const kind = runtime.kind;
  const choices = methods[kind] ?? [];
  const [method, setMethod] = useState(config?.authMethod || choices[0]?.[0] || "");
  const [key, setKey] = useState("");
  const [project, setProject] = useState(config?.gcpProject ?? "");
  const [location, setLocation] = useState(config?.gcpLocation ?? "");
  const [path, setPath] = useState(config?.binaryPath ?? "");
  const [baseUrl, setBaseUrl] = useState(config?.anthropicBaseUrl ?? "");
  const [configDir, setConfigDir] = useState(config?.configDir ?? "");
  const [pending, setPending] = useState(false);
  const active = authBusy(auth);
  const locked = disabled || pending || active;
  const same = (auth?.accountId ?? "") === (accountId ?? "");
  const target = { runtime: kind, accountId };
  const needsKey = method === "apiKey" || method === "gemini-api-key" || method === "api-key";
  const cloud = method === "agent-platform";
  const isClaude = kind === "claude";
  const label = accountName || runtime.accountLabel || runtimeLabel[kind];
  const remote = window.agenta?.remoteId;
  const dirtyCallback = useRef(onDirtyChange);
  dirtyCallback.current = onDirtyChange;

  useEffect(() => {
    if (config?.authMethod && choices.some(([value]) => value === config.authMethod)) {
      setMethod(config.authMethod);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config?.authMethod, kind]);

  useEffect(() => {
    setPath(config?.binaryPath ?? "");
  }, [config?.binaryPath, kind]);

  useEffect(() => {
    setBaseUrl(config?.anthropicBaseUrl ?? "");
    setConfigDir(config?.configDir ?? "");
  }, [config?.anthropicBaseUrl, config?.configDir, kind]);

  const claudeConfigDirty = isClaude && (
    baseUrl.trim() !== (config?.anthropicBaseUrl ?? "").trim()
    || configDir.trim() !== (config?.configDir ?? "").trim()
  );
  const pathDirty = showBinaryPath && path.trim() !== (config?.binaryPath ?? "").trim();
  const secretDirty = key.trim() !== "";
  const cloudDirty = project.trim() !== (config?.gcpProject ?? "").trim()
    || location.trim() !== (config?.gcpLocation ?? "").trim();
  const dirty = claudeConfigDirty || pathDirty || secretDirty || cloudDirty;

  useLayoutEffect(() => {
    dirtyCallback.current?.(dirty);
  }, [dirty]);

  useEffect(() => () => dirtyCallback.current?.(false), []);

  async function request(action: () => Promise<void>) {
    setPending(true);
    try { await action(); } catch { /* RPC displays errors */ } finally { setPending(false); }
  }

  function login() {
    if (!isClaude && runtime.loggedIn && !window.confirm(t("切换「{0}」会先退出当前登录，使用该账号的会话可能需要重新连接。", label))) return;
    const params: RuntimeAuthLoginParams = { ...target, methodId: method, switchAccount: runtime.loggedIn,
      ...(needsKey ? { apiKey: key.trim() } : {}),
      ...(cloud ? { gcpProject: project.trim(), gcpLocation: location.trim() } : {}),
      ...(isClaude ? { anthropicBaseUrl: baseUrl.trim(), configDir: configDir.trim() } : {}) };
    setKey("");
    void request(async () => { await rpc("runtime.auth.login", params); });
  }

  function logout() {
    if (!window.confirm(t("退出「{0}」？使用此登录的其他会话和本机客户端也可能需要重新登录。", label))) return;
    void request(async () => {
      await rpc("runtime.auth.logout", target);
      toast(t("已退出登录"), "success");
    });
  }

  function savePath(value: string) {
    void request(async () => {
      await rpc("settings.update", settingsParams({ runtimeConfig: { [kind]: { binaryPath: value.trim() || null } } }));
      setPath(value.trim());
      await detect();
    });
  }

  const primaryAction = isClaude ? (!runtime.loggedIn || needsKey) : !runtime.loggedIn;
  const actionLabel = isClaude
    ? (needsKey ? t("保存并验证") : t("使用本机登录"))
    : t(runtime.loggedIn ? "切换账号" : needsKey || cloud ? "保存并验证" : "登录");

  return <>
    {choices.length > 0 && (
      <section className="settings-entity-block runtime-access">
        <div className="runtime-access-row">
          <h3>{t("登录方式")}</h3>
          {runtime.loggedIn && runtime.accountLabel && <span className="settings-row-meta">{runtime.accountLabel}</span>}
          {runtime.loggedIn && !remote && <button type="button" className="ghost-button" disabled={locked} onClick={logout}>
            <LogOutIcon size={14} />{t("退出登录")}
          </button>}
        </div>
        {remote ? <p className="settings-row-meta">{t("请在远程主机登录后重新检测。")}</p> : <>
          <div className="runtime-access-row">
            <ChoiceSelect aria-label={t("登录方式")} value={method} disabled={locked}
              options={choices.map(([value, name]) => ({ value, label: t(name) }))}
              onChange={(value) => { setMethod(value); setKey(""); }} />
            {needsKey && <input className="text-input" type="password" autoComplete="off" disabled={locked}
              aria-label={t("API 密钥")} placeholder={t("API 密钥")} value={key} onChange={(event) => setKey(event.target.value)} />}
            {!active && <button type="button" className={primaryAction ? "primary-button" : "ghost-button"}
              disabled={locked || !runtime.available || (needsKey && !key.trim()) || (cloud && (!project.trim() || !location.trim()))}
              onClick={login}>{actionLabel}</button>}
          </div>
          {isClaude && (
            <>
              <p className="settings-row-meta">
                {method === "api-key"
                  ? t("每次验证 API 密钥都需重新输入；网关地址和配置目录随本次登录一并保存。")
                  : t("使用本机 Claude Code 登录态，无需 API 密钥；网关地址和配置目录随本次登录一并保存。")}
              </p>
              <div className="runtime-claude-config">
                <div className="runtime-config-grid">
                  <label className="runtime-config-field">
                    <span>{t("ANTHROPIC_BASE_URL")}</span>
                    <input className="text-input" aria-label={t("ANTHROPIC_BASE_URL")}
                      placeholder="https://api.anthropic.com" value={baseUrl} disabled={locked}
                      spellCheck={false} autoCapitalize="off" autoComplete="off"
                      onChange={(event) => setBaseUrl(event.target.value)} />
                  </label>
                  <label className="runtime-config-field">
                    <span>{t("CLAUDE_CONFIG_DIR")}</span>
                    <input className="text-input" aria-label={t("CLAUDE_CONFIG_DIR")}
                      placeholder="/Users/you/.claude" value={configDir} disabled={locked}
                      spellCheck={false} autoCapitalize="off" autoComplete="off"
                      onChange={(event) => setConfigDir(event.target.value)} />
                  </label>
                </div>
                <p className="settings-row-meta">{t("网关地址与独立配置目录随本次登录保存；留空使用默认值。")}</p>
              </div>
            </>
          )}
          {cloud && <>
            <div className="runtime-access-row">
              <input className="text-input" disabled={locked} aria-label={t("Google Cloud 项目")} placeholder={t("Google Cloud 项目")} value={project} onChange={(e) => setProject(e.target.value)} />
              <input className="text-input" disabled={locked} aria-label={t("区域")} placeholder={t("区域")} value={location} onChange={(e) => setLocation(e.target.value)} />
            </div>
            <p className="settings-row-meta">{t("请先在本机配置 Google Cloud 应用默认凭据（ADC）。")}</p>
          </>}
          {method === "gemini-api-key" && <p className="settings-row-meta">{t("验证后保存到 macOS 钥匙串。")}</p>}
          {active && <div className="runtime-access-row" role="status">
            <span>{same ? t(auth?.detail || "正在连接认证服务…") : t("其他账号正在登录")}</span>
            {same && auth?.authUrl && <button className="ghost-button" onClick={() => openLogin(auth.authUrl!)}>
              <ExternalLinkIcon size={14} />{t("在浏览器中打开")}
            </button>}
            {same && auth?.phase !== "verifying" && <button disabled={disabled || pending} className="ghost-button"
              onClick={() => void request(async () => { await rpc("runtime.auth.cancel", target); })}>{t("取消")}</button>}
          </div>}
          {same && auth?.phase === "failed" && <p role="alert" className="catalog-warning">{t(auth.error || "登录失败")}</p>}
        </>}
      </section>
    )}
    {showBinaryPath && kind !== "fake" && <SettingsDisclosure label={t("可执行文件路径")} summary={config?.binaryPath ? t("自定义") : t("自动")}>
      <div className="runtime-access-row">
        <input className="text-input" aria-label={t("可执行文件路径")} value={path} disabled={locked}
          placeholder={runtime.path || t("自动")} onChange={(e) => setPath(e.target.value)} />
        {!remote && window.agenta?.pickFile && <button className="ghost-button" disabled={locked} aria-label={t("选择可执行文件")}
          onClick={async () => { const file = await window.agenta?.pickFile?.(); if (file) setPath(file); }}><FolderOpenIcon size={15} /></button>}
        {config?.binaryPath && <button className="ghost-button" disabled={locked} onClick={() => savePath("")}>{t("恢复自动")}</button>}
        <button className="ghost-button" disabled={locked || path.trim() === (config?.binaryPath ?? "")} onClick={() => savePath(path)}>{t("保存并重新检测")}</button>
      </div>
    </SettingsDisclosure>}
  </>;
}
