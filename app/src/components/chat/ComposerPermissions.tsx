import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import {
  ChevronUpIcon,
  EyeIcon,
  LockIcon,
  PenLineIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  ShieldIcon,
  ShieldOffIcon,
} from "lucide-react";
import { useId, useState, type ComponentType, type SVGProps } from "react";
import { cn } from "../../lib/cn";
import { t } from "../../lib/i18n";
import { Button } from "../t3-ui/button";
import { Menu, MenuPopup, MenuTrigger } from "../t3-ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../t3-ui/tooltip";

export interface PermissionOptionItem {
  value: string;
  label: string;
  description: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  disabled?: boolean;
}

export interface PermissionRestartAction {
  label: string;
  description: string;
  pending: boolean;
  error?: string;
  onRestart: () => void;
}

const KNOWN_ICON_BY_VALUE: Record<string, ComponentType<SVGProps<SVGSVGElement>>> = {
  "read-only": EyeIcon,
  "ask-for-approval": LockIcon,
  "on-request": LockIcon,
  "approval-required": LockIcon,
  default: LockIcon,
  "accept-edits": PenLineIcon,
  "auto-accept-edits": PenLineIcon,
  "approve-for-me": ShieldCheckIcon,
  auto: ShieldCheckIcon,
  "full-access": ShieldOffIcon,
  never: ShieldOffIcon,
};

export function iconForPermissionMode(mode: string | undefined) {
  return (mode && KNOWN_ICON_BY_VALUE[mode]) || ShieldIcon;
}

