import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type Ref,
} from "react";

const PLACEMENT_KEYS = ["position", "top", "right", "bottom", "left", "transform"] as const;

type Placement = Pick<CSSProperties, (typeof PLACEMENT_KEYS)[number]>;

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return;
  if (typeof ref === "function") ref(value);
  else (ref as { current: T | null }).current = value;
}

function ClosingPositioner({ open, style, ...props }: ComponentProps<"div"> & { open: boolean }) {
  const [openPlacement, setOpenPlacement] = useState<Placement>({});
  if (open && style && PLACEMENT_KEYS.some((key) => style[key] !== openPlacement[key])) {
    const { position, top, right, bottom, left, transform } = style;
    setOpenPlacement({ position, top, right, bottom, left, transform });
  }
  return <div {...props} style={open ? style : { ...style, ...openPlacement }} />;
}

function TopLayerClosingPositioner({
  open,
  style,
  ref: externalRef,
  ...props
}: ComponentProps<"div"> & { open: boolean }) {
  const localRef = useRef<HTMLDivElement>(null);
  const [openPlacement, setOpenPlacement] = useState<Placement>({});
  if (open && style && PLACEMENT_KEYS.some((key) => style[key] !== openPlacement[key])) {
    const { position, top, right, bottom, left, transform } = style;
    setOpenPlacement({ position, top, right, bottom, left, transform });
  }

  const mergedRef = useCallback(
    (node: HTMLDivElement | null) => {
      localRef.current = node;
      assignRef(externalRef, node);
    },
    [externalRef],
  );

  useLayoutEffect(() => {
    const el = localRef.current as
      | (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void })
      | null;
    if (!el) return;
    if (open) {
      if (!el.matches(":popover-open")) el.showPopover?.();
      return () => {
        if (el.matches(":popover-open")) el.hidePopover?.();
      };
    }
    if (el.matches(":popover-open")) el.hidePopover?.();
  }, [open]);

  return (
    <div
      popover="manual"
      {...props}
      ref={mergedRef}
      style={open ? style : { ...style, ...openPlacement }}
    />
  );
}

export function renderClosingPositioner(props: ComponentProps<"div">, state: { open: boolean }) {
  return <ClosingPositioner {...props} open={state.open} />;
}

export function renderTopLayerClosingPositioner(props: ComponentProps<"div">, state: { open: boolean }) {
  return <TopLayerClosingPositioner {...props} open={state.open} />;
}
