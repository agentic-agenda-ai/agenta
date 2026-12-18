// Run with AGENTA_AGENTAD_BIN pointing at the build under test.
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join, resolve } = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { isArtifactFrameNavigation } = require("../electron/artifact-frame.cjs");
const home = fs.mkdtempSync(join(require("node:os").tmpdir(), "agenta-frame-"));
app.setPath("userData", home);
let daemon;

async function run() {
  app.dock?.hide();
  const bin = process.env.AGENTA_AGENTAD_BIN || resolve(__dirname, "../../target/debug/agentad");
  daemon = spawn(bin, ["--home", home, "--port", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise((ok, fail) => {
    daemon.once("error", fail);
    daemon.once("exit", () => fail(Error("daemon exited")));
    createInterface({ input: daemon.stdout }).on("line", line => {
      if (line.startsWith("AGENTAD_READY ")) ok(JSON.parse(line.slice(14)).port);
    });
  });
  const token = fs.readFileSync(join(home, "auth.token"), "utf8").trim();
  const rpc = async (method, params = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    });
    const reply = await response.json();
    assert.ifError(reply.error);
    return reply.result;
  };
  await rpc("app.completeOnboarding", { runtime: "fake", model: "fake-smart", effort: "medium", agentName: "Preview" });
  const { assetToken, agents } = await rpc("app.bootstrap");
  const session = await rpc("session.create", { agentId: agents[0].id, temporaryWorkspace: true, initialPrompt: "fixture" });
  const dir = join(session.worktreePath, "charts");
  fs.mkdirSync(dir);
  const file = "charts/测试 report.html";
  const sample = join(__dirname, "fixtures/artifact-golden/workspace/diagnostics/golden-20261218/diagrams");
  for (const name of ["fig1.png", "fig1.svg"]) fs.copyFileSync(join(sample, name), join(dir, name));
  fs.truncateSync(join(dir, "fig1.png"), 6 * 1024 * 1024);
  fs.writeFileSync(join(dir, "data.json"), '{"answer":42}');
  fs.writeFileSync(join(dir, "style.css"), "body { color: rgb(7, 8, 9) }");
  fs.writeFileSync(join(dir, "test.js"), "window.loaded = true");
  fs.writeFileSync(join(session.worktreePath, file), " ".repeat(600000) + `
    <link rel="stylesheet" href="./style.css">
    <img src="fig1.png"><img src="./fig1.svg"><script src="test.js"></script>
    <script>onload = async () => {
      let parentBlocked = false;
      try { parent.document.body } catch { parentBlocked = true; }
      const data = await fetch("data.json").then(r=>r.json()).catch(()=>null);
      const blocked = await fetch("/rpc",{method:"POST"}).then(()=>false,()=>true);
      parent.postMessage({parentBlocked,blocked,data,script:!!window.loaded,style:getComputedStyle(document.body).color,
        images:Array.from(document.images,i=>i.complete && i.naturalWidth>0),
        isolated:!window.agenta && !window.require && self.origin === "null"},"*");
      location.href = "/rpc";
    }</script>`);
  const { build } = await import("vite");
  await build({ root: resolve(__dirname, ".."), logLevel: "error", build: {
    lib: { entry: resolve(__dirname, "../src/lib/html-preview.ts"), name: "Preview", formats: ["iife"], fileName: () => "url.js" },
    outDir: join(home, "fixture"),
  }});
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  const wc = win.webContents;
  require("../electron/artifact-frame.cjs").registerArtifactResources(wc.session, () => port);
  const denied = [];
  wc.on("will-frame-navigate", event => {
    if (!event.isMainFrame && !isArtifactFrameNavigation(event, port, wc.mainFrame)) {
      denied.push(new URL(event.url).pathname === "/rpc" ? "rpc" : "other");
      event.preventDefault();
    }
  });
  wc.on("console-message", ({message}) => {
    if (message.includes("ERR_")) console.error(message.replace(/\.preview\/[^ ]+/g, "[redacted]"));
  });
  fs.writeFileSync(join(home, "fixture/index.html"), '<script src="url.js"></script><body>');
  await win.loadFile(join(home, "fixture/index.html"));
  const url = await wc.executeJavaScript(`Preview.htmlPreviewUrl(...${JSON.stringify([{port,token:assetToken},session.id,file])})`);
  assert(!url.includes(token) && !url.includes(assetToken));
  const result = await wc.executeJavaScript(`new Promise((resolve,reject)=>{
    const frame = document.createElement('iframe');
    frame.sandbox = 'allow-scripts';
    frame.referrerPolicy = 'no-referrer';
    frame.src = ${JSON.stringify(url)};
    window.onmessage=e=>{if(e.source===frame.contentWindow)resolve(e.data)};
    document.body.append(frame);
    setTimeout(()=>reject(Error("report did not load")),8000);
  })`);
  assert.deepEqual(result, { parentBlocked:true, blocked:true, data:{answer:42}, script:true, style:"rgb(7, 8, 9)", images:[true,true], isolated:true });
  assert.deepEqual(denied, ["rpc"]);
  console.log("PASS real daemon >512KiB HTML, relative PNG/SVG/JS/JSON/CSS, opaque origin and blocked RPC/navigation");
}

app.whenReady().then(run).then(() => finish(0), error => { console.error(error); finish(1); });
async function finish(code) {
  if (daemon?.pid && daemon.exitCode === null) {
    const exited = require("node:events").once(daemon, "exit");
    daemon.kill();
    await exited;
  }
  fs.rmSync(home, { recursive: true, force: true });
  app.exit(code);
}
