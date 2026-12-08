import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "./i18n";
import type { Workspace } from "../protocol";
import { useApp } from "../state";

export function useAddWorkspace() {
  const { connection, rpc, refresh, toast } = useApp();
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const [addingDirectory, setAddingDirectory] = useState(false);
  const [addedWorkspaces, setAddedWorkspaces] = useState<Workspace[]>([]);
  const canAddDirectory = Boolean(window.agenta?.pickDirectory && !window.agenta.remoteId);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const addWorkspace = useCallback(async (onAdded?: (workspace: Workspace) => void): Promise<Workspace | null> => {
    if (!canAddDirectory || connection !== "online" || inFlight.current) return null;
    inFlight.current = true;
    setAddingDirectory(true);
    let path: string | null | undefined;
    try {
      path = await window.agenta?.pickDirectory?.();
    } catch {
      if (mounted.current) toast(t("无法打开目录选择器"), "error");
      inFlight.current = false;
      if (mounted.current) setAddingDirectory(false);
      return null;
    }
    try {
      if (!path || !mounted.current) return null;
      const workspace = await rpc<Workspace>("workspace.add", { path, name: null });
      if (!mounted.current) return workspace;
      setAddedWorkspaces((current) =>
        current.some((entry) => entry.id === workspace.id) ? current : [...current, workspace],
      );
      onAdded?.(workspace);
      await refresh().catch(() => {});
      return workspace;
    } catch {
      return null;
    } finally {
      inFlight.current = false;
      if (mounted.current) setAddingDirectory(false);
    }
  }, [canAddDirectory, connection, refresh, rpc, toast]);

  const mergeWorkspaces = useCallback((registered: readonly Workspace[]): Workspace[] => {
    if (addedWorkspaces.length === 0) return [...registered];
    const seen = new Set(registered.map((entry) => entry.id));
    const extras = addedWorkspaces.filter((entry) => !seen.has(entry.id));
    return extras.length ? [...registered, ...extras] : [...registered];
  }, [addedWorkspaces]);

  return {
    canAddDirectory,
    addingDirectory,
    addWorkspace,
    mergeWorkspaces,
  };
}
