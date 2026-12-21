const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-diff-inspection-"));
app.setPath("userData", profile);

const lines = (...text) => text.join("\n");
const edit = (path, before, after) => lines(
  `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
  "@@ -1 +1 @@", `-${before}`, `+${after}`,
);
const added = (path, count) => lines(
  `diff --git a/${path} b/${path}`, "new file mode 100644",
  "--- /dev/null", `+++ b/${path}`, `@@ -0,0 +1,${count} @@`,
  ...Array.from({ length: count }, (_, n) => `+Added line ${n + 1}`),
);
const longLine = "context with long code " + "x".repeat(240);
const featurePath = "app/src/feature.ts";
const feature = lines(
  `diff --git a/${featurePath} b/${featurePath}`, "old mode 100644", "new mode 100755",
  `--- a/${featurePath}`, `+++ b/${featurePath}`,
  "@@ -4,3 +4,4 @@ first", " Start", "-Original old", "+Replacement", "+Extra addition", ` ${longLine}`,
  "@@ -40,22 +60,22 @@ middle", "-Old middle", "+New middle",
  ...Array.from({ length: 21 }, (_, n) => ` middle context ${n + 1}`),
  "@@ -110 +130 @@ last", "-Old end", "+New end",
);
const rename = "old-guides/Build.txt → docs/reference/build.md";
const copy = "samples/Example.md → docs/reference/template.md";
const patch = lines(
  edit("README.md", "before readme", "after readme"),
  feature,
  added("app/src/lib/helpers.ts", 26),
  "diff --git a/old-guides/Build.txt b/docs/reference/build.md",
  "similarity index 100%", "rename from old-guides/Build.txt", "rename to docs/reference/build.md",
  "diff --git a/samples/Example.md b/docs/reference/template.md",
  "similarity index 100%", "copy from samples/Example.md", "copy to docs/reference/template.md",
  "diff --git a/assets/logo.png b/assets/logo.png",
  "Binary files a/assets/logo.png and b/assets/logo.png differ",
  edit("same.txt", "first", "first block"),
  edit("same.txt", "second", "second block"),
  added("z-tail.ts", 60),
);

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const root = resolve(__dirname, "..");
  const outDir = join(profile, "renderer");
  await build({
    root, logLevel: "error", build: { outDir },
    plugins: [{
      name: "diff-inspection-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/conversationChanges.fixture.tsx"),
      },
    }],
  });
  const win = new BrowserWindow({
    show: false, width: 1024, height: 720, webPreferences: { backgroundThrottling: false },
  });
  const errors = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });

  try {
    await win.loadFile(join(outDir, "index.html"));
    const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    const until = async (fn, ...args) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (await page(fn, ...args)) return;
        await delay(15);
      }
      assert.fail(`Expected ${fn} ${JSON.stringify(args)}\n${errors.join("\n")}`);
    };
    const check = async (name, verify) => {
      await verify();
      process.stdout.write(`PASS ${name}\n`);
    };
    const click = (selector, text) => until((selector, text) => {
      const target = [...document.querySelectorAll(selector)].find((node) =>
        node.getClientRects().length && (text == null || node.textContent.trim() === text));
      if (!target) return false;
      target.click();
      return true;
    }, selector, text);
    const fill = (selector, value) => until((selector, value) => {
      const input = document.querySelector(selector);
      if (!input) return false;
      const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }, selector, value);
    const key = (name, { target, ...modifiers } = {}) => page((name, target, modifiers) => {
      if (target) document.querySelector(target).focus({ preventScroll: true });
      return !document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
        key: name, bubbles: true, cancelable: true, ...modifiers,
      }));
    }, name, target, modifiers);
    const text = (selector) => page((selector) => document.querySelector(selector)?.textContent.trim(), selector);
    const waitText = (selector, expected) => until((selector, expected) =>
      document.querySelector(selector)?.textContent.includes(expected), selector, expected);
    const attr = (selector, name) => page((selector, name) => document.querySelector(selector)?.getAttribute(name), selector, name);
    const focusTitle = () => page(() => document.activeElement.dataset.tooltip);
    const file = (path) => `.diff-file:has(.diff-file-header[data-tooltip="${path}"])`;
    const gutter = (path, side, line) => `${file(path)} [data-side="${side}"][aria-label^="${path}:${line} ·"]`;
    const feedbackInput = ".diff-review-feedback textarea";
    const waitFeedback = (location, comment) => until((location, comment) => {
      const form = document.querySelector(".diff-review-feedback");
      return form?.querySelector("code").textContent === location && form.querySelector("textarea").value === comment;
    }, location, comment);
    const treeItem = (title) => `[role=treeitem][data-tooltip="${title}"]`;
    const search = ".diff-file-search input";
    const featureFile = file(featurePath);
    const expand = (path) => `${file(path)} .diff-file-header`;
    const listButton = '[aria-keyshortcuts="/"]';
    const split = 'button[aria-label="Side-by-side diff"]';
    const wrap = 'button[aria-label="Wrap diff lines"]';
    const refresh = () => click(".conversation-changes-refresh");
    const scroll = () => page(() => document.querySelector(".diff-view").scrollTop);
    const setScroll = (top) => page((top) => { document.querySelector(".diff-view").scrollTop = top; }, top);
    const showFileCount = (expected) => until((expected) =>
      document.querySelectorAll(".diff-file").length === expected, expected);

    await until(() => Boolean(window.diffFixture));
    await page((patch, alternate) => {
      const { fixture, mount } = window.diffFixture;
      fixture.patches.set("first:uncommitted", patch);
      fixture.patches.set("second:uncommitted", patch);
      fixture.patches.set("first:base:main", alternate);
      mount(true);
    }, patch, edit("README.md", "base readme", "comparison readme"));
    await showFileCount(9);

    await check("local / shortcut opens and focuses file search", async () => {
      assert.equal(await key("/", { target: ".diff-view" }), true);
      await until((search) => document.activeElement.matches(search), search);
      assert.equal(await attr(listButton, "aria-expanded"), "true");
    });

    await check("tree compacts directory chains and reports descendant counts", async () => {
      assert.equal(await text(`${treeItem("app/src")} .diff-file-path`), "app/src");
      assert.equal(await attr(treeItem("app/src/lib"), "aria-level"), "2");
      assert.match(await text(treeItem("app/src")), /2 files/);
      assert.equal(await text(`${treeItem("app/src")} .diff-stat-add`), "+30");
      assert.equal(await text(`${treeItem("app/src")} .diff-stat-del`), "-3");
    });

    await check("folder fold removes descendants and keeps their file diffs available", async () => {
      await click(treeItem("app/src"));
      await until((item) => !document.querySelector(item), treeItem(featurePath));
      assert.equal(await attr(treeItem("app/src"), "aria-expanded"), "false");
      assert.equal(await attr(expand(featurePath), "aria-expanded"), "true");
      await click(treeItem("app/src"));
      await until((item) => Boolean(document.querySelector(item)), treeItem(featurePath));
    });

    await check("bulk folder folds leave whole-file fold choices intact", async () => {
      await click(expand("README.md"));
      await click(".diff-fold-folders", "Collapse folders");
      await until(() => [...document.querySelectorAll("[role=treeitem][aria-expanded]")].every(
        (node) => node.getAttribute("aria-expanded") === "false"));
      assert.equal(await attr(expand("README.md"), "aria-expanded"), "false");
      await click(".diff-fold-folders", "Expand folders");
      await until((item) => Boolean(document.querySelector(item)), treeItem("app/src/lib/helpers.ts"));
    });

    await check("arrow, Home, and End navigation works with a single tree tab stop", async () => {
      await key("ArrowDown", { target: search });
      assert.equal(await focusTitle(), "app/src");
      await key("ArrowRight");
      assert.equal(await focusTitle(), "app/src/lib");
      await key("ArrowRight");
      assert.equal(await focusTitle(), "app/src/lib/helpers.ts");
      await key("ArrowLeft");
      assert.equal(await focusTitle(), "app/src/lib");
      await key("ArrowLeft");
      assert.equal(await attr(treeItem("app/src/lib"), "aria-expanded"), "false");
      await key("ArrowRight");
      assert.equal(await attr(treeItem("app/src/lib"), "aria-expanded"), "true");
      await key("End");
      assert.equal(await focusTitle(), "z-tail.ts");
      await key("ArrowUp");
      assert.equal(await focusTitle(), "same.txt");
      await key("Home");
      assert.equal(await focusTitle(), "app/src");
      assert.equal(await page(() => document.querySelectorAll('[role=treeitem][tabindex="0"]').length), 1);
    });

    await check("case-insensitive full-path search reaches files in folded folders", async () => {
      await click(treeItem("app/src"));
      await fill(search, "  APP/SRC/FEAT ");
      await waitText(".diff-file-match-count", "1 of 9 files");
      assert.equal(await attr(treeItem(featurePath), "aria-selected"), "false");
      await key("Escape", { target: search });
      await until((item) => !document.querySelector(item), treeItem(featurePath));
      assert.equal(await attr(treeItem("app/src"), "aria-expanded"), "false");
      await click(treeItem("app/src"));
    });

    await check("search matches old rename and copy paths", async () => {
      await fill(search, "OLD-GUIDES/build");
      await until((item) => Boolean(document.querySelector(item)), treeItem(rename));
      await fill(search, "samples/example");
      await until((item) => Boolean(document.querySelector(item)), treeItem(copy));
    });

    await check("empty results and Escape clear the query and restore trigger focus", async () => {
      await fill(search, "missing.ts");
      await waitText(".diff-file-match-count", "0 of 9 files");
      assert.equal(await text(".diff-file-search-empty"), "No matching files");
      await key("Enter", { target: search });
      assert.equal(await page(() => Boolean(document.querySelector(".diff-file[data-current]"))), false);
      await key("Escape");
      await until((search) => document.querySelector(search).value === "", search);
      await key("Escape");
      await until((listButton) => document.activeElement.matches(listButton), listButton);
    });

    await check("search Enter reveals the correct file locally and can reveal it again", async () => {
      await page(() => { document.querySelector("#diff-outer").scrollTop = 43; });
      await key("/", { target: ".diff-view" });
      await click(expand(featurePath));
      await fill(search, "feature.ts");
      await waitText(".diff-file-match-count", "1 of 9 files");
      assert.equal(await key("Enter", { target: search }), true);
      const geometry = () => page((file) => {
        const section = document.querySelector(file);
        const view = document.querySelector(".diff-view");
        return { open: section.hasAttribute("data-open"), top: view.scrollTop, offset: section.offsetTop };
      }, featureFile);
      await until((file) => {
        const section = document.querySelector(file);
        const view = document.querySelector(".diff-view");
        return section.hasAttribute("data-open") && Math.abs(view.scrollTop - section.offsetTop) < 2;
      }, featureFile).catch(async (error) => {
        throw new Error(`${error.message}\n${JSON.stringify(await geometry())}`);
      });
      assert.equal(await attr(treeItem(featurePath), "aria-selected"), "true");
      assert.equal(await page(() => document.querySelector("#diff-outer").scrollTop), 43);
      await setScroll(0);
      await key("ArrowDown", { target: search });
      assert.equal(await focusTitle(), featurePath);
      await key("Enter");
      await until(() => document.querySelector(".diff-view").scrollTop > 0);
    });

    await check("copied, binary and mode-change metadata appear alongside file contents", async () => {
      assert.equal(await text(`${file(copy)} .diff-file-status`), "Copied");
      assert.match(await text(`${file(copy)} .diff-file-notices`), /copied/i);
      assert.match(await text(`${file("assets/logo.png")} .diff-file-notices`), /binary/i);
      assert.match(await text(`${featureFile} .diff-file-notices`), /100644 → 100755/);
    });

    await check("hunk picker reports per-hunk counts and lands beneath the sticky header", async () => {
      assert.equal(await text(`${featureFile} .diff-hunk-picker option:disabled`), "3 hunks");
      assert.deepEqual(await page((file) =>
        [...document.querySelectorAll(`${file} .diff-hunk .diff-file-stats`)].map((node) => node.textContent), featureFile),
      ["+2-1", "+1-1", "+1-1"]);
      await page((selector) => {
        const select = document.querySelector(selector);
        select.selectedIndex = 2;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }, `${featureFile} .diff-hunk-picker`);
      await until((file) => {
        const hunk = document.querySelectorAll(`${file} .diff-hunk`)[1].getBoundingClientRect();
        const header = document.querySelector(`${file} .diff-file-heading`).getBoundingClientRect();
        return Math.abs(hunk.top - header.bottom) < 2;
      }, featureFile);
    });

    await check("split view aligns edits and preserves each side's gutter numbers", async () => {
      await click(split);
      const rows = await page((file) => [...document.querySelectorAll(`${file} .diff-split-row`)].slice(0, 4)
        .map((row) => [...row.children].map((cell) => [
          cell.querySelector(".diff-review-line-number")?.textContent ?? null,
          cell.querySelector("code")?.textContent ?? null,
        ])), featureFile);
      assert.deepEqual(rows, [
        [["4", "Start"], ["4", "Start"]],
        [["5", "Original old"], ["5", "Replacement"]],
        [[null, null], ["6", "Extra addition"]],
        [["6", longLine], ["7", longLine]],
      ]);
    });

    await check("wrap fits long split rows without removing line numbers", async () => {
      const metrics = () => page((file, longLine) => {
        const body = document.querySelector(`${file} .diff-file-body`);
        const long = [...body.querySelectorAll("code")].find((code) => code.textContent === longLine);
        return { width: body.clientWidth, scrollWidth: body.scrollWidth, lineHeight: long.getBoundingClientRect().height };
      }, featureFile, longLine);
      const nowrap = await metrics();
      assert.ok(nowrap.scrollWidth > nowrap.width);
      await click(wrap);
      const wrapped = await metrics();
      assert.ok(wrapped.scrollWidth <= wrapped.width + 1, JSON.stringify(wrapped));
      assert.ok(wrapped.lineHeight > nowrap.lineHeight);
      assert.equal(await attr(wrap, "aria-pressed"), "true");
    });

    await check("same-source refresh keeps the immutable draft and original side range", async () => {
      const start = gutter(featurePath, "old", 4);
      await click(start);
      await key("ArrowDown", { target: start, shiftKey: true });
      await key("ArrowDown", { target: start, shiftKey: true });
      await fill(".diff-review-feedback textarea", "  Keep this explanation  ");
      assert.equal(await key("/", { target: ".diff-review-feedback textarea" }), false);
      assert.match(await text(".diff-review-feedback label code"), /:4–6 · Before/);
      await page((newPatch) => {
        const { fixture } = window.diffFixture;
        fixture.patches.set("first:uncommitted", newPatch);
        fixture.hold = true;
      }, patch.replace("-Original old", "-Latest old line"));
      await refresh();
      await until(() => Boolean(window.diffFixture.fixture.release));
      await until(() => !document.querySelector(".diff-review-line-number"));
      await page(() => window.diffFixture.fixture.release());
      await until(() => document.querySelector(".diff-review-feedback textarea")?.value === "  Keep this explanation  ");
      await click(split); // The original selection also survives switching back to unified.
      assert.match(await text(".diff-review-feedback label code"), /:4–6 · Before/);
      assert.equal(await key("Enter", { target: ".diff-review-feedback textarea", ctrlKey: true }), true);
      await until(() => window.diffFixture.fixture.reviews.length === 1);
      assert.deepEqual(await page(() => window.diffFixture.fixture.reviews[0]), {
        path: featurePath, side: "old", startLine: 4, endLine: 6,
        snippet: lines(" Start", "-Original old", "+Replacement", "+Extra addition", ` ${longLine}`),
        comment: "Keep this explanation",
      });
      await waitText(featureFile, "Latest old line");
      await click(split);
    });

    await check("switching files keeps each feedback draft with its original range and snippet", async () => {
      const helperPath = "app/src/lib/helpers.ts";
      const featureLine = gutter(featurePath, "new", 5);
      const helperLine = gutter(helperPath, "new", 5);
      const before = await page(() => window.diffFixture.fixture.reviews.length);
      await click(featureLine);
      await fill(feedbackInput, "Explain both additions");
      await key("ArrowDown", { target: featureLine, shiftKey: true });
      await waitFeedback(`${featurePath}:5–6 · After`, "Explain both additions");
      await click(helperLine);
      await waitFeedback(`${helperPath}:5 · After`, "");
      assert.equal(await page(() => document.querySelector('.diff-review-feedback [type="submit"]').disabled), true);
      await fill(feedbackInput, "Check the helper");
      await click(featureLine);
      await waitFeedback(`${featurePath}:5–6 · After`, "Explain both additions");
      await click(helperLine);
      await waitFeedback(`${helperPath}:5 · After`, "Check the helper");
      await key("Enter", { target: feedbackInput, metaKey: true });
      await waitFeedback(`${featurePath}:5–6 · After`, "Explain both additions");
      await click('.diff-review-feedback [type="submit"]');
      await until(() => !document.querySelector(".diff-review-feedback"));
      assert.deepEqual(await page((before) => window.diffFixture.fixture.reviews.slice(before), before), [
        { path: helperPath, side: "new", startLine: 5, endLine: 5, snippet: "+Added line 5", comment: "Check the helper" },
        { path: featurePath, side: "new", startLine: 5, endLine: 6,
          snippet: lines("+Replacement", "+Extra addition"), comment: "Explain both additions" },
      ]);
    });

    await check("line and side switches isolate drafts and Escape discards only the active one", async () => {
      const old = gutter(featurePath, "old", 4);
      const current = gutter(featurePath, "new", 4);
      await click(old);
      await fill(feedbackInput, "Before only");
      await click(current);
      await waitFeedback(`${featurePath}:4 · After`, "");
      await fill(feedbackInput, "After only");
      await click(gutter(featurePath, "new", 5));
      await waitFeedback(`${featurePath}:5 · After`, "");
      await click(current);
      await waitFeedback(`${featurePath}:4 · After`, "After only");
      await key("Escape", { target: feedbackInput });
      await waitFeedback(`${featurePath}:4 · Before`, "Before only");
      await click(current);
      await waitFeedback(`${featurePath}:4 · After`, "");
      await click(old);
      await waitFeedback(`${featurePath}:4 · Before`, "Before only");
      await click('.diff-review-feedback [type="button"]');
      await until(() => !document.querySelector(".diff-review-feedback"));
    });

    await check("sources have independent file choices, layout, and navigator state", async () => {
      await key("Escape", { target: search }); // Clear the earlier filename query.
      await click(treeItem("app/src/lib"));
      await click(".conversation-changes-shortcut", "Compare main");
      await waitText(".diff-file", "comparison readme");
      assert.equal(await attr(expand("README.md"), "aria-expanded"), "true");
      assert.equal(await attr(split, "aria-pressed"), "false");
      assert.equal(await attr(wrap, "aria-pressed"), "false");
      assert.equal(await attr(listButton, "aria-expanded"), "false");
      await click(listButton);
      await waitText(treeItem("README.md"), "README.md");
      await click(".conversation-changes-shortcut", "Uncommitted");
      await showFileCount(9);
      assert.equal(await attr(expand("README.md"), "aria-expanded"), "false");
      assert.equal(await attr(treeItem("app/src/lib"), "aria-expanded"), "false");
      assert.equal(await attr(treeItem(featurePath), "aria-selected"), "true");
      assert.equal(await attr(split, "aria-pressed"), "true");
      assert.equal(await attr(wrap, "aria-pressed"), "true");
    });

    await check("session scopes stay independent even with identical paths and source", async () => {
      await page(() => window.diffFixture.session("second"));
      await showFileCount(9);
      assert.equal(await attr(split, "aria-pressed"), "false");
      assert.equal(await attr(expand("README.md"), "aria-expanded"), "true");
      assert.equal(await attr(listButton, "aria-expanded"), "false");
      await page(() => window.diffFixture.session("first"));
      await until(() => document.querySelector('button[aria-label="Side-by-side diff"]')?.getAttribute("aria-pressed") === "true");
    });

    await check("refresh restores a hidden tab to its file after an earlier file is inserted", async () => {
      const offset = 87;
      const anchorTop = () => page((file) => document.querySelector(file).offsetTop, featureFile);
      const oldTop = await anchorTop();
      await setScroll(oldTop + offset);
      await delay(50); // Let Chromium dispatch the scroll event before hiding the pane.
      await page((newPatch) => {
        const { fixture, show } = window.diffFixture;
        fixture.patches.set("first:uncommitted", newPatch);
        document.querySelector(".conversation-changes-refresh").click();
        show(false);
      }, lines(added("insertion.md", 18), patch));
      await showFileCount(10);
      await page(() => window.diffFixture.show(true));
      await until((file, offset) => Math.abs(document.querySelector(".diff-view").scrollTop
        - document.querySelector(file).offsetTop - offset) < 2, featureFile, offset);
      assert.ok(await anchorTop() > oldTop);
    });

    await check("reopening the same source restores the view and scroll position", async () => {
      const top = await scroll();
      assert.ok(top > 0);
      await page(() => window.diffFixture.mount(false));
      await showFileCount(0);
      await page(() => window.diffFixture.mount(true));
      await showFileCount(10);
      assert.ok(Math.abs(await scroll() - top) < 2);
      assert.equal(await attr(wrap, "aria-pressed"), "true");
      assert.equal(await attr(treeItem("app/src/lib"), "aria-expanded"), "false");
    });

    await check("repeated file blocks fold independently after refresh", async () => {
      const duplicateHeaders = `${file("same.txt")} .diff-file-header`;
      await page((selector) => document.querySelectorAll(selector)[1].click(), duplicateHeaders);
      await until((selector) => document.querySelectorAll(selector)[1].getAttribute("aria-expanded") === "false", duplicateHeaders);
      await page((patch) => window.diffFixture.fixture.patches.set("first:uncommitted", patch), patch);
      await refresh();
      await showFileCount(9);
      assert.deepEqual(await page((selector) => [...document.querySelectorAll(selector)]
        .map((button) => button.getAttribute("aria-expanded")), duplicateHeaders), ["true", "false"]);
    });

    await check("shorter patches clamp saved scroll and read-only split displays static gutters", async () => {
      await setScroll(100_000);
      await delay(50);
      await page((patch) => {
        window.diffFixture.fixture.patches.set("first:uncommitted", patch);
        window.diffFixture.setReadOnly(true);
      }, edit(featurePath, "small", "replacement"));
      await refresh();
      await showFileCount(1);
      assert.equal(await scroll(), 0);
      assert.equal(await page(() => document.querySelectorAll(".diff-review-line-number").length), 0);
      assert.equal(await page(() => document.querySelector(".diff-split-side .diff-review-gutter").textContent), "1");
    });
    assert.deepEqual(errors, []);
  } finally {
    win.destroy();
  }
}

// Related upstream regression cases at 797fc4471c1cffa7e78329e5451d072d374ff737:
// apps/web/src/components/diffs/{useCodeViewScrollRestore.test.ts,useCodeViewFileReveal.test.ts,
// StyledDiffCodeView.browser.test.tsx,AnnotatableCodeView.browser.test.tsx}.
app.whenReady().then(run).then(
  () => { rmSync(profile, { recursive: true, force: true }); app.exit(0); },
  (error) => { console.error(error); rmSync(profile, { recursive: true, force: true }); app.exit(1); },
);
