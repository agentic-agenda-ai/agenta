const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-rendered-markdown-"));
app.setPath("userData", profile);

const lines = (...source) => source.join("\n");

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const outDir = join(profile, "renderer");
  await build({
    root: resolve(__dirname, ".."), logLevel: "error", build: { outDir },
    plugins: [{
      name: "rendered-markdown-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/renderedMarkdown.fixture.tsx"),
      },
    }],
  });
  const win = new BrowserWindow({ show: false, width: 580, height: 460,
    webPreferences: { backgroundThrottling: false } });
  const errors = [];
  const requests = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, ({ url }, reply) => {
    requests.push(url);
    reply({ cancel: true });
  });

  const page = async (fn, ...args) => {
    const result = await win.webContents.executeJavaScript(`(async () => {
      try { return { value: await (${fn})(...${JSON.stringify(args)}) }; }
      catch (error) { return { error: error.stack }; }
    })()`);
    if (result.error) assert.fail(result.error);
    return result.value;
  };
  const until = async (fn, ...args) => {
    for (let tries = 0; tries < 100; tries++) {
      if (await page(fn, ...args)) return;
      await delay(15);
    }
    assert.fail(`Expected ${fn} ${JSON.stringify(args)}\n${errors.join("\n")}`);
  };
  const render = (source, options = {}) => page((text, value) => window.markdownFixture.render(text, value), source, options);
  const click = (selector, label) => page((selector, label) => {
    const target = [...document.querySelectorAll(selector)].find((node) => label == null ||
      node.textContent === label || node.getAttribute("aria-label") === label);
    if (!target) throw new Error(`Missing ${selector} ${label}`);
    target.click();
  }, selector, label);
  const text = (selector) => page((sel) => document.querySelector(sel)?.textContent, selector);
  const find = (query) => page((q) => window.markdownFixture.find(q), query);
  const check = async (name, verify) => {
    await verify();
    console.log(`PASS ${name}`);
  };

  try {
    await win.loadFile(join(outDir, "index.html"), { hash: "/conversation/fixture" });
    await until(() => !!window.markdownFixture);

    await check("copy replaces full formulas with TeX once and preserves native plain selections", async () => {
      const sample = "把这 $K$ 个 block 拼成长度 $8K$ 的序列（最多 $4096$），一次 **forward 并行送进 Draft 模型**。";
      await render(lines(sample, "", "$$", "\\frac{a}{b}", "$$", "", "Plain **bold**."));
      const selectAndCopy = (selector, partial = false) => page((selector, partial) => {
        const node = document.querySelector(selector);
        const range = document.createRange();
        if (partial) {
          range.setStart(node.firstChild, 1);
          range.setEnd(node.firstChild, 3);
        } else range.selectNodeContents(node);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const event = new ClipboardEvent("copy", { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
        node.dispatchEvent(event);
        return { native: selection.toString(), handled: event.defaultPrevented, text: event.clipboardData.getData("text/plain") };
      }, selector, partial);
      const inline = await selectAndCopy("#first p");
      console.log("Formula selection", inline);
      assert.doesNotMatch(inline.native.normalize("NFKC").replace(/\s/g, ""), /KK|8K8K|40964096/);
      assert.equal(inline.handled, true);
      assert.equal(inline.text, sample.replaceAll("**", ""));
      assert.equal((await selectAndCopy(".katex-display")).text, "$$\\frac{a}{b}$$");
      assert.equal((await selectAndCopy("#first p:last-child")).handled, false);
      assert.equal(await page(() => document.querySelectorAll(".katex-mathml annotation").length), 4);
      const display = "$$\\frac{a}{b}$$";
      assert.equal((await selectAndCopy(".katex-display .katex-html")).text, display);
      await render(lines("Start $K$", "", "<details><summary>More</summary>HIDDEN</details>", "",
        "```", "echo ok", "```", "", "Next", "", "| key | val |", "| --- | --- |", "| A | B |", "", "End"));
      const mixed = await selectAndCopy("#first .md");
      assert.equal(mixed.text, "Start $K$\nMore\necho ok\nNext\nkey\tval\nA\tB\nEnd");
      await render(lines("Start", "", "<details><summary>More</summary>", "", "$K$", "", "</details>", "", "End"));
      assert.equal(await page(() => !!document.querySelector("details .katex")), true);
      assert.equal((await selectAndCopy("#first .md")).handled, false, "hidden math alone cannot take over copy");
      await render("Text $12345$ end");
      const cut = await page(() => {
        const node = document.querySelector("#first p");
        const range = document.createRange();
        range.setStart(node.firstChild, 0);
        range.setEnd(node.querySelector(".katex-html .mord").firstChild, 3);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const event = new ClipboardEvent("copy", { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
        node.dispatchEvent(event);
        return event.clipboardData.getData("text/plain");
      });
      assert.equal(cut, "Text 123");
      const partial = await selectAndCopy(".katex-html .mord", true);
      assert.equal(partial.text || partial.native, "23");
    });

    await check("renders safe details, KaTeX and isolated Mermaid diagrams", async () => {
      await render(lines(
        "<details open><summary>Chart</summary>Safe<br>H<sub>2</sub>O</details>", "",
        "$x^2$", "", "$$", "\\sum_{k=1}^n k", "$$", "",
        "```mermaid", "flowchart LR", "A --> B", "```", "",
        "<script>window.unsafe=true</script>", "", "<iframe src='file:///etc/passwd'></iframe>", "",
        "<img src='javascript:alert(1)' onerror='window.unsafe=true'>",
      ));
      assert.equal(await text("details[open] summary"), "Chart");
      assert.equal(await text("details sub"), "2");
      assert.equal(await page(() => document.querySelectorAll(".katex").length), 2);
      assert.equal(await page(() => document.querySelectorAll(".katex-display").length), 1);
      await until(() => { const i = document.querySelector(".md-mermaid img"); return i?.complete && i.naturalWidth > 0; });
      assert.equal(await page(() => document.querySelector("#first script, iframe, [onerror], [src^='javascript:']") !== null || !!window.unsafe), false);
      assert.deepEqual(requests, []);
    });

    await check("TeX fractions render during streaming and on replay, including CJK labels", async () => {
      const formulas = [
        "TPOT \\approx \\frac{T_{step}}{平均接受长度}",
        "2.052 \\approx \\frac{7.64}{3.723}",
      ];
      const source = lines("目前 C1 大致满足：", "", "\\[", formulas[0], "\\]", "",
        "以最新业务结果折算：", "", "\\[", formulas[1], "\\]", "", "行内 \\(a_b + c_d\\)");
      await render(source.slice(0, source.lastIndexOf("\\]")), { streaming: true });
      assert.equal(await page(() => document.querySelectorAll(".katex-display").length), 1);
      for (const streaming of [true, false]) {
        await render(source, { streaming });
        assert.deepEqual(await page(() => [...document.querySelectorAll(".katex-display annotation")]
          .map(el => el.textContent)), formulas);
        assert.equal(await page(() => document.querySelectorAll(".katex").length), 3);
        assert.equal(await page(() => document.querySelectorAll(".katex-error").length), 0);
        assert.equal(await page(() => [...document.querySelectorAll(".katex-display .mfrac")]
          .filter(el => el.getBoundingClientRect().height > 0).length), 2);
        assert.match(await text(".katex-display .katex-html"), /平均接受长度/);
      }
      const multiline = ["C1", "", "\\[", "T", "=", "\\frac{1}{2}", "\\]"];
      for (const eol of ["\n", "\r\n", "\r"]) {
        for (const line of multiline.keys()) {
          await render(multiline.slice(0, line + 1).join(eol), { streaming: true });
        }
        for (const suffix of ["", "  ", "  。", "  。" + eol + "下一段"]) {
          await render(multiline.join(eol) + suffix, { streaming: true });
          assert.equal(await page(() => document.querySelectorAll(".katex-display .mfrac").length), 1);
          assert.equal(await page(() => document.querySelectorAll("#first h2").length), 0);
          assert.equal((await text("#first")).split("C1").length, 2);
          if (suffix.includes("。")) assert.match(await text("#first"), /。/);
        }
      }
    });

    await check("math layout covers equations, matrices, cases, prose and fenced math", async () => {
      const source = lines(
        "成本 $34.58 和 $15.00，路径 $HOME/$USER，行内 $E=mc^2$ 与 \\(\\sqrt{a^2+b^2}\\)。", "",
        "$$\\int_0^1 x^2\\,dx=\\frac{1}{3}$$", "",
        "\\begin{align*}", "f(x)&=x^2+2x+1 \\\\", "&=(x+1)^2", "\\end{align*}", "",
        "\\[A=\\begin{bmatrix}1&2\\\\[2pt]3&4\\end{bmatrix}\\]", "",
        "$$", "f(x)=\\begin{cases}x^2 & x<0 \\\\ x & x\\ge 0\\end{cases}", "$$", "",
        "~~~math", "\\sum_{i=1}^n i=\\frac{n(n+1)}{2}", "~~~", "",
        "| 量 | 值 |", "| --- | --- |", "| 概率 | $P(A\\mid B)$ |", "",
        "> \\[", "a=b+c", "\\]", "",
        "1. \\(\\alpha_{i,j}\\)", "",
        "~~~tex", "$x$ stays code", "~~~",
      );
      for (const streaming of [true, false]) {
        await render(source, { streaming });
        assert.equal(await page(() => document.querySelectorAll(".katex-error").length), 0);
        assert.equal(await page(() => document.querySelectorAll(".katex-display").length), 6);
        assert.equal(await page(() => document.querySelectorAll(".katex").length), 10);
        assert.equal(await page(() => document.querySelectorAll("td .katex, li .katex, blockquote .katex").length), 3);
        assert.equal(await page(() => [...document.querySelectorAll(".katex-html")]
          .every(el => el.getBoundingClientRect().height > 0)), true);
        assert.match(await text("#first"), /成本 \$34.58 和 \$15.00，路径 \$HOME\/\$USER/);
        assert.match(await text("#first pre"), /\$x\$ stays code/);
      }
    });

    await check("streaming math converges to replay without sealing a partial display", async () => {
      for (const [open, close] of [["$$", "$$"], ["\\[", "\\]"], ["\\begin{equation}", "\\end{equation}"]]) {
        const source = lines("前文", "", open, "T", "=", "\\frac{1}{2}", close + "。", "", "后文");
        const counts = await page(source => {
          const { render } = window.markdownFixture;
          const fragments = [];
          for (let i = 1; i <= source.length; i++) {
            render(source.slice(0, i), { streaming: true });
            fragments.push(document.querySelectorAll(".katex").length);
          }
          const result = document.querySelector("#first .md").innerHTML;
          render(source);
          return [fragments, result, document.querySelector("#first .md").innerHTML];
        }, source);
        const end = source.indexOf("。");
        assert.deepEqual(counts[0], Array.from(source, (_, i) => Number(i + 1 >= end)));
        assert.equal(counts[1], counts[2]);
        assert.equal(await page(() => document.querySelectorAll("#first .mfrac").length), 1);
      }
      const open = lines("~~~math", "\\frac{1}");
      await render(open, { streaming: true });
      assert.equal(await page(() => document.querySelectorAll(".katex, .katex-error").length), 0);
      assert.match(await text("pre"), /\\frac/);
      await render(open + "{2}\n~~~", { streaming: true });
      assert.equal(await page(() => document.querySelectorAll(".katex-display .mfrac").length), 1);
    });

    await check("wide inline and display equations scroll inside the message", async () => {
      const expression = "x_1+" + "x_{k}+".repeat(40) + "x_n";
      await render(lines("$" + expression + "$", "", "$$" + expression + "$$"));
      assert.deepEqual(await page(() => {
        const pane = document.querySelector("#first");
        const inline = pane.querySelector("p > .katex");
        const display = pane.querySelector(".katex-display");
        return [pane.scrollWidth <= pane.clientWidth, ...[inline, display].map(el =>
          el.scrollWidth > el.clientWidth && getComputedStyle(el).overflowX === "auto")];
      }), [true, true, true]);
    });

    await check("untrusted and broken TeX stays local and the next formula still renders", async () => {
      await render(lines("$$\\frac{1}{$$", "", "\\(\\href{javascript:alert(1)}{bad}\\)",
        "", "\\(\\includegraphics{https://example.org/math.png}\\)", "", "$$x^2$$"));
      assert.equal(await page(() => !!document.querySelector("#first a, #first img, #first script")), false);
      assert.match(await text("#first"), /\\frac/);
      assert.equal(await page(() => document.querySelectorAll("#first .katex-display .msupsub").length), 1);
      assert.deepEqual(requests, []);
    });

    await check("fragments target the right Unicode or duplicate heading in the current message", async () => {
      const source = lines("# 概要", "", "# 概要", "", "[Jump](#%E6%A6%82%E8%A6%81-1) · [Missing](#missing)");
      await render(source, { second: source });
      const ids = await page(() => [...document.querySelectorAll("article h1")].map((node) => node.id));
      assert.equal(new Set(ids).size, 4);
      assert.match(ids[1], /概要-1$/);
      await click("#second a", "Jump");
      assert.equal(await page(() => document.activeElement.id), ids[3]);
      assert.equal(await page(() => location.hash), "#/conversation/fixture");
      assert.deepEqual(await page(() => Array.from(document.querySelectorAll("#first a"), (a) => a.textContent)), ["Jump"]);
    });

    await check("footnotes have paragraphs, document references and repeatable local backlinks", async () => {
      const source = lines(
        "First[^B], repeated[^b], then second[^a].", "",
        "[^a]: Later footnote.", "[^b]: Read [the guide][doc].", "", "    Another **paragraph**.", "",
        "[doc]: docs/guide.md",
      );
      await render(source, { second: source });
      assert.deepEqual(await page(() => [...document.querySelectorAll("#first sup")].map((el) => el.textContent)), ["1", "1", "2"]);
      assert.equal(await text("#first .md-footnotes li:first-child p + p"), "Another paragraph.");
      assert.equal(await text("#first .md-footnotes strong"), "paragraph");
      await click("#first .md-footnotes .conversation-file-link", "the guide");
      assert.equal(await page(() => window.markdownFixture.opened.at(-1)), "docs/guide.md");
      const noteId = await page(() => document.querySelector("#first .md-footnotes li").id);
      await page(() => document.querySelectorAll("#first .md-note-ref a")[1].click());
      assert.equal(await page(() => document.activeElement.id), noteId);
      await click("#first .md-footnotes a", "Back to reference 2");
      assert.equal(await page(() => document.activeElement.id), `${noteId}-ref-2`);
      assert.equal(await page(() => location.hash), "#/conversation/fixture");
    });

    await check("semantic markup keeps search within paragraphs, lists and cells and excludes chrome", async () => {
      await render(lines(
        "> [!CAUTION]", "> Be **very careful**.", "", "> [!OTHER]", "> Keep the marker.", "",
        "- [x] finished task", "- [ ] pending task", "", "Read **the result**.", "",
        "| Cell one | Cell two |", "| :--- | ---: |", "| a \\| b | `c\\|d` |", "",
        "```ts", "const phrase = 'result';", "```",
      ));
      await until(() => !!document.querySelector("#first code .hljs-keyword"));
      assert.equal(await text("[role='note'] p"), "Be very careful.");
      assert.equal(await text("blockquote p"), "[!OTHER]");
      assert.deepEqual(await find("the result"), ["the result"]);
      assert.deepEqual(await find("const phrase"), ["const phrase"]);
      assert.deepEqual(await find("cell one cell two"), []);
      for (const chrome of ["Caution", "Markdown", "Copy", "ts"]) assert.deepEqual(await find(chrome), []);
      assert.deepEqual(await page(() => Array.from(document.querySelectorAll(".md-task"),
        (input) => [input.checked, input.disabled, getComputedStyle(input.closest("li")).listStyleType])),
      [[true, true, "none"], [false, true, "none"]]);
      assert.equal(await page(() => document.querySelector("th").scope), "col");
      await click("button", "Copy table as Markdown");
      await until(() => window.markdownFixture.clipboard.at(-1)?.startsWith("| Cell one"));
      assert.equal(await page(() => window.markdownFixture.clipboard.at(-1)),
        lines("| Cell one | Cell two |", "| :--- | ---: |", "| a \\| b | `c\\|d` |"));
    });

    await check("code titles, exact copy, wrap and text direction work inside the question form", async () => {
      const code = lines("\tconst source = " + JSON.stringify("x".repeat(175)) + ";  ", "", "  ");
      await render(lines("`LTR_code` جملة عربية", "", "```ts\tfile=\"src/my file.ts\"",
        code, "```", "", "~~~gitignore", "# ignore this", "~~~"));
      const pre = "#first .md-code:first-of-type pre";
      await until(() => !!document.querySelectorAll("#first .md-code pre code")[1]?.querySelector(".hljs-comment"));
      const block = "#first .md-code[data-language='ts']";
      assert.equal(await text(`${block} pre code`), code);
      assert.equal(await page(() => getComputedStyle(document.querySelector("#first p")).direction), "rtl");
      assert.equal(await page(() => getComputedStyle(document.querySelector("#first p code")).direction), "ltr");
      assert.equal(await page((s) => getComputedStyle(document.querySelector(s)).unicodeBidi, `${block} pre code`), "plaintext");
      await click(`${block} .conversation-file-link`, "src/my file.ts");
      assert.equal(await page(() => window.markdownFixture.opened.at(-1)), "src/my file.ts");
      await click(`${block} button`, "Copy code");
      await until(() => document.querySelector("[role=status]")?.textContent === "Copied");
      assert.equal(await page(() => window.markdownFixture.clipboard.at(-1)), code);
      assert.equal(await page((s) => document.querySelector(s).scrollWidth > document.querySelector(s).clientWidth, pre), true);
      await click(`${block} button`, "Wrap lines");
      assert.equal(await page((s) => getComputedStyle(document.querySelector(s)).whiteSpace, `${block} pre code`), "pre-wrap");
      assert.equal(await page((s) => document.querySelector(s).scrollWidth === document.querySelector(s).clientWidth, pre), true);
      assert.equal(await page(() => window.markdownFixture.submissions()), 0);
    });

    await check("blocked clipboard fallback preserves selection and reports both outcomes", async () => {
      await render(lines("Copy this selection.", "", "```text", "  exact  ", "```"));
      await page(() => {
        window.savedClipboard = navigator.clipboard;
        window.savedExecCommand = document.execCommand;
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
        document.execCommand = (command) => {
          const active = document.activeElement;
          const event = new ClipboardEvent("copy", { clipboardData: new DataTransfer() });
          active.dispatchEvent(event);
          window.markdownFixture.clipboard.push(event.clipboardData.getData("text/plain"));
          return command === "copy" && active.classList.contains("md-clipboard-fallback");
        };
        const button = document.querySelector("button[aria-label='Copy code']");
        button.focus();
        getSelection().setBaseAndExtent(document.querySelector("#first p").firstChild, 5,
          document.querySelector("#first p").firstChild, 9);
      });
      try {
        await click("button", "Copy code");
        await until(() => document.querySelector("[role=status]")?.textContent === "Copied");
        assert.equal(await page(() => window.markdownFixture.clipboard.at(-1)), "  exact  ");
        assert.equal(await page(() => getSelection().toString()), "this");
        assert.equal(await page(() => document.activeElement.getAttribute("aria-label")), "Copy code");
        await page(() => { document.execCommand = () => false; });
        await click("button", "Copy code");
        await until(() => document.querySelector("[role=status]")?.textContent === "Couldn’t copy");
      } finally {
        await page(() => {
          Object.defineProperty(navigator, "clipboard", { configurable: true, value: window.savedClipboard });
          document.execCommand = window.savedExecCommand;
        });
      }
    });

    await check("incremental parsing reuses closed blocks without splitting quotes or fences", async () => {
      assert.deepEqual(await page(() => {
        const { compileDocument } = window.markdownFixture;
        const a = compileDocument("First\n\n> quoted\n>\n> text\n\n```ts\nconst n", true);
        const b = compileDocument(a.text + " = 1;\n\n```", true, a);
        const c = compileDocument("Different", true, b);
        return [a.blocks.length, b.blocks.length, a.blocks[0] === b.blocks[0],
          a.blocks[1] === b.blocks[1], a.blocks[2] === b.blocks[2], c.blocks.length];
      }), [3, 3, true, true, false, 1]);
    });

    await check("streamed code waits for a valid closer and keeps the existing frame", async () => {
      const open = lines("Prior paragraph.", "", "````ts", "const amount = 5;", "```", "~~~");
      await render(open, { streaming: true });
      assert.equal(await text("[data-code-streaming] pre code"), lines("const amount = 5;", "```", "~~~"));
      assert.equal(await page(() => !!document.querySelector("[data-code-streaming] .hljs-keyword")), false);
      await page(() => { window.previousCodeFrame = document.querySelector(".md-code"); });
      await render(`${open}\n` + "````", { streaming: true });
      await until(() => !!document.querySelector(".md-code .hljs-keyword"));
      assert.equal(await page(() => document.querySelector(".md-code") === window.previousCodeFrame), true);
      assert.equal(await page(() => !!document.querySelector("[data-code-streaming]")), false);
      for (const closed of [
        "> ~~~ts\r\n> const x = 1;\r\n> ~~~\r",
        "- ```ts\n  const x = 1;\n  ```",
        "  ```ts\n  const x = 1;\n  ```",
      ]) {
        await render(closed, { streaming: true });
        assert.equal(await page(() => !!document.querySelector("[data-code-streaming]")), false, closed);
      }
    });

    await check("late reference definitions resolve across fences and blank lines without stale links", async () => {
      const source = lines("See [the result][reference][^note].", "", "1. ~~~ts", "   const x = 1;", "   ~~~", "");
      await render(source, { streaming: true });
      assert.equal(await page(() => document.querySelectorAll("#first .md a, #first .conversation-file-link").length), 0);
      await page(() => { window.priorParagraph = document.querySelector("#first .md > p"); });
      await render(`${source}\n> [reference]: docs/result.md#L9\n\n[^note]: A late note.`, { streaming: true });
      assert.equal(await page(() => document.querySelector("#first .md > p") === window.priorParagraph), true);
      await click(".conversation-file-link", "the result");
      assert.equal(await page(() => window.markdownFixture.opened.at(-1)), "docs/result.md:9");
      assert.equal(await text(".md-footnotes p"), "A late note.");
      const partial = "Literal fallback `src/main.ts:";
      await render(partial, { streaming: true });
      assert.equal(await text("#first p"), "Literal fallback ");
      await render(partial);
      assert.equal(await text("#first p"), partial);
      await render("See /tmp/report.rs:1", { streaming: true });
      assert.equal(await page(() => !!document.querySelector(".conversation-file-link")), false);
      await render("See /tmp/report.rs:12, done.", { streaming: true });
      await click(".conversation-file-link", "/tmp/report.rs:12");
      assert.equal(await page(() => window.markdownFixture.opened.at(-1)), "/tmp/report.rs:12");
    });

    await check("structural whitespace is removed recursively without joining inline words", async () => {
      await render(lines(
        "<details open>", "<summary>Report</summary>", "<strong>two</strong> <em>words</em>", "</details>", "",
        "> First", ">", "> Second", "", "| A | B |", "|---|---|", "| 1 | 2 |", "", "Note[^1]", "", "[^1]: Body",
      ));
      assert.equal(await text("details"), "Reporttwo words");
      assert.deepEqual(await page(() => {
        const blocks = document.querySelectorAll("#first :is(details, blockquote, table, thead, tbody, tr, section, ol, li)");
        return [...blocks].filter(el => [...el.childNodes].some(node =>
          node.nodeType === Node.TEXT_NODE && /^\s+$/.test(node.data) && node.data.includes("\n")
        )).map(el => el.tagName);
      }), []);
    });

    await check("loose list markers align with paragraphs and nested bullets keep only authored breaks", async () => {
      const source = lines("1. 首项", "", "   - 子项", "     手动换行", "     - **强调** *斜体*", "", "2. 末项");
      for (const scope of ["qa-question-full", "user-message", "qa-answer-body"]) {
        await render(source, { streaming: scope === "user-message" });
        const layout = await page((scope) => {
          const host = document.querySelector("#first");
          host.classList.add(scope);
          try {
            const md = host.querySelector(".md");
            const items = [...md.querySelectorAll("ol > li")];
            const nested = [...md.querySelectorAll("li > ul")];
            return {
              whiteSpace: getComputedStyle(md).whiteSpace,
              firstNodes: items.map(li => li.firstChild.nodeName),
              paragraphMargins: getComputedStyle(items[1].firstElementChild).marginBlock,
              offsets: items.map(li => Math.abs(li.querySelector(":scope > p").getBoundingClientRect().top
                - li.getBoundingClientRect().top)),
              margins: nested.map(ul => getComputedStyle(ul).marginBlock),
              child: nested[0].firstElementChild.firstChild.textContent,
              grandchild: nested[1].textContent,
              itemSpace: getComputedStyle(nested[0].firstElementChild).whiteSpace,
            };
          } finally {
            host.classList.remove(scope);
          }
        }, scope);
        assert.deepEqual(layout.firstNodes, ["P", "P"], scope);
        assert.ok(layout.offsets.every(delta => delta < 6), JSON.stringify(layout));
        assert.equal(layout.whiteSpace, "normal");
        assert.equal(layout.paragraphMargins, "0px");
        assert.deepEqual(layout.margins, ["4px", "4px"]);
        assert.equal(layout.child, "子项\n手动换行");
        assert.equal(layout.grandchild, "强调 斜体");
        if (scope !== "qa-question-full") assert.equal(layout.itemSpace, "pre-wrap");
      }
    });

    await check("ordered lists keep long file links inline with their trailing text", async () => {
      const path = "/Users/bytedance/.agenta/scratch/2026-12-16/very-long-session-name/agenta-elicitation.md";
      await render(`1. ${path}  这个问题也要解决一下`);
      const geometry = await page(() => {
        const link = document.querySelector("#first li .conversation-file-link");
        if (!link) return null;
        const item = link.closest("li");
        const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
        let trailing;
        while (walker.nextNode()) {
          if (walker.currentNode.textContent.includes("这个问题也要解决一下")) {
            trailing = walker.currentNode;
            break;
          }
        }
        if (!trailing) return null;
        const range = document.createRange();
        range.selectNodeContents(trailing);
        const rects = [...link.getClientRects()];
        return {
          tag: link.tagName,
          text: link.textContent,
          rectCount: rects.length,
          lastTop: rects.at(-1)?.top,
          trailingTop: range.getBoundingClientRect().top,
          itemTop: item.getBoundingClientRect().top,
        };
      });
      assert.ok(geometry, "expected a rendered file link");
      assert.equal(geometry.tag, "SPAN");
      assert.equal(geometry.text, path);
      assert.ok(geometry.rectCount > 1, `expected a wrapped inline link: ${JSON.stringify(geometry)}`);
      assert.ok(Math.abs(geometry.trailingTop - geometry.lastTop) <= 2,
        `expected trailing text on the link's last line: ${JSON.stringify(geometry)}`);
      assert.ok(geometry.lastTop > geometry.itemTop,
        `expected the link to wrap below the first line: ${JSON.stringify(geometry)}`);
      await click("#first li .conversation-file-link", path);
      assert.equal(await page(() => window.markdownFixture.opened.at(-1)), path);
    });

    await check("links and images route to the file callback only when appropriate", async () => {
      const source = lines(
        "`Makefile:7-9` · [Local](file://localhost/tmp/notes%20here.md?x=1#L2C3) · ![Plot](sandbox:/mnt/data/one%23two.png)",
        "", "A (/tmp/a(b).rs:12), /workspaces/app/[id].tsx。然后 /api/v1/status.json",
        "", "[`src/inside.ts` ![icon](local.png)](https://example.org/guide) ![Remote](https://example.org/pixel.png)",
        "", "[Bad](javascript:alert%281%29) [Bad share](file://remote/file.md) [No host](//other.test/a.ts)",
        "", "<img src='https://example.org/raw.png' onerror='window.unsafe=true'>",
      );
      await render(source);
      const selectors = ".conversation-file-link";
      await click(selectors, "Makefile:7-9");
      await click(selectors, "Local");
      await click(selectors, "Plot");
      await click(selectors, "/tmp/a(b).rs:12");
      await click(selectors, "/workspaces/app/[id].tsx");
      assert.deepEqual(await page(() => window.markdownFixture.opened.slice(-5)), [
        "Makefile:7", "file:///tmp/notes%20here.md:2:3", "/mnt/data/one#two.png",
        "/tmp/a(b).rs:12", "/workspaces/app/[id].tsx",
      ]);
      assert.deepEqual(await page(() => {
        const link = document.querySelector("#first a[href='https://example.org/guide']");
        return [link.target, link.rel, link.querySelectorAll("button").length];
      }), ["_blank", "noreferrer noopener", 0]);
      assert.equal(await page(() => [...document.querySelectorAll("#first a")]
        .some((link) => ["Bad", "Bad share", "No host"].includes(link.textContent))), false);
      assert.equal(await page(() => document.querySelectorAll("#first img").length), 0);
      assert.equal(await page(() => window.unsafe), undefined);
      await render(source, { plain: true });
      assert.equal(await page(() => document.querySelectorAll(".conversation-file-link").length), 0);
      assert.match(await text("#first p"), /Plot/);
      assert.deepEqual(requests, []);
    });

    await check("bare URLs stop before CJK punctuation and inline code across paragraphs, tables, footnotes, and streaming", async () => {
      const exactMessage =
        "已创建新服务与 PSM `ecom.mixinfer.qwen4_35b_a3b_sft_1214`（服务详情：https://ml.tiktok-row.net/deployment/serviceList/service/detail/ecom.mixinfer.qwen4_35b_a3b_sft_1214），`Aliyun_VA` 镜像正在构建中（`job_id=189882333`，构建日志：https://cloud-i18n.bytedance.net/bytebuild/log/36858343）。";
      await render(exactMessage);
      assert.deepEqual(
        await page(() => [...document.querySelectorAll("#first a")].map((a) => [a.getAttribute("href"), a.textContent])),
        [
          [
            "https://ml.tiktok-row.net/deployment/serviceList/service/detail/ecom.mixinfer.qwen4_35b_a3b_sft_1214",
            "https://ml.tiktok-row.net/deployment/serviceList/service/detail/ecom.mixinfer.qwen4_35b_a3b_sft_1214",
          ],
          [
            "https://cloud-i18n.bytedance.net/bytebuild/log/36858343",
            "https://cloud-i18n.bytedance.net/bytebuild/log/36858343",
          ],
        ],
      );
      assert.deepEqual(
        await page(() => [...document.querySelectorAll("#first code")].map((c) => [c.textContent, !!c.closest("a")])),
        [
          ["ecom.mixinfer.qwen4_35b_a3b_sft_1214", false],
          ["Aliyun_VA", false],
          ["job_id=189882333", false],
        ],
      );
      const paragraphText = await text("#first p");
      assert.equal(paragraphText.includes("），Aliyun_VA 镜像"), true);
      assert.equal(paragraphText.endsWith("）。"), true);

      await render("参考 https://example.com/a），`src/main.ts`");
      assert.deepEqual(
        await page(() => [...document.querySelectorAll("#first a")].map((a) => a.getAttribute("href"))),
        ["https://example.com/a"],
      );
      await click("#first .conversation-file-link", "src/main.ts");
      assert.equal(await page(() => window.markdownFixture.opened.at(-1)), "src/main.ts");

      await render(lines(
        "见脚注[^u]。", "",
        "[^u]: 详情：https://example.com/note），`note_code`", "",
        "| 链接 | 状态 |",
        "| --- | --- |",
        "| https://a.com/x），`foo` | ok |",
      ));
      assert.equal(await page(() => document.querySelector("#first .md-footnotes a")?.getAttribute("href")), "https://example.com/note");
      assert.equal(await text("#first .md-footnotes code"), "note_code");
      assert.equal(await page(() => document.querySelector("#first table a")?.getAttribute("href")), "https://a.com/x");
      assert.equal(await text("#first table code"), "foo");
      await click("button", "Copy table as Markdown");
      await until(() => window.markdownFixture.clipboard.at(-1)?.startsWith("| 链接"));
      assert.equal(
        await page(() => window.markdownFixture.clipboard.at(-1)),
        lines("| 链接 | 状态 |", "| --- | --- |", "| [https://a.com/x](https://a.com/x)），`foo` | ok |"),
      );

      await render(lines(
        "```txt",
        "https://example.com/fenced），`foo`",
        "```",
        "",
        "    https://example.com/indented），`bar`",
      ));
      assert.deepEqual(
        await page(() => [...document.querySelectorAll("#first .md-code pre code")].map((c) => c.textContent)),
        ["https://example.com/fenced），`foo`", "https://example.com/indented），`bar`"],
      );

      await render("需要已在 `https://huggingface.co/audnai/penclaw-Ergo-unrestricted` 申请，对比 `curl https://example.com` 和 `https://user:pass@example.com`");
      assert.deepEqual(
        await page(() => [...document.querySelectorAll("#first a.md-inline-code-link")].map((a) => [
          a.getAttribute("href"), a.target, a.rel, a.querySelector("code")?.textContent,
        ])),
        [[
          "https://huggingface.co/audnai/penclaw-Ergo-unrestricted",
          "_blank",
          "noreferrer noopener",
          "https://huggingface.co/audnai/penclaw-Ergo-unrestricted",
        ]],
      );
      assert.equal(await page(() => [...document.querySelectorAll("#first code")].filter((c) => !c.closest("a")).length), 2);
      assert.deepEqual(
        await page(() => [...document.querySelectorAll("#first code")].filter((c) => !c.closest("a")).map((c) => c.textContent)),
        ["curl https://example.com", "https://user:pass@example.com"],
      );

      await render("参考 https://example.com/a），`Aliyun_VA", { streaming: true });
      assert.deepEqual(
        await page(() => [...document.querySelectorAll("#first a")].map((a) => a.getAttribute("href"))),
        ["https://example.com/a"],
      );
      assert.equal(await text("#first p"), "参考 https://example.com/a），");
    });
    assert.deepEqual(errors, []);
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(() => {
  rmSync(profile, { recursive: true, force: true });
  app.exit(0);
}).catch((error) => {
  console.error(error);
  rmSync(profile, { recursive: true, force: true });
  app.exit(1);
});
