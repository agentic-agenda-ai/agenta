import assert from "node:assert/strict";
import test from "node:test";
import {
  BOARD_DETAIL_MAX_WIDTH,
  BOARD_DETAIL_MIN_WIDTH,
  LIST_MAX_WIDTH,
  LIST_MIN_WIDTH,
  PANE_WIDTHS_STORAGE_KEY,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SPACE_LIST_MAX_WIDTH,
  SPACE_LIST_MIN_WIDTH,
  clampBoardDetailWidth,
  clampListWidth,
  clampSidebarWidth,
  clampSpaceListWidth,
  readPaneWidths,
  writePaneWidths,
} from "../src/lib/paneLayout.ts";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

test("pane width clamps enforce static bounds and preserve detail viewport margins", () => {
  assert.equal(clampSidebarWidth(40), SIDEBAR_MIN_WIDTH);
  assert.equal(clampSidebarWidth(900), SIDEBAR_MAX_WIDTH);
  assert.equal(clampSidebarWidth(320, 960, 380), 260);
  assert.equal(clampSidebarWidth(320, 500, 380), SIDEBAR_MIN_WIDTH);

  assert.equal(clampListWidth(100), LIST_MIN_WIDTH);
  assert.equal(clampListWidth(900), LIST_MAX_WIDTH);
  assert.equal(clampListWidth(520, 960, 222), 418);
  assert.equal(clampListWidth(520, 620, 222), LIST_MIN_WIDTH);

  assert.equal(clampBoardDetailWidth(100), BOARD_DETAIL_MIN_WIDTH);
  assert.equal(clampBoardDetailWidth(1200), BOARD_DETAIL_MAX_WIDTH);
  assert.equal(clampBoardDetailWidth(720, 1000, 222), 498);

  assert.equal(clampSpaceListWidth(80), SPACE_LIST_MIN_WIDTH);
  assert.equal(clampSpaceListWidth(900), SPACE_LIST_MAX_WIDTH);
  assert.equal(clampSpaceListWidth(480, 740), 420);
});

test("readPaneWidths validates stored values and writePaneWidths clears empty objects", () => {
  const invalid = memoryStorage({ [PANE_WIDTHS_STORAGE_KEY]: "{not-json" });
  assert.deepEqual(readPaneWidths(invalid), {});

  const arrayStore = memoryStorage({ [PANE_WIDTHS_STORAGE_KEY]: "[123]" });
  assert.deepEqual(readPaneWidths(arrayStore), {});

  const outOfRange = memoryStorage({
    [PANE_WIDTHS_STORAGE_KEY]: JSON.stringify({
      sidebar: 10,
      list: 9999,
      boardDetail: "bad",
      spaceList: 312.6,
    }),
  });
  assert.deepEqual(readPaneWidths(outOfRange), {
    sidebar: SIDEBAR_MIN_WIDTH,
    list: LIST_MAX_WIDTH,
    spaceList: 313,
  });

  const store = memoryStorage();
  writePaneWidths({ sidebar: 260, list: 420, spaceList: undefined }, store);
  assert.deepEqual(readPaneWidths(store), { sidebar: 260, list: 420 });

  writePaneWidths({}, store);
  assert.equal(store.getItem(PANE_WIDTHS_STORAGE_KEY), null);
});
