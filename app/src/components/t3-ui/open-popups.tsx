import { createContext, use, useEffect, useRef, type RefObject } from "react";

type PopupActionsRef = RefObject<{ close: () => void } | null>;

const openPopups = new Set<{ actionsRef: PopupActionsRef }>();
const PopupActionsContext = createContext<PopupActionsRef | null>(null);

export function closeOpenPopups(): void {
  for (const { actionsRef } of Array.from(openPopups)) actionsRef.current?.close();
}

export function usePopupActionsRef<Actions extends { close: () => void }>(
  actionsRef: RefObject<Actions | null> | undefined,
): RefObject<Actions | null> {
  const localActionsRef = useRef<Actions | null>(null);
  return actionsRef ?? localActionsRef;
}

export const PopupActionsProvider = PopupActionsContext;

export function OpenPopupRegistration(): null {
  const actionsRef = use(PopupActionsContext);
  useEffect(() => {
    if (!actionsRef) return;
    const entry = { actionsRef };
    openPopups.add(entry);
    return () => {
      openPopups.delete(entry);
    };
  }, [actionsRef]);
  return null;
}
