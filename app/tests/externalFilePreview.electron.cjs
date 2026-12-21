// Targeted regression for external read-only file preview and file tabs:
// real Electron renderer, real ConversationArtifactWorkspace/ExternalFilePreview/Markdown.
const assert = require("node:assert/strict");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-external-file-preview-"));
app.setPath("userData", profile);

const SESSION_ID = "external-file-session";
const SKILL_PATH = "/Users/test/.agents/skills/demo/SKILL.md";
const SCRIPT_PATH = "/Users/test/.agents/skills/demo/scripts/verify_dataset.py";
const DIAGRAM_PATH = "/Users/test/.agents/skills/demo/diagram.png";
const HTML_PATH = "/Users/test/docs/report.html";
const PIC_PATH = "/Users/test/assets/pic.png";
const BIN_PATH = "/Users/test/archive.bin";
const AT = "2026-12-18T08:00:00Z";
const VISIBLE_PREVIEW = ".conversation-reader-page:not([hidden]) .conversation-artifact-preview[data-external-file]";
const SKILL_MARKDOWN = [
  "# Demo Skill",
  "",
  "[Verify script](./scripts/verify_dataset.py)",
  "",
  "![Diagram](./diagram.png)",
  "",
  "![Remote](https://example.com/remote.png)",
  "",
].join("\n");
const SCRIPT_CONTENT = "line one\nline two\nline three\n";
const HTML_CONTENT = "<!doctype html>\n<html><body><h1>External HTML source</h1><script>window.__externalHtmlExecuted = true</script></body></html>\n";

