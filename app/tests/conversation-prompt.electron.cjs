const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-prompt-test-"));
app.setPath("userData", profile);

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const outDir = join(profile, "renderer");
  await build({
    root: resolve(__dirname, ".."),
    logLevel: "error",
    build: { outDir },
    plugins: [{
      name: "prompt-editor-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/conversation-prompt.fixture.tsx"),
      },
    }],
  });

  const win = new BrowserWindow({ show: false, width: 800, height: 420,
    webPreferences: { backgroundThrottling: false } });
  const consoleErrors = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") consoleErrors.push(message);
  });
  await win.loadFile(join(outDir, "index.html"));

  const call = (method, ...args) => win.webContents.executeJavaScript(`(async () => {
    const result = window.promptFixture[${JSON.stringify(method)}](...${JSON.stringify(args)});
    await new Promise(requestAnimationFrame);
    return result;
  })()`);
  const reset = async (value = "", options) => {
    await call("reset", value, options ?? {});
    await call("end");
  };
  const snapshot = () => call("snapshot");
  const value = async () => (await snapshot()).value;
  const tokens = () => call("tokens");
  const skill = "maas-mixinfer-diagnosis";
  const mention = "$" + skill;
  const key = (name, modifiers) => call("key", name, modifiers);
  const mod = process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true };
  const undo = () => key("z", mod);
  const redo = () => key("z", { ...mod, shiftKey: true });
  const failures = [];
  let passed = 0;
  const check = async (name, exercise) => {
    try {
      await exercise();
      passed += 1;
      console.log(`PASS ${name}`);
    } catch (error) {
      failures.push(name);
      console.error(`FAIL ${name}\n`, error);
    }
  };

  try {
    await check("known skills stay editable as plain text after Chinese input and UTF-16 selection", async () => {
      const prefix = "🔎请使用";
      const text = prefix + mention + "排查，$unknown 和 $lint_skill";
      await reset(text, { skillNames: [skill, "lint_skill"] });
      assert.deepEqual(await tokens(), [mention, "$lint_skill"]);
      assert.deepEqual((await snapshot()).blocks, [{ type: "paragraph", content: [{ type: "text", text }] }]);
      await call("select", prefix.length + mention.length);
      await call("type", "继续");
      assert.equal(await value(), prefix + mention + "继续排查，$unknown 和 $lint_skill");
      assert.equal((await snapshot()).cursor, prefix.length + mention.length + 2);
      assert.deepEqual(await tokens(), [mention, "$lint_skill"]);
      await call("select", prefix.length, prefix.length + mention.length);
      assert.equal(await win.webContents.executeJavaScript("window.getSelection().toString()"), mention);
    });

    await check("skill decoration follows catalog changes and restored drafts without moving the caret or adding undo steps", async () => {
      await reset(mention);
      assert.deepEqual(await tokens(), []);
      await call("select", 5);
      await call("setSkills", [skill]);
      assert.deepEqual(await tokens(), [mention]);
      assert.equal((await snapshot()).parentOffset, 5);
      await call("type", "x");
      assert.deepEqual(await tokens(), []);
      const changed = mention.slice(0, 5) + "x" + mention.slice(5);
      assert.equal(await value(), changed);
      await call("setSkills", []);
      await undo();
      assert.equal(await value(), mention);
      assert.deepEqual(await tokens(), []);
      await call("setSkills", [skill]);
      await redo();
      assert.equal(await value(), changed);
      assert.deepEqual(await tokens(), []);
      await undo();
      assert.deepEqual(await tokens(), [mention]);
      await call("restore", "一行\n第二行 " + mention + "。\n- " + mention);
      assert.deepEqual(await tokens(), [mention, mention]);
      assert.equal(await value(), mention, "restoring the draft should not emit an edit");
    });

    await check("skills in prose, quotes and lists skip inline code, fenced code and unknown names", async () => {
      const code = "`";
      const text = [
        "看 " + code + mention + code + "，用 " + mention,
        "> 请用 $lint_skill", "- **" + mention + "**", "~~~sh", mention, "~~~", "$unlisted",
      ].join("\n");
      await reset(text, { skillNames: [skill, "lint_skill"] });
      assert.deepEqual(await tokens(), [mention, "$lint_skill", mention]);
      assert.equal(await win.webContents.executeJavaScript(
        'document.querySelectorAll(".ProseMirror code .conversation-skill-token").length'), 0);
      await call("selectText", "，用 " + mention, 3, 3 + mention.length);
      await key("e", mod);
      assert.deepEqual(await tokens(), ["$lint_skill", mention]);
      await undo();
      assert.deepEqual(await tokens(), [mention, "$lint_skill", mention]);
    });

    await check("literal fences spanning plain pasted lines do not decorate code", async () => {
      const text = ["~~~sh", mention, "~~~", "🔎" + mention, "~~~", "$lint_skill"].join("\n");
      await reset("", { skillNames: [skill, "lint_skill"] });
      await key("v", { ...mod, shiftKey: true });
      await call("paste", text);
      assert.equal(await value(), text);
      assert.deepEqual(await tokens(), [mention]);
      assert.equal(await win.webContents.executeJavaScript(
        'document.querySelector(".conversation-skill-token").parentElement.textContent'), "🔎" + mention);
    });

    await check("IME commits refresh pending skill decorations without replacing the composing text", async () => {
      await reset(mention, { skillNames: [skill] });
      await call("composition", "compositionstart");
      await call("setSkills", []);
      assert.deepEqual(await tokens(), [mention]);
      await call("type", "中文");
      await key("Enter", { isComposing: true });
      await call("composition", "compositionend");
      assert.deepEqual(await tokens(), []);
      const state = await snapshot();
      assert.equal(state.value, mention + "中文");
      assert.equal(state.parentOffset, state.value.length);
      assert.deepEqual(state.submitted, []);
      await call("setSkills", [skill]);
      assert.deepEqual(await tokens(), [mention]);
    });

    await check("Chinese composition immediately after a skill ends outside the decorated range", async () => {
      await reset(mention, { skillNames: [skill] });
      const input = win.webContents.debugger;
      input.attach("1.3");
      try {
        await input.sendCommand("Input.imeSetComposition", { text: "jixu", selectionStart: 4, selectionEnd: 4 });
        await input.sendCommand("Input.insertText", { text: "继续" });
      } finally {
        input.detach();
      }
      assert.equal(await value(), mention + "继续");
      // Chromium temporarily appends the composition inside the preceding inline span.
      // Wait for ProseMirror to release its composition DOM and reconcile decorations.
      let rendered = await tokens();
      for (let frame = 0; frame < 10 && rendered[0] !== mention; frame++) rendered = await tokens();
      assert.deepEqual(rendered, [mention]);
      assert.equal((await snapshot()).parentOffset, mention.length + 2);
      await call("type", "排查");
      assert.equal(await value(), mention + "继续排查");
      assert.deepEqual(await tokens(), [mention]);
    });

    await check("skill tokens use the same compact icon and theme colors in the editor and message", async () => {
      await reset(mention, { skillNames: [skill] });
      const samples = await win.webContents.executeJavaScript(`(() => {
        const token = document.querySelector(".ProseMirror .conversation-skill-token");
        const message = document.createElement("div");
        message.className = "user-message";
        message.style.width = "145px";
        const copy = message.appendChild(token.cloneNode(true));
        document.body.appendChild(message);
        const root = document.documentElement;
        const previous = root.getAttribute("data-color-scheme");
        const style = (node) => {
          const token = getComputedStyle(node);
          const icon = getComputedStyle(node, "::before");
          return { color: token.color, background: token.backgroundColor, display: token.display,
            hasIcon: icon.maskImage !== "none" && parseFloat(icon.width) > 0 };
        };
        try {
          return ["dark", "light"].map((scheme) => {
            root.dataset.colorScheme = scheme;
            return { prompt: style(token), message: style(copy), overflow: message.scrollWidth - message.clientWidth };
          });
        } finally {
          message.remove();
          if (previous === null) root.removeAttribute("data-color-scheme");
          else root.dataset.colorScheme = previous;
        }
      })()`);
      for (const { prompt, message, overflow } of samples) {
        assert.deepEqual(prompt, message);
        assert.equal(prompt.display, "inline");
        assert.equal(prompt.hasIcon, true);
        assert.notEqual(prompt.background, "rgba(0, 0, 0, 0)");
        assert.ok(overflow <= 1, "long skill names wrap in narrow messages");
      }
      assert.notEqual(samples[0].prompt.color, samples[1].prompt.color);
    });

    await check("Enter splits an ordered item and renumbers its following sibling", async () => {
      await reset("3. first\n4. beforeafter\n5. last");
      await call("selectText", "beforeafter", 6);
      await key("Enter");
      assert.equal(await value(), "3. first\n4. before\n5. after\n6. last");
      assert.deepEqual((await snapshot()).submitted, []);
      await call("type", "new ");
      assert.equal(await value(), "3. first\n4. before\n5. new after\n6. last");
    });

    await check("typed parenthesis numbers keep leading zeroes, stop at a delimiter boundary and remain valid at nine digits", async () => {
      await reset();
      await call("type", "07) ");
      await call("type", "first");
      assert.equal(await value(), "07) first");
      await key("Enter", { shiftKey: true });
      assert.equal(await value(), "07) first\n08) ");
      await reset("999999999) item\n1. separate");
      await call("selectText", "item", 4);
      await key("Enter");
      assert.equal(await value(), "999999999) item\n999999999) \n1. separate");
      await reset("07) parent\n08) child");
      await key("Tab");
      assert.equal(await value(), "07) parent\n    01) child");
      await key("Tab", { shiftKey: true });
      assert.equal(await value(), "07) parent\n08) child");
    });

    await check("bullet markers and lowercase or uppercase checked tasks continue unchecked", async () => {
      await reset();
      await call("type", "- ");
      await call("type", "[x] done");
      await key("Enter", { shiftKey: true });
      assert.equal(await value(), "- [x] done\n- [ ] ");
      for (const [original, expected] of [
        ["+ [X] beforeafter", "+ [X] before\n+ [ ] after"],
        ["1) [x] beforeafter", "1) [x] before\n2) [ ] after"],
      ]) {
        await reset(original);
        await call("selectText", "beforeafter", 6);
        await key("Enter", { shiftKey: true });
        assert.equal(await value(), expected);
      }
    });

    await check("an empty nested task exits one list level per Enter before reaching prose", async () => {
      await reset("1. parent\n    - [ ] ");
      await key("Enter");
      assert.equal(await value(), "1. parent\n2. ");
      await key("Enter", { shiftKey: true });
      assert.equal(await value(), "1. parent\n");
      await call("type", "outside");
      assert.equal(await value(), "1. parent\n\noutside");
    });

    await check("Enter continues a quote, then exits an empty quoted line with a Markdown boundary", async () => {
      await reset("> beforeafter");
      await call("selectText", "beforeafter", 6);
      await key("Enter");
      assert.equal(await value(), "> before\n> after");
      await call("end");
      await key("Enter", { shiftKey: true });
      assert.equal(await value(), "> before\n> after\n>");
      await key("Enter", { shiftKey: true });
      await call("type", "outside");
      assert.equal(await value(), "> before\n> after\n\noutside");
      assert.deepEqual((await snapshot()).submitted, []);
    });

    await check("an empty nested quote exits one level at a time", async () => {
      await reset(">> nested\n> >");
      await key("Enter");
      assert.equal(await value(), "> > nested\n>");
      await key("Enter");
      assert.equal(await value(), "> > nested\n");
    });

    await check("Enter opens language fences including full info strings and tilde fences", async () => {
      for (const [opening, closing] of [["````typescript title=example", "````"], ["~~~c++", "~~~"]]) {
        await reset();
        await call("type", opening);
        await key("Enter");
        const state = await snapshot();
        assert.equal(state.value, `${opening}\n${closing}`);
        assert.equal(state.context, "codeBlock");
        assert.equal(state.parentOffset, 0);
        assert.deepEqual(state.submitted, []);
      }
    });

    await check("fence Enter keeps indentation when replacing a selection and Shift+Enter keeps trailing blank lines", async () => {
      await reset("```py\n\t  beforeafter\n```");
      await call("selectText", "beforeafter", 2, 6);
      await key("Enter");
      assert.equal(await value(), "```py\n\t  be\n\t  after\n```");
      await call("end");
      await key("Enter", { shiftKey: true });
      assert.equal(await value(), "```py\n\t  be\n\t  after\n\t  \n```");
      assert.equal((await snapshot()).parentOffset, "\t  be\n\t  after\n\t  ".length);
    });

    await check("Enter exits code on a matching closing fence or two trailing blank lines with indentation", async () => {
      await reset("~~~py\n  body()\n~~~");
      await key("Enter");
      await key("Enter");
      assert.equal((await snapshot()).context, "codeBlock");
      await key("Enter");
      assert.equal((await snapshot()).context, "paragraph");
      assert.equal(await value(), "~~~py\n  body()\n~~~\n");
      // Typing a matching fence into existing code closes it and moves the later lines into prose.
      await reset("~~~~py\na\n~~~\nrest\n~~~~");
      await call("selectText", "~~~", 3);
      await key("Enter");
      assert.equal((await snapshot()).context, "codeBlock");
      await call("selectText", "rest");
      await call("type", "~~~~\n");
      await call("selectText", "~~~~", 4);
      await key("Enter");
      assert.equal(await value(), "~~~~py\na\n~~~\n\n~~~~\n\nrest");
      assert.equal((await snapshot()).context, "paragraph");
    });

    await check("Tab indents selected code lines, keeps a backwards selection, and excludes the trailing line boundary", async () => {
      await reset("```\none\n\ntwo\nthree\n```");
      await call("selectText", "one\n\ntwo\nthree", 9, 0);
      await key("Tab");
      const state = await snapshot();
      assert.equal(state.value, "```\n  one\n\n  two\nthree\n```");
      assert.deepEqual([state.anchorOffset, state.parentOffset], [13, 2]);
      await key("Tab", { shiftKey: true });
      assert.equal(await value(), "```\none\n\ntwo\nthree\n```");
      assert.equal(await key("Tab", { shiftKey: true }), true);
      assert.equal(await value(), "```\none\n\ntwo\nthree\n```");
    });

    await check("Shift+Tab removes a leading tab or a single space; Tab inserts two spaces at a caret", async () => {
      await reset("```\n\ta\n b\n```");
      await call("selectText", "\ta\n b", 1, 5);
      await key("Tab", { shiftKey: true });
      assert.equal(await value(), "```\na\nb\n```");
      await call("selectText", "b");
      await key("Tab");
      assert.equal(await value(), "```\na\n  b\n```");
    });

    await check("Backspace unwraps a code block even below prose and is undoable", async () => {
      await reset("intro\n```ts\none\ntwo\n```\nafter");
      await call("selectText", "one");
      await key("Backspace");
      assert.equal(await value(), "intro\none\ntwo\nafter");
      assert.equal((await snapshot()).context, "paragraph");
      await undo();
      assert.equal(await value(), "intro\n```ts\none\ntwo\n```\nafter");
      assert.equal((await snapshot()).context, "codeBlock");
    });

    await check("language picker recognizes aliases and preserves metadata, focus, and undo", async () => {
      await reset("~~~ TS title=Example\ncode\n~~~");
      assert.equal((await snapshot()).language, "typescript");
      await call("language", "python");
      assert.equal(await value(), "~~~ python title=Example\ncode\n~~~");
      assert.equal((await snapshot()).focused, true);
      assert.equal((await snapshot()).parentOffset, 4);
      await call("language", "");
      assert.equal(await value(), "~~~ text title=Example\ncode\n~~~");
      await undo();
      assert.equal(await value(), "~~~ python title=Example\ncode\n~~~");
      await reset("```customLang\ncode\n```", { readOnly: true });
      assert.equal((await snapshot()).language, "customLang");
      assert.equal((await snapshot()).languageDisabled, true);
    });

    await check("code paste stays literal and safely widens fences without losing trailing blank lines", async () => {
      await reset("```ts\nhead\n```");
      await call("paste", "- a list marker\n> a quote marker");
      assert.equal(await value(), "```ts\nhead- a list marker\n> a quote marker\n```");
      assert.equal((await snapshot()).blocks.length, 1);
      await reset("```ts\nhead\n```");
      await call("paste", "\r\n- not a list\r\n```\r\n**raw**\r\n", "<p>Ignored</p>");
      const expected = "````ts\nhead\n- not a list\n```\n**raw**\n\n````";
      assert.equal(await value(), expected);
      assert.equal((await snapshot()).blocks.length, 1);
      await reset(expected);
      await call("type", "tail");
      assert.equal(await value(), expected.replace("\n\n````", "\ntail\n````"));
    });

    await check("paste finds Markdown blocks after prose and handles a single marked list line", async () => {
      await reset();
      await call("paste", "Intro\n+ one\n+ two\n> quote");
      assert.equal(await value(), "Intro\n+ one\n+ two\n> quote");
      assert.deepEqual((await snapshot()).blocks.map((block) => block.type), ["paragraph", "bulletList", "blockquote"]);
      await reset();
      await call("paste", "09) single");
      assert.equal((await snapshot()).blocks[0].type, "orderedList");
      assert.equal(await value(), "09) single");
    });

    await check("multiline paste leaves a list or quote at its end, with open edges within prose", async () => {
      for (const original of ["- item", "> item"]) {
        await reset(original);
        await call("paste", " one\ntwo");
        assert.equal(await value(), `${original}\n\n one\ntwo`);
        assert.deepEqual((await snapshot()).blocks.slice(1).map((block) => block.type), ["paragraph", "paragraph"]);
        await undo();
        assert.equal(await value(), original);
      }
      await reset("before after");
      await call("selectText", "before after", 7);
      await call("paste", "foo\nbar");
      assert.equal(await value(), "before foo\nbarafter");
    });

    await check("paste as plain text bypasses Markdown styling and attachments; rich HTML still works", async () => {
      await reset();
      await key("V", { ...mod, shiftKey: true });
      await call("paste", "- **plain**\nlast", "<b>HTML</b>");
      assert.deepEqual((await snapshot()).blocks.map((block) => block.type), ["paragraph", "paragraph"]);
      assert.equal((await snapshot()).blocks[0].content[0].marks, undefined);
      assert.equal(await value(), "- **plain**\nlast");
      await key("v", mod);
      await call("paste", "bold", "<b>bold</b>");
      assert.match(await value(), /\*\*bold\*\*$/);
      const large = "x".repeat(32 * 1024);
      await reset();
      await call("paste", large);
      assert.deepEqual((await snapshot()).attachments, ["pasted-text.txt"]);
      await key("V", { ...mod, shiftKey: true });
      await call("paste", large);
      assert.equal(await value(), large);
      assert.equal((await snapshot()).attachments.length, 1);
      await reset("", { declineAttachment: true });
      await call("paste", large);
      assert.equal(await value(), large);
      assert.deepEqual((await snapshot()).attachments, ["pasted-text.txt"]);
    });

    await check("VS Code clipboard language survives and malformed metadata still pastes", async () => {
      await reset();
      await call("paste", "one\r\ntwo", "", '{"mode":"python"}');
      assert.equal(await value(), "```python\none\ntwo\n```");
      assert.equal((await snapshot()).blocks.length, 1);
      await reset();
      await call("paste", "fallback", "<b>fallback</b>", "{broken");
      assert.equal(await value(), "**fallback**");
    });

    await check("undo separates typing, deleting and renewed typing, with redo", async () => {
      await reset();
      await call("type", "hello world");
      await call("selectText", "world", 0, 5);
      await call("backspace");
      await call("type", "there");
      assert.equal(await value(), "hello there");
      await undo();
      assert.equal(await value(), "hello ");
      await undo();
      assert.equal(await value(), "hello world");
      await undo();
      assert.equal(await value(), "");
      await redo();
      assert.equal(await value(), "hello world");
    });

    await check("paste is its own undo step on both sides of typing", async () => {
      await reset();
      await call("type", "see ");
      await call("paste", "pasted");
      await call("type", " now");
      assert.equal(await value(), "see pasted now");
      await undo();
      assert.equal(await value(), "see pasted");
      await undo();
      assert.equal(await value(), "see ");
    });

    await check("Markdown selection offsets reach the later quote lines and the end inside a closed fence", async () => {
      const quote = "> first\n> second\n>    1. nested $skill";
      await reset(quote);
      await call("select", quote.indexOf("second") + 3);
      assert.equal((await snapshot()).cursor, quote.indexOf("second") + 3);
      await call("type", "!");
      assert.match(await value(), /^> first\n> sec!ond\n/);
      const legacy = "> above\r\ncomment";
      await reset(legacy);
      await call("select", legacy.indexOf("comment") + 3);
      await call("type", "!");
      assert.equal(await value(), "> above\n\ncom!ment");
      const code = "```ts\nbody\n```";
      await reset(code);
      await call("select", code.indexOf("ts"));
      assert.equal((await snapshot()).parentOffset, 0);
      await call("select", code.length);
      assert.equal((await snapshot()).context, "codeBlock");
      assert.equal((await snapshot()).parentOffset, 4);
      await reset(Array.from({ length: 80 }, (_, index) => `line ${index}`).join("\n"));
      await call("select", 1000);
      assert.ok((await snapshot()).scrollTop > 0);
    });

    await check("modified deletion joins text at a list boundary and protects an adjacent fence", async () => {
      await reset("1. a\n\nb");
      await call("selectText", "b");
      await key("Backspace", { altKey: true });
      assert.equal(await value(), "1. ab");
      await reset("a\n```\nb\n```");
      await call("selectText", "a", 1);
      assert.equal(await key("Delete"), true);
      assert.equal(await value(), "a\n```\nb\n```");
    });

    await check("Escape releases both Tab directions; composition, menus and send chords keep priority", async () => {
      await reset("1. first\n2. second");
      await key("Escape");
      assert.equal(await key("Tab"), false);
      await key("Escape");
      assert.equal(await key("Tab", { shiftKey: true }), false);
      assert.equal(await value(), "1. first\n2. second");
      await call("composition", "compositionstart");
      await key("Enter", { shiftKey: true });
      await key("Enter");
      await call("composition", "compositionend");
      await key("Enter", { isComposing: true });
      assert.deepEqual((await snapshot()).submitted, []);
      assert.equal(await value(), "1. first\n2. second");
      await reset("- item", { menu: true });
      await key("Enter");
      assert.deepEqual((await snapshot()).menuKeys, ["Enter"]);
      assert.equal(await value(), "- item");
      await reset("- item");
      await key("Enter", mod);
      assert.deepEqual((await snapshot()).submitted, ["alternate"]);
      await reset("ordinary prompt");
      await key("Enter");
      assert.deepEqual((await snapshot()).submitted, ["primary"]);
    });

    assert.deepEqual(consoleErrors, [], "renderer console errors");
    assert.deepEqual(failures, [], "prompt editor scenarios");
    console.log(`Conversation prompt: ${passed} scenarios passed`);
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(
  () => { rmSync(profile, { recursive: true, force: true }); app.exit(0); },
  (error) => { console.error(error); rmSync(profile, { recursive: true, force: true }); app.exit(1); },
);
