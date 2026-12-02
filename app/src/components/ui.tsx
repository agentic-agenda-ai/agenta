import { t } from "../lib/i18n";
import { useEffect, type ReactNode } from "react";
import { useApp } from "../state";
import { initials } from "../lib/format";

export function Avatar({
  name,
  color = "#0a84ff",
  large = false,
}: {
  name: string;
  color?: string;
  large?: boolean;
}) {
  return (
    <span
      className={`avatar${large ? " large" : ""}`}
      style={{ background: color }}
      title={name}
    >
      {initials(name)}
    </span>
  );
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  width,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" && !event.defaultPrevented && !event.isComposing &&
        !document.querySelector(":is(.choice-select:open, .choice-popover:popover-open)")
      ) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal"
        style={width ? { width } : undefined}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="close" onClick={onClose} aria-label={t("关闭")}>
            ✕
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>
  );
}

export function Toasts() {
  const { toasts, dismissToast } = useApp();
  if (toasts.length === 0) return null;
  return (
    <div className="toasts">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast ${toast.level}`}
          onClick={() => dismissToast(toast.id)}
        >
          {toast.message}
        </div>
      ))}
    </div>
  );
}

export function Splash({ error }: { error?: string | null }) {
  return (
    <div className="splash">
      <div className="logo">A</div>
      <div>Agenta</div>
      {error ? (
        <div className="error">
          <p>{t("无法连接 agentad：")}{error}</p>
          <p style={{ color: "var(--muted)" }}>
            {t("请确认后端已启动，或在项目根目录运行 `cargo build -p agentad`。")}
          </p>
        </div>
      ) : (
        <div className="spin" />
      )}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  icon: string;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <div className="big">{icon}</div>
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
      {action}
    </div>
  );
}
