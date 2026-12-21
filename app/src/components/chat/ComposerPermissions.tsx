import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import {
  ChevronUpIcon,
  ClipboardListIcon,
  EyeIcon,
  LockIcon,
  PenLineIcon,
  ShieldCheckIcon,
  ShieldIcon,
  ShieldOffIcon,
} from "lucide-react";
import { useEffect, useId, useState, type ComponentType, type SVGProps } from "react";
import { cn } from "../../lib/cn";
import { t } from "../../lib/i18n";
import { Menu, MenuPopup, MenuTrigger } from "../t3-ui/menu";

export interface PermissionOptionItem {
  value: string;
  label: string;
  description: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  disabled?: boolean;
  elevated?: boolean;
}

const KNOWN_ICON_BY_VALUE: Record<string, ComponentType<SVGProps<SVGSVGElement>>> = {
  "read-only": EyeIcon,
  "ask-for-approval": LockIcon,
  "on-request": LockIcon,
  "approval-required": LockIcon,
  default: LockIcon,
  "accept-edits": PenLineIcon,
  "auto-accept-edits": PenLineIcon,
  acceptEdits: PenLineIcon,
  "workspace-write": PenLineIcon,
  "approve-for-me": ShieldCheckIcon,
  auto: ShieldCheckIcon,
  plan: ClipboardListIcon,
  "full-access": ShieldOffIcon,
  "danger-full-access": ShieldOffIcon,
  "native-full-access": ShieldOffIcon,
  bypassPermissions: ShieldOffIcon,
  "bypass-permissions": ShieldOffIcon,
  "dangerously-skip-permissions": ShieldOffIcon,
  never: ShieldOffIcon,
};

export function iconForPermissionMode(mode: string | undefined, elevated = false) {
  return (mode && KNOWN_ICON_BY_VALUE[mode]) || (elevated ? ShieldOffIcon : ShieldIcon);
}

// Provider modes that include a peer `plan` mode are modes, not just
// permission tiers (Codex keeps /plan separate from its permission presets).
export function modeSelectorTitle(choices: readonly { value: string }[]): string {
  return choices.some((choice) => choice.value === "plan") ? t("模式") : t("权限");
}

export function defaultModeSelectorLabel(choices: readonly { value: string }[]): string {
  return choices.some((choice) => choice.value === "plan") ? t("默认模式") : t("默认权限模式");
}

export function ComposerPermissionsSection({
  title,
  value,
  options,
  hint,
  notice,
  locked = false,
  onChange,
}: {
  title?: string;
  value: string;
  options: readonly PermissionOptionItem[];
  hint?: string;
  notice?: string;
  locked?: boolean;
  onChange: (value: string) => void;
}) {
  const [previewMode, setPreviewMode] = useState<string | null>(null);
  const shown = options.find((option) => option.value === (previewMode ?? value));
  const descriptionId = useId();
  const hintId = hint ? `${descriptionId}-hint` : undefined;

  if (locked) {
    const current = options.find((option) => option.value === value);
    return (
      <div data-composer-permissions="" data-permission-locked="" className="grid w-64 gap-1 px-2 py-1.5">
        <div className="flex items-center gap-1.5 text-sm font-medium">
          <LockIcon aria-hidden="true" className="size-3.5" />
          {current?.label ?? t("权限未记录")}
        </div>
        {hint && <p className="text-muted-foreground text-xs leading-4">{hint}</p>}
        {notice && <p className="text-warning-foreground text-xs leading-4">{notice}</p>}
      </div>
    );
  }

  return (
    <div data-composer-permissions="" className="grid w-72 gap-1.5 px-2 py-1.5">
      <div className="font-medium text-muted-foreground text-xs">{title ?? t("权限")}</div>
      {hint ? <p id={hintId} className="text-muted-foreground text-xs leading-4">{hint}</p> : null}
      {notice ? <p data-permission-restriction="" className="text-warning-foreground text-xs leading-4">{notice}</p> : null}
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
              data-elevated={option.elevated ? "" : undefined}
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
      {/* Every preview shares one grid cell so hovering never changes the menu height. */}
      <div className="grid min-w-0 grid-cols-1 items-start wrap-anywhere" aria-hidden="true">
        {options.map((option) => {
          const active = option === shown;
          return (
            <div
              key={option.value}
              data-permission-preview={active ? "" : undefined}
              className={cn(
                "col-start-1 row-start-1 grid gap-0.5",
                !active && "invisible",
              )}
            >
              <span
                className={
                  option.value === value
                    ? "text-foreground text-sm font-medium"
                    : "text-muted-foreground text-sm"
                }
              >
                {option.label}
              </span>
              <span className="min-h-8 text-muted-foreground text-xs leading-4">
                {option.description}
              </span>
            </div>
          );
        })}
        {!options.some((option) => option.value === value) && (
          <span
            data-permission-preview={shown ? undefined : ""}
            className={cn(
              "col-start-1 row-start-1 text-muted-foreground",
              value === "default" ? "text-sm" : "text-xs leading-4",
              shown && "invisible",
            )}
          >
            {value === "default" ? t("默认") : t("当前权限未记录，请选择权限。")}
          </span>
        )}
      </div>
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
  notice,
  locked = false,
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
  notice?: string;
  locked?: boolean;
  variant?: "context" | "picker-footer";
  className?: string;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const currentOption = options.find((option) => option.value === value);
  const SelectedIcon = locked ? LockIcon : iconForPermissionMode(value, currentOption?.elevated);
  const details = [hint, notice].filter(Boolean).join(" · ");
  const effectiveTooltip = disabled
    ? disabledTitle
    : tooltip ?? (details ? `${selectedLabel} · ${details}` : currentOption ? `${title}：${currentOption.label} — ${currentOption.description}` : title);
  const triggerTooltip =
    variant === "picker-footer" ? (locked ? hint : undefined) : effectiveTooltip;

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const trigger = (
    <MenuTrigger
      disabled={disabled}
      data-tooltip={triggerTooltip}
      data-tooltip-side="top"
      render={
        <button
          type="button"
          data-composer-permissions-trigger=""
          data-mode={value}
          data-locked={locked ? "" : undefined}
          aria-label={[title, selectedLabel !== title && selectedLabel, locked ? t("已锁定") : ""].filter(Boolean).join(" ")}
          className={cn(
            variant === "picker-footer"
              ? "ms-auto flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none enabled:hover:bg-foreground/[0.09] enabled:hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-foreground/[0.09] data-popup-open:text-foreground disabled:cursor-default disabled:opacity-50"
              : "composer-footer-pill composer-footer-permission inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors enabled:hover:bg-accent enabled:hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground disabled:opacity-50",
            className,
          )}
        />
      }
    >
      <SelectedIcon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="composer-footer-permission-current">{selectedLabel}</span>
      <ChevronUpIcon
        className={cn("size-3 shrink-0 transition-transform", variant === "context" && !open && "rotate-180")}
        aria-hidden="true"
      />
    </MenuTrigger>
  );

  return (
    <Menu open={open} onOpenChange={(next) => !disabled && setOpen(next)}>
      {trigger}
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
          notice={notice}
          locked={locked}
          onChange={(nextValue) => {
            onChange(nextValue);
            setOpen(false);
          }}
        />
      </MenuPopup>
    </Menu>
  );
}