const externalFile = (path, displayPath, format, extra = {}) => ({
  path,
  displayPath,
  title: path.split("/").at(-1),
  format,
  updatedAt: AT,
  ...extra,
});

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const outDir = join(profile, "renderer");
  await build({
    root: resolve(__dirname, ".."),
    logLevel: "error",
    build: { outDir, emptyOutDir: true },
    plugins: [{
      name: "external-file-preview-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/fixtures/external-file-preview/entry.tsx"),
      },
    }],
  });

  const win = new BrowserWindow({
    show: false,
    useContentSize: true,
    width: 1200,
    height: 860,
    webPreferences: { backgroundThrottling: false },
  });
  const errors = [];
  const httpRequests = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });
  win.webContents.session.webRequest.onBeforeRequest(({ url }, reply) => {
    if (!/^https?:/i.test(url)) {
      reply({});
      return;
    }
    httpRequests.push(url);
    reply({ cancel: true });
  });

  const page = async (fn, ...args) => {
    const result = await win.webContents.executeJavaScript("(async () => {" +
      "try { return { value: await (" + fn + ")(..." + JSON.stringify(args) + ") }; }" +
      "catch (error) { return { error: error.stack || String(error) }; }" +
      "})()");
    if (result.error) assert.fail(result.error);
    return result.value;
  };
  const until = async (fn, ...args) => {
    for (let attempt = 0; attempt < 240; attempt += 1) {
      if (await page(fn, ...args)) return;
      await delay(25);
    }
    const body = await page(() => document.body.innerText).catch(() => "");
    assert.fail("Timed out waiting for " + fn + " " + JSON.stringify(args) + "\n" + body + "\n" + errors.join("\n"));
  };
  const click = (selector, label) => page((selector, label) => {
    const matches = [...document.querySelectorAll(selector)].filter((entry) => entry.getClientRects().length > 0);
    const node = matches.find((entry) => !label || (entry.textContent || entry.getAttribute("aria-label") || "").includes(label));
    if (!node) throw new Error("Missing click target: " + selector + " " + (label || ""));
    node.click();
  }, selector, label);
  const calls = (method) => page((method) => window.externalFileFixture.calls
    .filter((call) => call.method === method)
    .map((call) => call.params), method);
  const check = async (name, verify) => {
    await verify();
    console.log("PASS " + name);
  };

  try {
    await win.loadFile(join(outDir, "index.html"), {
      query: { port: "59999", token: "fixture-rpc-token" },
    });
    await until(() => Boolean(window.externalFileFixture) &&
      Boolean(document.querySelector("#fixture-root .conversation-workspace")) &&
      Boolean(document.querySelector(".fixture-chat-panel .conversation-file-link")));

    const pngData = await page(() => window.externalFileFixture.pngData);
    await page(({ SKILL_PATH, SCRIPT_PATH, DIAGRAM_PATH, HTML_PATH, PIC_PATH, pngData, SKILL_MARKDOWN, SCRIPT_CONTENT, HTML_CONTENT }) => {
      const fixture = window.externalFileFixture;
      fixture.setPreview(SKILL_PATH, { content: SKILL_MARKDOWN, truncated: false });
      fixture.setPreview(SCRIPT_PATH, { content: SCRIPT_CONTENT, truncated: false });
      fixture.setPreview(DIAGRAM_PATH, { content: pngData, truncated: false });
      fixture.setPreview(HTML_PATH, { content: HTML_CONTENT, truncated: false });
      fixture.setPreview(PIC_PATH, { content: pngData, truncated: false });
    }, { SKILL_PATH, SCRIPT_PATH, DIAGRAM_PATH, HTML_PATH, PIC_PATH, pngData, SKILL_MARKDOWN, SCRIPT_CONTENT, HTML_CONTENT });

    await check("external Markdown preview renders path, badge, links and never streams local images", async () => {
      await page((file) => {
        window.externalFileFixture.reset();
        window.externalFileFixture.openFileTab(file);
      }, externalFile(SKILL_PATH, "~/.agents/skills/demo/SKILL.md", "markdown"));
      await until((selector) => document.querySelector(selector)?.innerText.includes("Demo Skill"), VISIBLE_PREVIEW);
      const info = await page((selector) => {
        const preview = document.querySelector(selector);
        const rect = preview.getBoundingClientRect();
        const badge = preview.querySelector(".conversation-artifact-external-badge");
        const pathButton = preview.querySelector(".conversation-artifact-meta button[aria-label='复制路径']");
        return {
          badge: badge?.textContent,
          badgeVisible: Boolean(badge?.getClientRects().length),
          path: pathButton?.querySelector(".conversation-artifact-path-text")?.textContent,
          ariaLabel: preview.getAttribute("aria-label"),
          previewWidth: rect.width,
          previewHeight: rect.height,
          localImageButtons: [...preview.querySelectorAll(".md button")]
            .map((button) => button.textContent || "")
            .filter((text) => text.includes("打开文件")),
          artifactImageUrls: [...preview.querySelectorAll("img")].map((img) => img.getAttribute("src") || ""),
          hasMarkdownLink: [...preview.querySelectorAll(".md .conversation-file-link")]
            .some((node) => (node.textContent || "").includes("Verify script")),
          previewCount: document.querySelectorAll(selector).length,
        };
      }, VISIBLE_PREVIEW);
      assert.equal(info.badge, "外部文件");
      assert.equal(info.badgeVisible, true);
      assert.equal(info.path, "~/.agents/skills/demo/SKILL.md");
      assert.equal(info.ariaLabel, "SKILL.md");
      assert.ok(info.previewWidth > 400 && info.previewHeight > 200, JSON.stringify(info));
      assert.ok(info.localImageButtons.some((text) => text.includes("Diagram")), JSON.stringify(info.localImageButtons));
      assert.deepEqual(info.artifactImageUrls.filter((url) => url.includes("/artifacts/")), []);
      assert.equal(info.hasMarkdownLink, true);
      assert.equal(info.previewCount, 1);
      assert.deepEqual(await calls("file.preview"), [{ path: SKILL_PATH }]);
      assert.deepEqual(await calls("session.artifactPreview"), []);
      assert.deepEqual(await calls("session.artifactLocation"), []);
      assert.deepEqual(httpRequests.filter((url) => url.includes("/artifacts/")), []);
    });

    await check("external Markdown local image opens a data-URL image preview without asset HTTP", async () => {
      await click(`${VISIBLE_PREVIEW} .md button`, "Diagram");
      await until((selector) => [...document.querySelectorAll(selector + " img.conversation-artifact-image")]
        .some((img) => img.complete && img.naturalWidth > 0), VISIBLE_PREVIEW);
      const resolved = (await calls("session.resolveLink")).at(-1);
      assert.equal(resolved.sessionId, SESSION_ID);
      assert.equal(resolved.baseExternalPath, SKILL_PATH);
      assert.match(resolved.path, /diagram\.png$/);
      const img = await page((selector) => {
        const node = [...document.querySelectorAll(selector + " img.conversation-artifact-image")]
          .find((entry) => entry.complete && entry.naturalWidth > 0);
        return { src: node.src, naturalWidth: node.naturalWidth, naturalHeight: node.naturalHeight };
      }, VISIBLE_PREVIEW);
      assert.match(img.src, /^data:image\/png;base64,/);
      assert.ok(img.naturalWidth > 0 && img.naturalHeight > 0, JSON.stringify(img));
      assert.deepEqual(httpRequests.filter((url) => url.includes("/artifacts/")), []);
    });

    await check("relative Markdown link passes baseExternalPath and reuses the file tab for line updates", async () => {
      await page(() => {
        const tab = [...document.querySelectorAll(".conversation-reader-tab[data-tab-kind='file'] button[role='tab']")]
          .find((button) => button.querySelector(".conversation-tab-label")?.textContent === "SKILL.md");
        tab.click();
      });
      await until((selector) => document.querySelector(selector)?.innerText.includes("Demo Skill"), VISIBLE_PREVIEW);
      await click(`${VISIBLE_PREVIEW} .md .conversation-file-link`, "Verify script");
      await until((path) => window.externalFileFixture.calls
        .some((call) => call.method === "file.preview" && call.params?.path === path), SCRIPT_PATH);
      const resolved = (await calls("session.resolveLink")).at(-1);
      assert.equal(resolved.sessionId, SESSION_ID);
      assert.equal(resolved.baseExternalPath, SKILL_PATH);
      assert.match(resolved.path, /scripts\/verify_dataset\.py$/);
      await until((selector) => document.querySelector(selector)?.innerText.includes("line three"), VISIBLE_PREVIEW);
      const before = (await calls("file.preview")).filter((call) => call.path === SCRIPT_PATH).length;
      await page((file) => window.externalFileFixture.openFileTab(file),
        externalFile(SCRIPT_PATH, "~/.agents/skills/demo/scripts/verify_dataset.py", "text", { line: 2, column: 1 }));
      await until((selector) => document.querySelector(selector + " mark")?.textContent === "line two", VISIBLE_PREVIEW);
      const info = await page((selector) => {
        const preview = document.querySelector(selector);
        return {
          path: preview.querySelector(".conversation-artifact-path-text")?.textContent,
          line: preview.querySelector("mark")?.textContent,
          fileTabs: [...document.querySelectorAll(".conversation-reader-tab[data-tab-kind='file'] .conversation-tab-label")]
            .map((node) => node.textContent),
        };
      }, VISIBLE_PREVIEW);
      assert.equal(info.path, "~/.agents/skills/demo/scripts/verify_dataset.py:2:1");
      assert.equal(info.line, "line two");
      assert.equal(info.fileTabs.filter((label) => label === "verify_dataset.py").length, 1);
      const after = (await calls("file.preview")).filter((call) => call.path === SCRIPT_PATH).length;
      assert.equal(after, before, "line/column updates must reuse the open file tab");
    });

    await check("external HTML shows source only, never creates an iframe or runs scripts", async () => {
      await page((file) => window.externalFileFixture.openFileTab(file),
        externalFile(HTML_PATH, "~/docs/report.html", "text"));
      await until((selector) => document.querySelector(selector)?.innerText.includes("External HTML source"), VISIBLE_PREVIEW);
      const info = await page((selector) => {
        const preview = document.querySelector(selector);
        return {
          iframes: preview.querySelectorAll("iframe").length,
          htmlFrames: preview.querySelectorAll(".conversation-artifact-html").length,
          viewSwitch: preview.querySelectorAll(".artifact-view-switch").length,
          scriptRan: Boolean(window.__externalHtmlExecuted),
          copyLabel: preview.querySelector(".conversation-artifact-copy")?.getAttribute("aria-label"),
          browserButton: Boolean(preview.querySelector('[aria-label="在浏览器中打开"]')),
          browserOption: [...preview.querySelectorAll(".conversation-artifact-open-options button")]
            .some((button) => `${button.textContent || ""} ${button.getAttribute("aria-label") || ""}`.includes("浏览器")),
          text: preview.innerText,
        };
      }, VISIBLE_PREVIEW);
      assert.equal(info.iframes, 0);
      assert.equal(info.htmlFrames, 0);
      assert.equal(info.viewSwitch, 0);
      assert.equal(info.scriptRan, false);
      assert.equal(info.copyLabel, "复制源码");
      assert.equal(info.browserButton, false);
      assert.equal(info.browserOption, false);
      assert.ok(info.text.includes("External HTML source"));
      await click(`${VISIBLE_PREVIEW} .conversation-artifact-copy`);
      assert.equal((await page(() => window.externalFileFixture.clipboardWrites)).at(-1), HTML_CONTENT);
    });

    await check("external image preview renders authenticated data URL, unsupported formats skip RPC", async () => {
      await page((file) => window.externalFileFixture.openFileTab(file),
        externalFile(PIC_PATH, "~/assets/pic.png", "image"));
      await until((selector) => [...document.querySelectorAll(selector + " img.conversation-artifact-image")]
        .some((img) => img.complete && img.naturalWidth > 0), VISIBLE_PREVIEW);
      const img = await page((selector) => {
        const node = [...document.querySelectorAll(selector + " img.conversation-artifact-image")]
          .find((entry) => entry.complete && entry.naturalWidth > 0);
        return { src: node.src, naturalWidth: node.naturalWidth };
      }, VISIBLE_PREVIEW);
      assert.match(img.src, /^data:image\/png;base64,/);
      assert.ok(img.naturalWidth > 0);
      await page((file) => window.externalFileFixture.openFileTab(file),
        externalFile(BIN_PATH, "~/archive.bin", "file"));
      await until((selector) => document.querySelector(selector + " .conversation-artifact-unavailable")
        ?.textContent.includes("暂无应用内预览"), VISIBLE_PREVIEW);
      assert.equal((await calls("file.preview")).some((call) => call.path === BIN_PATH), false);
      assert.deepEqual(httpRequests.filter((url) => url.includes("/artifacts/")), []);
    });

    await check("copy path/content and local open menu call openLocalFile, never openSessionArtifact", async () => {
      await page((file) => window.externalFileFixture.openFileTab(file),
        externalFile(SCRIPT_PATH, "~/.agents/skills/demo/scripts/verify_dataset.py", "text", { line: 2, column: 1 }));
      await until((selector) => Boolean(document.querySelector(selector + " .conversation-artifact-open-primary")), VISIBLE_PREVIEW);
      await page(() => window.externalFileFixture.reset());
      await click(`${VISIBLE_PREVIEW} .conversation-artifact-meta button[aria-label='复制路径']`);
      assert.equal((await page(() => window.externalFileFixture.clipboardWrites)).at(-1), SCRIPT_PATH);
      await click(`${VISIBLE_PREVIEW} .conversation-artifact-copy`);
      assert.equal((await page(() => window.externalFileFixture.clipboardWrites)).at(-1), SCRIPT_CONTENT);
      await click(`${VISIBLE_PREVIEW} .conversation-artifact-open-primary`);
      await until(() => window.externalFileFixture.localCalls.length === 1);
      assert.deepEqual(await page(() => window.externalFileFixture.localCalls), [
        [SCRIPT_PATH, "app", "/Applications/Visual Studio Code.app"],
      ]);
      for (const [label, action] of [
        ["使用默认应用打开", "default"],
        ["在 Finder 中显示", "reveal"],
        ["选择其他应用…", "choose"],
      ]) {
        const before = await page(() => window.externalFileFixture.localCalls.length);
        await click(`${VISIBLE_PREVIEW} .conversation-artifact-open.is-split`);
        await until(() => Boolean(document.querySelector(".conversation-artifact-open-options:popover-open")));
        await click(".conversation-artifact-open-options:popover-open button", label);
        await until((expected) => window.externalFileFixture.localCalls.length >= expected, before + 1);
        assert.deepEqual((await page(() => window.externalFileFixture.localCalls)).at(-1), [SCRIPT_PATH, action]);
        await until(() => !document.querySelector(".conversation-artifact-open-options:popover-open"));
      }
      await click(`${VISIBLE_PREVIEW} .conversation-artifact-open.is-split`);
      await until(() => Boolean(document.querySelector(".conversation-artifact-open-options:popover-open")));
      await click(".conversation-artifact-open-options:popover-open button", "复制文件路径");
      assert.equal((await page(() => window.externalFileFixture.clipboardWrites)).at(-1), SCRIPT_PATH);
      assert.deepEqual(await calls("session.artifactLocation"), []);
    });

    await check("remote mode hides local open controls while keeping read-only preview and copy path", async () => {
      await page(() => window.externalFileFixture.setRemote("remote-1"));
      await until((selector) => !document.querySelector(selector + " .conversation-artifact-open"), VISIBLE_PREVIEW);
      const info = await page((selector) => {
        const preview = document.querySelector(selector);
        return {
          preview: Boolean(preview),
          badge: preview?.querySelector(".conversation-artifact-external-badge")?.textContent,
          copyPath: Boolean(preview?.querySelector(".conversation-artifact-meta button[aria-label='复制路径']")),
          openControls: preview?.querySelectorAll(".conversation-artifact-open, .conversation-artifact-open-primary").length,
          content: preview?.innerText.includes("line two"),
        };
      }, VISIBLE_PREVIEW);
      assert.deepEqual(info, { preview: true, badge: "外部文件", copyPath: true, openControls: 0, content: true });
      await page(() => window.externalFileFixture.setRemote(undefined));
    });

    await check("file tabs render in strip but are not remembered or auto-reopened after remount", async () => {
      const before = await page(() => {
        const state = window.externalFileFixture.tabsState();
        const fileTab = document.querySelector(".conversation-reader-tab[data-tab-kind='file']");
        return {
          kinds: state.tabs.map((tab) => tab.kind),
          rememberedKinds: (state.remembered?.tabs ?? []).map((tab) => tab.kind),
          hint: fileTab?.querySelector(".artifact-tab-hint")?.textContent || "",
          label: fileTab?.querySelector(".conversation-tab-label")?.textContent || "",
        };
      });
      assert.ok(before.kinds.includes("file"));
      assert.equal(before.rememberedKinds.includes("file"), false);
      assert.ok(before.label.length > 0);
      assert.ok(before.hint.includes("外部文件"), JSON.stringify(before));
      await page(() => window.externalFileFixture.remount());
      await until(() => Boolean(document.querySelector("#fixture-root .conversation-workspace")));
      await page(() => window.externalFileFixture.restoreUtilityTabs());
      await delay(80);
      const after = await page(() => {
        const state = window.externalFileFixture.tabsState();
        return {
          kinds: state.tabs.map((tab) => tab.kind),
          activeKey: state.activeKey,
          visibleFilePreviews: [...document.querySelectorAll(".conversation-artifact-preview[data-external-file]")]
            .filter((node) => node.getClientRects().length).length,
        };
      });
      assert.equal(after.kinds.includes("file"), false);
      assert.equal(after.visibleFilePreviews, 0);
      assert.equal(after.activeKey, JSON.stringify(["session", SESSION_ID]));
    });

    await check("chat link in a session without worktreePath opens an external file tab", async () => {
      await page(() => window.externalFileFixture.reset());
      await click(".fixture-chat-panel .conversation-file-link", "Skill script");
      await until((path) => window.externalFileFixture.calls
        .some((call) => call.method === "file.preview" && call.params?.path === path), SCRIPT_PATH);
      await until((selector) => document.querySelector(selector)?.innerText.includes("line three"), VISIBLE_PREVIEW);
      const resolved = (await calls("session.resolveLink")).at(-1);
      assert.deepEqual(resolved, { sessionId: SESSION_ID, path: SCRIPT_PATH });
      const state = await page(() => window.externalFileFixture.tabsState());
      assert.ok(state.tabs.some((tab) => tab.kind === "file" && tab.file.path === SCRIPT_PATH));
      assert.deepEqual(await calls("session.artifactPreview"), []);
      assert.deepEqual(await page(() => window.externalFileFixture.unexpected), []);
      assert.deepEqual(httpRequests.filter((url) => url.includes("/artifacts/")), []);
      const unexpectedErrors = errors.filter((message) =>
        !/Failed to load resource|net::ERR_(?:BLOCKED_BY_CLIENT|FAILED|ABORTED)/i.test(message));
      assert.deepEqual(unexpectedErrors, []);
    });

    await check("long Markdown returns to the same table row across tabs, remount and late layout changes", async () => {
      const file = externalFile("/docs/Infra-RSI.md", "~/Infra-RSI.md", "markdown");
      const other = externalFile("/archive/Infra-RSI.md", "~/archive/Infra-RSI.md", "markdown");
      const rows = Array.from({ length: 90 }, (_, n) => `| entry ${n} |${" data |".repeat(30)}`);
      const content = ["# Infrastructure", "", "Background. ".repeat(70), "",
        "| Title |" + " Detail |".repeat(30), "|" + " --- |".repeat(31), ...rows].join("\n");
      const open = async (target) => {
        await page((file, content) => {
          window.externalFileFixture.setPreview(file.path, { content, truncated: false });
          window.externalFileFixture.openFileTab(file);
        }, target, content);
        await until((selector, path) => {
          const el = document.querySelector(selector);
          return el?.innerText.includes(path) && el.querySelectorAll("tbody tr").length === 90;
        }, VISIBLE_PREVIEW, target.displayPath);
      };
      const position = (op) => page(async (selector, op) => {
        const view = document.querySelector(selector + " .conversation-artifact-content");
        const table = view.querySelector(".md-table-scroll");
        const row = table.querySelectorAll("tbody tr")[36];
        const offset = () => row.getBoundingClientRect().top - view.getBoundingClientRect().top;
        if (op === "read") {
          view.scrollTop += offset() + 3;
          table.scrollLeft = 140;
        }
        if (op === "grow") view.querySelector(".md > p").style.paddingTop = "240px";
        if (op === "reflow") view.querySelector(".md").style.paddingBottom = "90px";
        if (op === "user") {
          view.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 120 }));
          view.scrollTop += 120;
        }
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return { top: view.scrollTop, left: table.scrollLeft, offset: Math.round(offset()) };
      }, VISIBLE_PREVIEW, op);
      await open(file);
      const before = await position("read");
      assert.ok(before.top > 500 && before.left > 0 && Math.abs(before.offset + 3) <= 1, JSON.stringify(before));
      await open(other);
      assert.equal((await position()).top, 0);
      await open(file);
      const tab = await position();
      await page(() => window.externalFileFixture.remount());
      await until(() => !document.querySelector("[data-external-file]"));
      await open(file);
      const after = await position();
      const grown = await position("grow");
      console.log("READER", JSON.stringify({ before, tab, after, grown }));
      assert.deepEqual(tab, before);
      assert.deepEqual(after, before);
      assert.ok(Math.abs(grown.offset - before.offset) <= 1);
      const manual = await position("user");
      assert.equal(manual.top, grown.top + 120);
      assert.deepEqual(await position("reflow"), manual, "a delayed resize must not undo manual scrolling");
    });

    await check("leaving during a short initial layout preserves the intended position", async () => {
      const file = externalFile("/docs/loading.md", "~/loading.md", "markdown");
      const open = async () => {
        await page((file) => {
          window.externalFileFixture.setPreview(file.path, { content: "Loading chart", truncated: false });
          window.externalFileFixture.openFileTab(file);
        }, file);
        await until((selector) => document.querySelector(selector + " .md p")?.textContent === "Loading chart", VISIBLE_PREVIEW);
      };
      const leave = async () => {
        await page(() => window.externalFileFixture.remount());
        await until(() => !document.querySelector("[data-external-file]"));
      };
      const layout = (initial) => page(async (selector, initial) => {
        const view = document.querySelector(selector + " .conversation-artifact-content");
        view.querySelector(".md p").style.height = "2400px";
        if (initial) view.scrollTop = 1350;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return view.scrollTop;
      }, VISIBLE_PREVIEW, initial);
      await open();
      assert.equal(await layout(true), 1350);
      await leave();
      await open();
      await leave();
      await open();
      assert.equal(await layout(false), 1350);
    });

    await check("legacy workspace opens ExternalFileView tabs and returns to chat", async () => {
      await page(() => {
        window.externalFileFixture.setLegacy(true);
        window.externalFileFixture.reset();
      });
      await until(() => Boolean(document.querySelector(".fixture-chat-panel .conversation-file-link")));
      await click(".fixture-chat-panel .conversation-file-link", "Skill script");
      await until((path) => window.externalFileFixture.calls
        .some((call) => call.method === "file.preview" && call.params?.path === path), SCRIPT_PATH);
      await until((selector) => document.querySelector(selector)?.innerText.includes("line three"), VISIBLE_PREVIEW);
      const tab = await page(() => {
        const node = document.querySelector(".conversation-reader-tab[data-tab-kind='file']");
        return { label: node?.querySelector("button")?.textContent || "" };
      });
      assert.match(tab.label, /verify_dataset\.py/);
      await click(".conversation-message-tab");
      await until(() => !document.querySelector(".conversation-artifact-reader:not([hidden])"));
      await click(".conversation-reader-tab[data-tab-kind='file'] button");
      await until((selector) => Boolean(document.querySelector(selector)?.getClientRects().length), VISIBLE_PREVIEW);
      assert.deepEqual(await page(() => window.externalFileFixture.unexpected), []);
    });
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(() => exit(0), (error) => {
  console.error(error);
  exit(1);
});

function exit(code) {
  app.exit(code);
}
