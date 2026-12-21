import { t } from "../lib/i18n";
import { useId, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useApp } from "../state";
import { initials } from "../lib/format";
import { AgentaWordmark } from "./Brand";

type ModalLayer = {
  backdrop: HTMLDivElement;
  lastFocused: HTMLElement | null;
};

const modalStack: ModalLayer[] = [];

const resizeDirections: Partial<Record<string, [number, number]>> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

export function ComposeIcon() {
  return (
    <svg className="compose-icon" width="16" height="16" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 3H6a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h12a3 3 0 0 0 3-3v-4" />
      <path d="m9 15 1-4 7.2-7.2a2.1 2.1 0 0 1 3 3L13 14z" />
    </svg>
  );
}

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
      data-tooltip={name}
    >
      {initials(name)}
    </span>
  );
}

const openChoice = ":is(.choice-select:open, .choice-popover:popover-open)";

function dialogControls(dialog: HTMLDivElement) {
  return [...dialog.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex]")]
    .filter((element) => element.tabIndex >= 0 && !element.matches(":disabled") &&
      !element.parentElement?.closest("select") && element.checkVisibility({ visibilityProperty: true }));
}

export function ResizableDialog({ className, width, children, ...props }: Pick<
  ComponentPropsWithoutRef<"div">, "role" | "aria-modal" | "aria-label" | "aria-labelledby"
> & {
  className: string;
  width?: number;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; x: number; y: number; width: number; height: number }>(null);
  const [size, setSize] = useState<{ width: number; height: number }>();

  function resize(width: number, height: number) {
    setSize({ width: Math.max(0, width), height: Math.max(0, height) });
  }

  return (
    <div
      {...props}
      ref={panel}
      tabIndex={-1}
      className={`resizable-dialog ${className}`}
      data-resized={size ? "" : undefined}
      style={{ width: size?.width ?? width, height: size?.height }}
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest('[role="dialog"]') !== event.currentTarget) return;
        if (event.key !== "Tab" || event.defaultPrevented || event.currentTarget.querySelector(openChoice)) return;
        const controls = dialogControls(event.currentTarget);
        const first = controls[0];
        const last = controls.at(-1);
        const active = document.activeElement;
        if (controls.some((element) => element === active) && active !== (event.shiftKey ? first : last)) return;
        event.preventDefault();
        ((event.shiftKey ? last : first) ?? event.currentTarget).focus();
      }}
    >
      {children}
      <button
        type="button"
        className="dialog-resize-handle"
        aria-label={t("调整弹窗大小")}
        data-tooltip={t("拖动或用方向键调整大小，双击或按回车恢复")}
        onPointerDown={(event) => {
          if (event.button !== 0 || !panel.current) return;
          const { width, height } = panel.current.getBoundingClientRect();
          drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, width, height };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start?.pointerId !== event.pointerId) return;
          // The dialog stays centered, so each edge moves half of the size change.
          resize(start.width + 2 * (event.clientX - start.x), start.height + 2 * (event.clientY - start.y));
        }}
        onLostPointerCapture={() => { drag.current = null; }}
        onDoubleClick={() => setSize(undefined)}
        onClick={(event) => { if (event.detail === 0) setSize(undefined); }}
        onKeyDown={(event) => {
          const direction = resizeDirections[event.key];
          const rect = panel.current?.getBoundingClientRect();
          if (!direction || !rect) return;
          event.preventDefault();
          resize(rect.width + direction[0] * 24, rect.height + direction[1] * 24);
        }}
      />
    </div>
  );
}

export function ModalBackdrop({
  onClose,
  children,
  initialFocus,
  returnFocus,
}: {
  onClose: () => void;
  children: ReactNode;
  initialFocus?: string;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const backdropRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    const backdrop = backdropRef.current!;
    const active = document.activeElement;
    const layer: ModalLayer = {
      backdrop,
      lastFocused: active instanceof HTMLElement && backdrop.contains(active) ? active : null,
    };
    const rememberFocus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement) layer.lastFocused = event.target;
    };

    // Keep the previous form mounted so closing a child restores the draft and its scroll position.
    const previous = modalStack.at(-1);
    if (previous) {
      if (active instanceof HTMLElement && previous.backdrop.contains(active)) previous.lastFocused = active;
      previous.backdrop.inert = true;
    }
    modalStack.push(layer);
    backdrop.addEventListener("focusin", rememberFocus);
    if (!layer.lastFocused) {
      const dialog = backdrop.querySelector<HTMLDivElement>('[role="dialog"]');
      const controls = initialFocus && dialog ? dialogControls(dialog) : [];
      const start = initialFocus ? controls.find((element) => element.matches(initialFocus)) ?? controls[0] : dialog;
      (start ?? dialog)?.focus();
    }
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" && !event.defaultPrevented && !event.repeat &&
        !event.isComposing && event.keyCode !== 229 &&
        modalStack.at(-1) === layer && !backdrop.querySelector(openChoice) &&
        !document.querySelector("dialog:modal")
      ) {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      backdrop.removeEventListener("focusin", rememberFocus);
      const index = modalStack.indexOf(layer);
      modalStack.splice(index, 1);
      if (index !== modalStack.length) return;

      const parent = modalStack.at(-1);
      if (parent) parent.backdrop.inert = false;
      queueMicrotask(() => {
        if (backdrop.isConnected || document.activeElement !== document.body || modalStack.at(-1) !== parent) return;
        const trigger = returnFocus?.current;
        if (trigger && (!parent || parent.backdrop.contains(trigger))) trigger.focus({ preventScroll: true });
        if (document.activeElement === document.body) parent?.lastFocused?.focus({ preventScroll: true });
        if (document.activeElement === document.body) {
          parent?.backdrop.querySelector<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
        }
      });
    };
  }, [initialFocus, returnFocus]);

  return createPortal(
    <div
      ref={backdropRef}
      className="modal-backdrop"
      onMouseDown={(event) => {
        event.stopPropagation();
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onCloseRef.current();
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  width,
  initialFocus,
  returnFocus,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  initialFocus?: string;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const titleId = useId();

  return (
    <ModalBackdrop onClose={onClose} initialFocus={initialFocus} returnFocus={returnFocus}>
      <ResizableDialog className="modal" width={width}
        role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="modal-head">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="close" onClick={onClose} aria-label={t("关闭")}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </ResizableDialog>
    </ModalBackdrop>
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
      <AgentaWordmark className="logo" />
      {error ? (
        <div className="error">
          <p>{t("无法连接 agentad：")}{error}</p>
          <p style={{ color: "var(--muted)" }}>
            {t(window.agenta?.remoteId
              ? "请检查远端 Agenta 连接，或通过连接设置重新连接。"
              : "请确认后端已启动，或在项目根目录运行 `cargo build -p agentad`。")}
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
      <div className="big" aria-hidden="true">
        {/^[a-z-]+$/.test(icon) ? <span className="ui-icon" data-icon={icon} /> : icon}
      </div>
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
      {action}
    </div>
  );
}
