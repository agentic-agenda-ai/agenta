export const PANE_WIDTHS_STORAGE_KEY = "agenta.pane-widths";

export const SIDEBAR_DEFAULT_WIDTH = 222;
export const SIDEBAR_MIN_WIDTH = 168;
export const SIDEBAR_MAX_WIDTH = 360;

export const LIST_DEFAULT_WIDTH = 380;
export const LIST_MIN_WIDTH = 220;
export const LIST_MAX_WIDTH = 560;

export const BOARD_DETAIL_DEFAULT_WIDTH = 440;
export const BOARD_DETAIL_MIN_WIDTH = 320;
export const BOARD_DETAIL_MAX_WIDTH = 760;

export const SPACE_LIST_DEFAULT_WIDTH = 300;
export const SPACE_LIST_MIN_WIDTH = 200;
export const SPACE_LIST_MAX_WIDTH = 520;

export const MIN_DETAIL_WIDTH = 320;
export const MIN_BOARD_WIDTH = 280;

export type PaneWidths = {
  sidebar?: number;
  list?: number;
  boardDetail?: number;
  spaceList?: number;
};

function clampRange(value: number, min: number, max: number): number {
  const safeMax = Math.max(min, max);
  return Math.min(safeMax, Math.max(min, Math.round(value)));
}

export function clampSidebarWidth(width: number, containerWidth?: number, activeListWidth = 0): number {
  const max =
    typeof containerWidth === "number" && Number.isFinite(containerWidth) && containerWidth > 0
      ? Math.min(SIDEBAR_MAX_WIDTH, Math.floor(containerWidth - activeListWidth - MIN_DETAIL_WIDTH))
      : SIDEBAR_MAX_WIDTH;
  return clampRange(width, SIDEBAR_MIN_WIDTH, max);
}

export function clampListWidth(
  width: number,
  containerWidth?: number,
  activeSidebarWidth = SIDEBAR_DEFAULT_WIDTH,
): number {
  const max =
    typeof containerWidth === "number" && Number.isFinite(containerWidth) && containerWidth > 0
      ? Math.min(LIST_MAX_WIDTH, Math.floor(containerWidth - activeSidebarWidth - MIN_DETAIL_WIDTH))
      : LIST_MAX_WIDTH;
  return clampRange(width, LIST_MIN_WIDTH, max);
}

export function clampBoardDetailWidth(
  width: number,
  containerWidth?: number,
  activeSidebarWidth = SIDEBAR_DEFAULT_WIDTH,
): number {
  const max =
    typeof containerWidth === "number" && Number.isFinite(containerWidth) && containerWidth > 0
      ? Math.min(BOARD_DETAIL_MAX_WIDTH, Math.floor(containerWidth - activeSidebarWidth - MIN_BOARD_WIDTH))
      : BOARD_DETAIL_MAX_WIDTH;
  return clampRange(width, BOARD_DETAIL_MIN_WIDTH, max);
}

export function clampSpaceListWidth(width: number, containerWidth?: number): number {
  const max =
    typeof containerWidth === "number" && Number.isFinite(containerWidth) && containerWidth > 0
      ? Math.min(SPACE_LIST_MAX_WIDTH, Math.floor(containerWidth - MIN_DETAIL_WIDTH))
      : SPACE_LIST_MAX_WIDTH;
  return clampRange(width, SPACE_LIST_MIN_WIDTH, max);
}

function defaultStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined {
  return typeof localStorage !== "undefined" ? localStorage : undefined;
}

export function readPaneWidths(storage: Pick<Storage, "getItem"> | undefined = defaultStorage()): PaneWidths {
  if (!storage) return {};
  try {
    const raw = storage.getItem(PANE_WIDTHS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const data = parsed as Record<string, unknown>;
    const result: PaneWidths = {};
    if (typeof data.sidebar === "number" && Number.isFinite(data.sidebar)) {
      result.sidebar = clampRange(data.sidebar, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
    }
    if (typeof data.list === "number" && Number.isFinite(data.list)) {
      result.list = clampRange(data.list, LIST_MIN_WIDTH, LIST_MAX_WIDTH);
    }
    if (typeof data.boardDetail === "number" && Number.isFinite(data.boardDetail)) {
      result.boardDetail = clampRange(data.boardDetail, BOARD_DETAIL_MIN_WIDTH, BOARD_DETAIL_MAX_WIDTH);
    }
    if (typeof data.spaceList === "number" && Number.isFinite(data.spaceList)) {
      result.spaceList = clampRange(data.spaceList, SPACE_LIST_MIN_WIDTH, SPACE_LIST_MAX_WIDTH);
    }
    return result;
  } catch {
    return {};
  }
}

export function writePaneWidths(
  widths: PaneWidths,
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined = defaultStorage(),
): void {
  if (!storage) return;
  const cleaned: PaneWidths = {};
  if (typeof widths.sidebar === "number" && Number.isFinite(widths.sidebar)) {
    cleaned.sidebar = clampRange(widths.sidebar, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
  }
  if (typeof widths.list === "number" && Number.isFinite(widths.list)) {
    cleaned.list = clampRange(widths.list, LIST_MIN_WIDTH, LIST_MAX_WIDTH);
  }
  if (typeof widths.boardDetail === "number" && Number.isFinite(widths.boardDetail)) {
    cleaned.boardDetail = clampRange(widths.boardDetail, BOARD_DETAIL_MIN_WIDTH, BOARD_DETAIL_MAX_WIDTH);
  }
  if (typeof widths.spaceList === "number" && Number.isFinite(widths.spaceList)) {
    cleaned.spaceList = clampRange(widths.spaceList, SPACE_LIST_MIN_WIDTH, SPACE_LIST_MAX_WIDTH);
  }
  try {
    if (Object.keys(cleaned).length === 0) {
      storage.removeItem(PANE_WIDTHS_STORAGE_KEY);
    } else {
      storage.setItem(PANE_WIDTHS_STORAGE_KEY, JSON.stringify(cleaned));
    }
  } catch {
    // Keep resized widths for this session when storage is unavailable.
  }
}