export function ComposerPermissionsSection({
  title,
  value,
  options,
  hint,
  currentLabel,
  nextLabel,
  restart,
  onChange,
}: {
  title?: string;
  value: string;
  options: readonly PermissionOptionItem[];
  hint?: string;
  currentLabel?: string;
  nextLabel?: string;
  restart?: PermissionRestartAction;
  onChange: (value: string) => void;
}) {
  const [previewMode, setPreviewMode] = useState<string | null>(null);
  const shownMode = previewMode ?? value;
  const shown = options.find((option) => option.value === shownMode) ?? (value ? options[0] : undefined);
  const descriptionId = useId();
  const hintId = hint ? `${descriptionId}-hint` : undefined;

  return (
    <div data-composer-permissions="" className="grid w-72 gap-1.5 px-2 py-1.5">
      <div className="font-medium text-muted-foreground text-xs">{title ?? t("权限")}</div>
      {currentLabel ? (
        <div data-permission-turn-state="" className="grid gap-1 rounded-lg bg-input/40 px-2 py-1.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">{t("当前回合")}</span>
            <span className="font-medium text-foreground">{currentLabel}</span>
          </div>
          {nextLabel ? (
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">{t("下一轮")}</span>
              <span className="font-medium text-warning-foreground">{nextLabel}</span>
            </div>
          ) : null}
        </div>
      ) : null}
      {hint ? <p id={hintId} className="text-muted-foreground text-xs leading-4">{hint}</p> : null}
      <MenuPrimitive.RadioGroup
        aria-label={title ?? t("权限")}
        aria-describedby={hintId}
        value={value}
        onValueChange={(nextValue: string) => {
          if (nextValue !== value) onChange(nextValue);
        }}
        className="flex rounded-lg bg-input/40 p-0.5"
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          const items = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
          );
          const index = items.findIndex((item) => item === document.activeElement);
          const next = items[index + (event.key === "ArrowRight" ? 1 : -1)];
          if (index < 0 || !next) return;
          event.preventDefault();
          event.stopPropagation();
          next.focus();
        }}
      >
        {options.map((option) => {
          const OptionIcon = option.icon;
          return (
            <MenuPrimitive.RadioItem
              key={option.value}
              value={option.value}
              disabled={option.disabled}
              label={option.label}
              aria-label={option.label}
              aria-describedby={`${descriptionId}-${option.value}`}
              closeOnClick
              onPointerEnter={() => setPreviewMode(option.value)}
              onPointerLeave={() => setPreviewMode(null)}
              onFocus={() => setPreviewMode(option.value)}
              onBlur={() => setPreviewMode(null)}
              className="flex h-6 flex-1 cursor-pointer items-center justify-center text-muted-foreground outline-none first:rounded-l-md last:rounded-r-md data-disabled:cursor-not-allowed data-disabled:opacity-40 data-checked:bg-input/72 data-checked:text-foreground data-highlighted:text-foreground not-data-checked:data-highlighted:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <OptionIcon aria-hidden="true" className="size-3.5" />
            </MenuPrimitive.RadioItem>
          );
        })}
      </MenuPrimitive.RadioGroup>
      {options.map((option) => (
        <span key={option.value} id={`${descriptionId}-${option.value}`} className="sr-only">
          {option.description}
        </span>
      ))}
      {shown ? (
        <div className="grid gap-0.5" aria-hidden="true">
          <span
            className={
              shownMode === value ? "text-foreground text-sm font-medium" : "text-muted-foreground text-sm"
            }
          >
            {shown.label}
          </span>
          <span className="min-h-8 text-muted-foreground text-xs leading-4">
            {shown.description}
          </span>
        </div>
      ) : (
        <span className="text-muted-foreground text-xs leading-4">
          {t("当前权限未记录，请选择下一轮权限。")}
        </span>
      )}
      {restart ? (
        <div data-permission-restart=""
          className="mt-1 grid gap-1.5 rounded-lg border border-warning/30 bg-warning/5 px-2 py-1.5">
          <p className="m-0 text-muted-foreground text-[11px] leading-4">{restart.description}</p>
          <Button type="button" size="sm" variant="outline" className="justify-self-start"
            disabled={restart.pending} onClick={restart.onRestart}>
            <RotateCcwIcon className="size-3.5" aria-hidden="true" />
            {restart.pending ? t("正在停止本轮…") : restart.label}
          </Button>
          {restart.error ? (
            <p className="m-0 text-error-foreground text-[11px] leading-4" role="alert">{restart.error}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ComposerPermissionsMenu({
  title,
  value,
  selectedLabel,
  options,
  disabled,
  disabledTitle,
  tooltip,
  hint,
  currentMode,
  currentLabel,
  nextLabel,
  restart,
  variant = "context",
  className,
  onChange,
}: {
  title: string;
  value: string;
  selectedLabel: string;
  options: readonly PermissionOptionItem[];
  disabled?: boolean;
  disabledTitle?: string;
  tooltip?: string;
  hint?: string;
  currentMode?: string;
  currentLabel?: string;
  nextLabel?: string;
  restart?: PermissionRestartAction;
  variant?: "context" | "picker-footer";
  className?: string;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerMode = currentMode ?? value;
  const SelectedIcon = iconForPermissionMode(triggerMode);
  const currentOption = options.find((option) => option.value === value);
  const displayLabel = currentLabel ?? selectedLabel;
  const effectiveTooltip = disabled
    ? disabledTitle
    : nextLabel
      ? `${t("当前：{0} · 下轮：{1}", displayLabel, nextLabel)}${hint ? ` · ${hint}` : ""}`
      : tooltip ?? (hint ? `${displayLabel} · ${hint}` : currentOption ? `${title}：${currentOption.label} — ${currentOption.description}` : title);

  const trigger = (
    <MenuTrigger
      disabled={disabled}
      render={
        <button
          type="button"
          data-composer-permissions-trigger=""
          data-mode={triggerMode}
          data-active-label={currentLabel}
          data-next-label={nextLabel}
          aria-label={[title, displayLabel !== title && displayLabel, nextLabel && t("下轮 · {0}", nextLabel)]
            .filter(Boolean).join(" ")}
          className={cn(
            variant === "picker-footer"
              ? "ms-auto flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none hover:bg-foreground/[0.09] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-foreground/[0.09] data-popup-open:text-foreground disabled:pointer-events-none disabled:opacity-50"
              : "composer-footer-pill composer-footer-permission inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground disabled:pointer-events-none disabled:opacity-50",
            className,
          )}
        />
      }
    >
      <SelectedIcon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="composer-footer-permission-current">{displayLabel}</span>
      {nextLabel ? (
        <span className="composer-footer-permission-next" data-permission-next="">{t("下轮 · {0}", nextLabel)}</span>
      ) : null}
      <ChevronUpIcon
        className={cn("size-3 shrink-0 transition-transform", variant === "context" && !open && "rotate-180")}
        aria-hidden="true"
      />
    </MenuTrigger>
  );

  return (
    <Menu open={open} onOpenChange={(next) => !disabled && setOpen(next)}>
      {effectiveTooltip && variant !== "picker-footer" ? (
        <Tooltip>
          <TooltipTrigger render={trigger} />
          <TooltipPopup side="top">{effectiveTooltip}</TooltipPopup>
        </Tooltip>
      ) : (
        trigger
      )}
      <MenuPopup
        side="top"
        align={variant === "picker-footer" ? "end" : "start"}
        sideOffset={6}
        topLayer={variant === "picker-footer"}
        data-composer-floating-layer="true"
        onKeyDown={(event) => {
          if (event.key === "Escape") event.stopPropagation();
        }}
      >
        <ComposerPermissionsSection
          title={title}
          value={value}
          options={options}
          hint={hint}
          currentLabel={currentLabel}
          nextLabel={nextLabel}
          restart={restart}
          onChange={(nextValue) => {
            onChange(nextValue);
            setOpen(false);
          }}
        />
      </MenuPopup>
    </Menu>
  );
}
