import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import type { ComponentType, SVGProps } from "react";
import { cn } from "../../lib/cn";

export type ComposerControlSize = "sm" | "xs";

export function composerControlClassName(size: ComposerControlSize, className?: string) {
  return cn(
    "relative inline-flex shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-(--control-radius) border border-transparent text-sm outline-none hover:bg-accent data-pressed:bg-accent data-popup-open:bg-accent data-popup-open:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
    size === "xs"
      ? "h-6 gap-1 px-1.5 font-normal text-foreground/75 text-xs hover:text-foreground [&_svg:not([class*='size-'])]:size-3.5"
      : "h-7 gap-1.5 px-2 font-medium text-foreground/85 text-xs hover:text-foreground [&_svg:not([class*='size-'])]:size-4",
    "aria-pressed:bg-accent aria-pressed:text-foreground",
    className,
  );
}

export function ComposerControl({
  className,
  size = "sm",
  render,
  ...props
}: useRender.ComponentProps<"button"> & { size?: ComposerControlSize }) {
  const defaultProps = {
    className: composerControlClassName(size, className),
    type: render ? undefined : ("button" as const),
  };
  return useRender({
    defaultTagName: "button",
    props: mergeProps<"button">(defaultProps, props),
    render,
  });
}

export function ComposerControlIcon({
  icon: Icon,
  className,
  size = "sm",
}: {
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  className?: string | undefined;
  size?: ComposerControlSize;
}) {
  return (
    <Icon
      aria-hidden="true"
      className={cn("shrink-0", size === "xs" ? "size-3" : "size-3.5", className)}
    />
  );
}
