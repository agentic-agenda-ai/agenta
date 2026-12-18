// Phase 1 golden regression for Markdown artifacts: real ArtifactPreview DOM,
// real PNG/SVG/WebP decoding, a local read-only asset route mock, and no external network.
const assert = require("node:assert/strict");
const { createServer, get: httpGet } = require("node:http");
const { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, extname, join, posix, resolve, sep } = require("node:path");
const { fileURLToPath } = require("node:url");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-artifact-golden-"));
app.setPath("userData", profile);

const FIXTURE_ROOT = join(__dirname, "fixtures", "artifact-golden");
const ROOTS = {
  workspace: join(FIXTURE_ROOT, "workspace"),
  antigravity: join(FIXTURE_ROOT, "antigravity"),
};
const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const ASSET_TOKEN = "golden-asset-token-4f8c2a";
const RPC_TOKEN = "golden-rpc-token-9b1d7e";
const REPORT_DIR = "diagnostics/golden-20261218";
const REPORT_PATH = REPORT_DIR + "/REPORT.md";
// The optional live report uses a separate virtual directory so real assets
// never mix with the committed synthetic fixtures.
const OPTIONAL_DIR = "diagnostics/golden-live-20261218";
const OPTIONAL_REPORT_PATH = OPTIONAL_DIR + "/REPORT.md";
const IMAGE_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
};
const ALLOWED_ORIGINS = new Set([
  "null",
  "file://",
  "http://127.0.0.1:5173",
  "http://localhost:5173",
  "http://127.0.0.1:4173",
  "http://localhost:4173",
]);
const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

function loadOptionalReport() {
  // Optional read-only live run via AGENTA_GOLDEN_REPORT. The real path and file
  // stay in the caller's environment and are never copied into the repository.
  const requested = process.env.AGENTA_GOLDEN_REPORT;
  if (!requested) return undefined;
  const absolute = resolve(requested);
  const content = readFileSync(absolute, "utf8");
  const root = realpathSync(dirname(absolute));
  return { content, root };
}

function localReportAssets(report) {
  const refs = [];
  const markdownImage = /!\[[^\]]*\]\((?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\)/g;
  const htmlImage = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  for (const match of report.content.matchAll(markdownImage)) refs.push(match[1] ?? match[2]);
  for (const match of report.content.matchAll(htmlImage)) refs.push(match[1] ?? match[2]);
  const assets = new Map();
  for (const ref of refs) {
    const raw = String(ref).replace(/^<|>$/g, "");
    if (/^(?:https?:|data:|file:|\/|#)/i.test(raw)) continue;
    let decoded = raw.split(/[?#]/, 1)[0];
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Keep the raw reference when it is not valid percent encoding.
    }
    const candidate = resolve(report.root, decoded);
    let real;
    try {
      real = realpathSync(candidate);
    } catch {
      continue;
    }
    if (!real.startsWith(report.root + sep) || !statSync(real).isFile()) continue;
    if (!IMAGE_MIME[extname(real).toLowerCase()]) continue;
    const rel = real.slice(report.root.length + 1).split(sep).join("/");
    assets.set(rel, { rel, resolved: OPTIONAL_DIR + "/" + rel });
  }
  return [...assets.values()];
}

function createAssetServer(optionalReport) {
  const log = [];
  const realRoots = {
    workspace: realpathSync(ROOTS.workspace),
    antigravity: realpathSync(ROOTS.antigravity),
  };

  // Mirrors GET /artifacts/{session_id}/{source}/{*path}?token=...&basePath=...
  // and its shared lexical resolver. CORS echoes the file:// renderer's null origin.
  function within(root, candidate) {
    return candidate === root || candidate.startsWith(root + sep);
  }

  function mimeFor(file) {
    return IMAGE_MIME[extname(file).toLowerCase()];
  }

  function resolveAsset(source, requestedPath, basePath) {
    const root = realRoots[source];
    if (!root) return undefined;
    const decoded = requestedPath.replace(/\\/g, "/");
    if (!decoded || decoded.includes("\0")) return undefined;

    let absoluteCandidate;
    if (decoded.startsWith("file://")) {
      try {
        absoluteCandidate = fileURLToPath(decoded);
      } catch {
        return undefined;
      }
    } else if (decoded.startsWith("/")) {
      absoluteCandidate = decoded;
    }
    if (absoluteCandidate) {
      let real;
      try {
        real = realpathSync(absoluteCandidate);
      } catch {
        return undefined;
      }
      if (!within(root, real)) return undefined;
      const relParts = real.slice(root.length + 1).split(sep).filter(Boolean);
      if (source === "workspace" && relParts.some((part) => part.toLowerCase() === ".git")) return undefined;
      const mime = mimeFor(real);
      if (!mime || !statSync(real).isFile()) return undefined;
      return { file: real, mime, resolvedPath: relParts.join("/") };
    }

    const parts = [];
    if (basePath) {
      const normalizedBase = posix.normalize(basePath.replace(/\\/g, "/"));
      if (normalizedBase.startsWith("/") || normalizedBase.includes("://") ||
          normalizedBase === ".." || normalizedBase.startsWith("../")) {
        return undefined;
      }
      if (optionalReport && source === "workspace" &&
          (normalizedBase === OPTIONAL_DIR || normalizedBase.startsWith(OPTIONAL_DIR + "/"))) {
        const baseDirRel = posix.dirname(normalizedBase);
        const relDir = baseDirRel === OPTIONAL_DIR ? "" : baseDirRel.slice(OPTIONAL_DIR.length + 1);
        const overlayParts = relDir ? relDir.split("/").filter(Boolean) : [];
        for (const segment of decoded.split("/")) {
          if (!segment || segment === ".") continue;
          if (segment === "..") {
            if (!overlayParts.length) return undefined;
            overlayParts.pop();
          } else {
            overlayParts.push(segment);
          }
        }
        if (!overlayParts.length || overlayParts.some((part) => part.toLowerCase() === ".git")) return undefined;
        const overlay = join(optionalReport.root, ...overlayParts);
        let realOverlay;
        try {
          realOverlay = realpathSync(overlay);
        } catch {
          return undefined;
        }
        if (!within(optionalReport.root, realOverlay) || !statSync(realOverlay).isFile()) return undefined;
        const mime = mimeFor(realOverlay);
        if (!mime) return undefined;
        return { file: realOverlay, mime, resolvedPath: OPTIONAL_DIR + "/" + overlayParts.join("/") };
      }
      const baseDirRel = posix.dirname(normalizedBase);
      if (baseDirRel !== ".") {
        const baseDirAbs = join(root, ...baseDirRel.split("/"));
        let realBaseDir;
        try {
          realBaseDir = realpathSync(baseDirAbs);
        } catch {
          return undefined;
        }
        if (!within(root, realBaseDir) || !statSync(realBaseDir).isDirectory()) return undefined;
        parts.push(...realBaseDir.slice(root.length + 1).split(sep).filter(Boolean));
      }
    }
    for (const segment of decoded.split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === "..") {
        if (!parts.length) return undefined;
        parts.pop();
      } else {
        parts.push(segment);
      }
    }
    if (!parts.length) return undefined;
    if (source === "workspace" && parts.some((part) => part.toLowerCase() === ".git")) return undefined;
    const resolvedRel = parts.join("/");

    let candidateFile;
    const candidate = join(root, ...parts);
    try {
      const real = realpathSync(candidate);
      if (!within(root, real) || !statSync(real).isFile()) return undefined;
      candidateFile = real;
    } catch {
      return undefined;
    }
    const mime = mimeFor(candidateFile);
    if (!mime) return undefined;
    return { file: candidateFile, mime, resolvedPath: resolvedRel };
  }

  const server = createServer((req, res) => {
    const entry = {
      method: req.method,
      url: req.url,
      origin: req.headers.origin ?? null,
      allowOrigin: null,
      sessionId: null,
      source: null,
      token: null,
      basePath: null,
      requestedPath: null,
      resolvedPath: null,
      mime: null,
      status: 0,
    };
    log.push(entry);
    const origin = req.headers.origin;
    const originAllowed = !origin || ALLOWED_ORIGINS.has(origin);
    const corsHeaders = origin && originAllowed ? {
      "Access-Control-Allow-Origin": origin,
      "Vary": "Origin",
    } : {};
    if (origin && originAllowed) entry.allowOrigin = origin;
    const finish = (status, headers = {}, body = "") => {
      entry.status = status;
      res.writeHead(status, {
        "Content-Length": Buffer.byteLength(body),
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
        ...corsHeaders,
        ...headers,
      });
      res.end(body);
    };
    let url;
    try {
      url = new URL(req.url, "http://127.0.0.1");
    } catch {
      return finish(400, {}, "bad request");
    }
    entry.token = url.searchParams.get("token");
    entry.basePath = url.searchParams.get("basePath");
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      return finish(400, {}, "bad request");
    }
    if (decodedPath.startsWith("/artifacts/")) {
      const rest = decodedPath.slice("/artifacts/".length).split("/");
      const [sessionId, source, ...segments] = rest;
      entry.sessionId = sessionId;
      entry.source = source;
      entry.requestedPath = segments.join("/");
    }
    if (!originAllowed || entry.token !== ASSET_TOKEN) return finish(401, {}, "unauthorized");
    if (req.method === "OPTIONS") {
      return finish(204, {
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "*",
      });
    }
    if (req.method !== "GET") return finish(405, {}, "method not allowed");
    if (!decodedPath.startsWith("/artifacts/") || entry.sessionId !== SESSION_ID ||
        !Object.hasOwn(ROOTS, entry.source) || !entry.requestedPath) {
      return finish(404, {}, "not found");
    }
    const asset = resolveAsset(entry.source, entry.requestedPath, entry.basePath);
    if (!asset) return finish(404, {}, "not found");
    entry.resolvedPath = asset.resolvedPath;
    entry.mime = asset.mime;
    let bytes;
    try {
      bytes = readFileSync(asset.file);
    } catch {
      return finish(404, {}, "not found");
    }
    return finish(200, {
      "Content-Type": asset.mime,
      "Cross-Origin-Resource-Policy": "same-site",
      ...(asset.mime === "image/svg+xml" ? { "Content-Security-Policy": SVG_CSP } : {}),
    }, bytes);
  });
  return { server, log };
}

function httpRequest(url, headers = {}) {
  return new Promise((resolveRequest, reject) => {
    const request = httpGet(url, { headers }, (response) => {
      response.resume();
      response.on("end", () => resolveRequest({ status: response.statusCode, headers: response.headers }));
    });
    request.on("error", reject);
  });
}

async function selfCheckAssetServer(port, log) {
  const base = "http://127.0.0.1:" + port;
  const pngPath = "/artifacts/" + SESSION_ID + "/workspace/" + REPORT_DIR + "/diagrams/fig1.png";
  const ok = await httpRequest(base + pngPath + "?token=" + ASSET_TOKEN, { Origin: "null" });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["content-type"], "image/png");
  assert.equal(ok.headers["access-control-allow-origin"], "null");
  assert.equal(ok.headers["x-content-type-options"], "nosniff");
  assert.equal(ok.headers["cross-origin-resource-policy"], "same-site");
  const unauthorized = await httpRequest(base + pngPath + "?token=" + RPC_TOKEN, { Origin: "null" });
  assert.equal(unauthorized.status, 401);
  const wrongSession = await httpRequest(
    base + "/artifacts/other-session/workspace/" + REPORT_DIR + "/diagrams/fig1.png?token=" + ASSET_TOKEN,
    { Origin: "null" });
  assert.equal(wrongSession.status, 404);
  const wrongSource = await httpRequest(
    base + "/artifacts/" + SESSION_ID + "/other/" + REPORT_DIR + "/diagrams/fig1.png?token=" + ASSET_TOKEN,
    { Origin: "null" });
  assert.equal(wrongSource.status, 404);
  const missing = await httpRequest(
    base + "/artifacts/" + SESSION_ID + "/workspace/diagrams/missing.png?token=" + ASSET_TOKEN +
    "&basePath=" + encodeURIComponent(REPORT_PATH), { Origin: "null" });
  assert.equal(missing.status, 404);
  const escape = await httpRequest(
    base + "/artifacts/" + SESSION_ID + "/workspace/..%2F..%2F..%2F..%2Fetc%2Fpasswd.png?token=" +
    ASSET_TOKEN + "&basePath=" + encodeURIComponent(REPORT_PATH), { Origin: "null" });
  assert.equal(escape.status, 404);
  const svg = await httpRequest(
    base + "/artifacts/" + SESSION_ID + "/workspace/" + REPORT_DIR + "/diagrams/fig1.svg?token=" + ASSET_TOKEN,
    { Origin: "null" });
  assert.equal(svg.status, 200);
  assert.equal(svg.headers["content-type"], "image/svg+xml");
  assert.match(svg.headers["content-security-policy"] || "", /default-src 'none'/);
  log.length = 0;
}

async function run() {
  app.dock?.hide();
  const optionalReport = loadOptionalReport();
  const asset = createAssetServer(optionalReport);
  await new Promise((resolveListen) => asset.server.listen(0, "127.0.0.1", resolveListen));
  const assetPort = asset.server.address().port;
  assert.ok(assetPort > 0);
  assert.notEqual(assetPort, 4719);
  await selfCheckAssetServer(assetPort, asset.log);

  const { build } = await import("vite");
  const outDir = join(profile, "renderer");
  await build({
    root: resolve(__dirname, ".."),
    logLevel: "error",
    build: { outDir, emptyOutDir: true },
    plugins: [{
      name: "artifact-golden-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/fixtures/artifact-golden/entry.tsx"),
      },
    }],
  });

  const win = new BrowserWindow({
    show: false,
    useContentSize: true,
    width: 1100,
    height: 2200,
    webPreferences: { backgroundThrottling: false },
  });
  const errors = [];
  const blockedRequests = [];
  const allowedRequests = [];
  const windowOpenAttempts = [];
  const blockedNavigations = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });
  win.webContents.setWindowOpenHandler((details) => {
    windowOpenAttempts.push(details.url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("file://")) {
      event.preventDefault();
      blockedNavigations.push(url);
    }
  });
  // Local token-bearing asset URLs are allowed; every other network request is
  // canceled so external image consent and links can never reach the internet.
  win.webContents.session.webRequest.onBeforeRequest(({ url }, reply) => {
    if (!/^(?:https?|wss?):/i.test(url)) {
      reply({});
      return;
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    const allowed = Boolean(parsed) &&
      parsed.protocol === "http:" &&
      parsed.hostname === "127.0.0.1" &&
      Number(parsed.port) === assetPort &&
      parsed.searchParams.get("token") === ASSET_TOKEN;
    if (allowed) {
      allowedRequests.push(url);
      reply({});
    } else {
      blockedRequests.push(url);
      reply({ cancel: true });
    }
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
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (await page(fn, ...args)) return;
      await delay(25);
    }
    const body = await page(() => document.body.innerText).catch(() => "");
    assert.fail("Timed out waiting for " + fn + " " + JSON.stringify(args) + "\n" + body + "\n" + errors.join("\n"));
  };
  const waitFor = async (predicate, label) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (predicate()) return;
      await delay(25);
    }
    assert.fail("Timed out waiting for " + label);
  };
  const check = async (name, verify) => {
    await verify();
    console.log("PASS " + name);
  };
  const artifact = (source, format, path, title) => ({
    source,
    format,
    path,
    title,
    updatedAt: "2026-12-18T08:00:00Z",
  });
  const waitForImage = async (alt) => {
    await until((alt) => {
      const img = [...document.querySelectorAll(".conversation-artifact-preview img")]
        .find((node) => node.alt === alt);
      if (!img) return false;
      img.scrollIntoView({ block: "center" });
      return img.complete && img.naturalWidth > 0;
    }, alt);
    return page((alt) => {
      const img = [...document.querySelectorAll(".conversation-artifact-preview img")]
        .find((node) => node.alt === alt);
      const url = new URL(img.src);
      return {
        complete: img.complete,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        alt: img.alt,
        width: img.getAttribute("width"),
        height: img.getAttribute("height"),
        className: img.className,
        pathname: decodeURIComponent(url.pathname),
        token: url.searchParams.get("token"),
        basePath: url.searchParams.get("basePath"),
        src: img.src,
        crossOrigin: img.crossOrigin,
        loading: img.loading,
      };
    }, alt);
  };
  const findNotice = async (needle) => {
    await until((needle) => [...document.querySelectorAll(".conversation-artifact-preview .md-image-notice")]
      .some((node) => node.checkVisibility({ visibilityProperty: true }) &&
        ((node.textContent || "").includes(needle) ||
          (node.getAttribute("title") || "").includes(needle))), needle);
    return page((needle) => {
      const node = [...document.querySelectorAll(".conversation-artifact-preview .md-image-notice")]
        .find((entry) => entry.checkVisibility({ visibilityProperty: true }) &&
          ((entry.textContent || "").includes(needle) ||
            (entry.getAttribute("title") || "").includes(needle)));
      return {
        text: node.textContent || "",
        title: node.getAttribute("title"),
        role: node.getAttribute("role"),
        buttons: [...node.querySelectorAll("button")]
          .map((button) => (button.textContent || button.getAttribute("aria-label") || "").trim()),
        codes: [...node.querySelectorAll("code")].map((code) => code.textContent),
      };
    }, needle);
  };
  const resolveCalls = () => page(() => window.artifactGolden.calls
    .filter((call) => call.method === "session.resolveFile")
    .map((call) => call.params));
  // Lazy images need to enter the hidden window's viewport before Chromium loads them.
  const revealAllImages = () => page(async () => {
    for (const img of document.querySelectorAll(".conversation-artifact-preview img")) {
      img.scrollIntoView({ block: "center" });
      await new Promise((done) => requestAnimationFrame(done));
    }
    return true;
  });

  try {
    await win.loadFile(join(outDir, "index.html"), {
      query: { port: String(assetPort), token: RPC_TOKEN },
    });
    await until(() => Boolean(window.artifactGolden) &&
      document.querySelector("#connection")?.textContent === "online" &&
      document.querySelector("#asset-token")?.textContent === window.artifactGolden.assetToken &&
      Boolean(document.querySelector(".conversation-artifact-preview")));

    await check("bootstrap asset token and ?port reach RPC and asset requests", async () => {
      const info = await page(() => ({
        socketUrls: window.artifactGolden.socketUrls,
        assetToken: document.querySelector("#asset-token")?.textContent,
        calls: window.artifactGolden.calls.map(({ method }) => method),
      }));
      assert.equal(info.assetToken, ASSET_TOKEN);
      assert.ok(info.calls.includes("app.bootstrap"));
      const expectedSocket = "ws://127.0.0.1:" + assetPort + "/ws?token=" + RPC_TOKEN;
      assert.ok(info.socketUrls.length >= 1);
      for (const url of info.socketUrls) {
        assert.equal(url, expectedSocket);
        assert.ok(!url.includes(ASSET_TOKEN));
      }
    });

    await check("golden report loads real PNG, SVG, WebP, HTML img, relative and spaced paths", async () => {
      await page(() => window.artifactGolden.reset());
      const logStart = asset.log.length;
      await page((next) => window.artifactGolden.render(next, window.artifactGolden.goldenReport),
        artifact("workspace", "markdown", REPORT_PATH, "Golden artifact report"));
      await until(() => (document.querySelector(".conversation-artifact-preview .md")?.textContent || "")
        .includes("Golden artifact report"));
      const previewCall = await page(() => window.artifactGolden.calls
        .find((call) => call.method === "session.artifactPreview"));
      assert.deepEqual(previewCall.params, {
        sessionId: SESSION_ID,
        path: REPORT_PATH,
        source: "workspace",
      });
      await revealAllImages();

      const figure1 = await waitForImage("Figure 1");
      assert.equal(figure1.complete, true);
      assert.equal(figure1.naturalWidth, 64);
      assert.equal(figure1.naturalHeight, 48);
      assert.equal(figure1.loading, "lazy");
      assert.equal(figure1.crossOrigin, "anonymous");
      assert.equal(figure1.token, ASSET_TOKEN);
      assert.equal(figure1.basePath, REPORT_PATH);
      assert.equal(figure1.pathname, "/artifacts/" + SESSION_ID + "/workspace/diagrams/fig1.png");

      const figure2 = await waitForImage("Figure 2");
      assert.equal(figure2.naturalWidth, 96);
      assert.equal(figure2.basePath, REPORT_PATH);
      assert.equal(figure2.pathname, "/artifacts/" + SESSION_ID + "/workspace/diagrams/fig2.png");

      const svg = await waitForImage("Figure 1 SVG");
      assert.equal(svg.naturalWidth, 120);
      assert.equal(svg.naturalHeight, 80);
      assert.equal(svg.basePath, REPORT_PATH);
      assert.equal(svg.pathname, "/artifacts/" + SESSION_ID + "/workspace/diagrams/fig1.svg");

      const spaced = await waitForImage("中文 空格");
      assert.equal(spaced.naturalWidth, 32);
      assert.equal(spaced.basePath, REPORT_PATH);
      assert.equal(spaced.pathname, "/artifacts/" + SESSION_ID + "/workspace/diagrams/图表 1.png");

      const sibling = await waitForImage("Sibling PNG");
      assert.equal(sibling.naturalWidth, 48);
      assert.equal(sibling.basePath, REPORT_PATH);
      assert.equal(sibling.pathname, "/artifacts/" + SESSION_ID + "/workspace/../sibling.png");

      const webp = await waitForImage("Sibling WebP");
      assert.ok(webp.naturalWidth > 0);
      assert.equal(webp.basePath, REPORT_PATH);
      assert.equal(webp.pathname, "/artifacts/" + SESSION_ID + "/workspace/../sibling.webp");

      const htmlImage = await waitForImage("chart");
      assert.equal(htmlImage.width, "480");
      assert.equal(htmlImage.complete, true);
      assert.ok(htmlImage.naturalWidth > 0);
      assert.equal(htmlImage.basePath, REPORT_PATH);
      assert.equal(htmlImage.pathname, "/artifacts/" + SESSION_ID + "/workspace/diagrams/fig1.png");

      const inlineHtml = await waitForImage("Inline chart");
      assert.equal(inlineHtml.width, "240");
      assert.ok(inlineHtml.naturalWidth > 0);
      assert.equal(inlineHtml.basePath, REPORT_PATH);

      const unsafe = await waitForImage("unsafe");
      assert.ok(unsafe.naturalWidth > 0);
      const safety = await page(() => ({
        unsafe: window.__goldenUnsafe,
        scripts: document.querySelectorAll(".conversation-artifact-preview .md script").length,
        eventAttributes: [...document.querySelectorAll(".conversation-artifact-preview img")]
          .flatMap((img) => [...img.attributes].map((attr) => attr.name))
          .filter((name) => name.toLowerCase().startsWith("on")),
      }));
      assert.equal(safety.unsafe, undefined);
      assert.equal(safety.scripts, 0);
      assert.deepEqual(safety.eventAttributes, []);

      const requests = asset.log.slice(logStart);
      for (const entry of requests) {
        assert.equal(entry.token, ASSET_TOKEN);
        assert.ok(entry.origin === null || entry.origin === "null" || entry.origin === "file://");
        assert.equal(entry.allowOrigin, entry.origin);
        if (String(entry.url).startsWith("/artifacts/")) {
          assert.equal(entry.sessionId, SESSION_ID);
          assert.equal(entry.source, "workspace");
        }
        if (entry.status === 200) {
          assert.ok(entry.resolvedPath && !entry.resolvedPath.startsWith("/") && !entry.resolvedPath.includes(".."));
          assert.equal(entry.basePath, REPORT_PATH);
        }
      }
      assert.ok(requests.some((entry) => entry.status === 200 &&
        (entry.origin === "null" || entry.origin === "file://")));
      assert.ok(requests.some((entry) => entry.status === 200 &&
        entry.resolvedPath === REPORT_DIR + "/diagrams/fig1.svg" && entry.mime === "image/svg+xml"));
      assert.ok(requests.some((entry) => entry.status === 200 &&
        entry.resolvedPath === REPORT_DIR + "/diagrams/图表 1.png"));
      assert.ok(requests.some((entry) => entry.status === 200 &&
        entry.resolvedPath === "diagnostics/sibling.png"));
      assert.ok(requests.some((entry) => entry.status === 200 &&
        entry.resolvedPath === "diagnostics/sibling.webp" && entry.mime === "image/webp"));
      assert.ok(requests.some((entry) => entry.status === 404 &&
        (entry.requestedPath === "diagrams/missing.png" || entry.requestedPath === "./diagrams/missing.png") &&
        entry.basePath === REPORT_PATH));
      assert.ok(requests.some((entry) => entry.status === 404 &&
        (entry.requestedPath === "../../../../etc/passwd.png" || String(entry.url).includes("passwd")) &&
        (entry.basePath === REPORT_PATH || String(entry.url).includes("basePath="))));
    });

    await check("broken and out-of-scope images show visible error placeholders", async () => {
      const missing = await findNotice("./diagrams/missing.png");
      assert.equal(missing.role, "status");
      assert.ok(missing.codes.includes("./diagrams/missing.png"));
      assert.ok(missing.text.includes("图片不可用"));
      assert.ok(missing.buttons.some((label) => label.includes("复制路径")));
      assert.ok(missing.buttons.some((label) => label.includes("打开文件")));

      const escape = await findNotice("../../../../etc/passwd.png");
      assert.equal(escape.role, "status");
      assert.ok(escape.codes.includes("../../../../etc/passwd.png"));
      assert.ok(escape.text.includes("图片不可用"));
      assert.ok(escape.buttons.some((label) => label.includes("复制路径")));

      const loaded = await page(() => [...document.querySelectorAll(".conversation-artifact-preview img")]
        .filter((img) => img.alt === "Missing" || img.alt === "Escape")
        .some((img) => img.complete && img.naturalWidth > 0 && img.checkVisibility({ visibilityProperty: true })));
      assert.equal(loaded, false);
    });

    await check("remote images wait for explicit consent and never reach the network automatically", async () => {
      const external = await findNotice("https://example.com/remote.png");
      assert.equal(external.title, "https://example.com/remote.png");
      assert.ok(external.text.includes("Remote"));
      assert.ok(external.buttons.some((label) => label.includes("加载外部图片")));
      assert.equal(blockedRequests.some((url) => url.includes("example.com/remote.png")), false);
      const externalImgs = await page(() => [...document.querySelectorAll(".conversation-artifact-preview img")]
        .filter((img) => img.src.includes("example.com/remote.png")).length);
      assert.equal(externalImgs, 0);

      await page(() => {
        const notice = [...document.querySelectorAll(".conversation-artifact-preview .md-image-notice")]
          .find((node) => node.getAttribute("title") === "https://example.com/remote.png");
        notice.scrollIntoView({ block: "center" });
        const button = [...notice.querySelectorAll("button")]
          .find((node) => (node.textContent || "").includes("加载外部图片"));
        button.click();
      });
      await waitFor(() => blockedRequests.includes("https://example.com/remote.png"),
        "external image request attempt");
      const failed = await findNotice("https://example.com/remote.png");
      assert.equal(failed.role, "status");
      assert.ok(failed.codes.includes("https://example.com/remote.png"));
      assert.ok(failed.text.includes("图片不可用"));
      const loaded = await page(() => [...document.querySelectorAll(".conversation-artifact-preview img")]
        .some((img) => img.src.includes("example.com/remote.png") && img.complete && img.naturalWidth > 0));
      assert.equal(loaded, false);
    });

    await check("external links open safely without navigating the fixture", async () => {
      const anchor = await page(() => {
        const link = document.querySelector('.conversation-artifact-preview .md a[href="https://example.com/guide"]');
        if (!link) return null;
        return {
          target: link.target,
          rel: link.rel,
          text: link.textContent,
          href: link.getAttribute("href"),
        };
      });
      assert.ok(anchor, "expected external guide link");
      assert.equal(anchor.target, "_blank");
      assert.match(anchor.rel, /\bnoreferrer\b/);
      assert.match(anchor.rel, /\bnoopener\b/);
      assert.equal(anchor.text, "External guide");
      await page(() => document
        .querySelector('.conversation-artifact-preview .md a[href="https://example.com/guide"]').click());
      await waitFor(() => windowOpenAttempts.includes("https://example.com/guide") ||
        blockedNavigations.includes("https://example.com/guide"), "external link interception");
      assert.equal(blockedRequests.some((url) => url.includes("example.com/guide")), false);
      const location = await page(() => window.location.href);
      assert.ok(location.startsWith("file://"));
    });

    await check("file links resolve through session.resolveFile with the document base", async () => {
      await page(() => {
        const link = [...document.querySelectorAll(".conversation-artifact-preview .md .conversation-file-link")]
          .find((node) => (node.textContent || "").includes("Manifest"));
        if (!link) throw new Error("Missing Manifest file link");
        link.click();
      });
      await until(() => window.artifactGolden.calls.some((call) =>
        call.method === "session.resolveFile" && String(call.params?.path ?? "").includes("manifest.json")));
      await until(() => window.artifactGolden.opened.some((entry) => String(entry.path).endsWith("manifest.json")));
      let calls = await resolveCalls();
      let call = calls.find((params) => String(params.path).includes("manifest.json"));
      assert.equal(call.sessionId, SESSION_ID);
      assert.equal(call.basePath, REPORT_PATH);
      assert.equal(call.baseSource, "workspace");
      assert.match(call.path, /(?:^|\/)manifest\.json$/);

      await page(() => {
        const link = [...document.querySelectorAll(".conversation-artifact-preview .md .conversation-file-link")]
          .find((node) => (node.textContent || "").includes("Run script"));
        if (!link) throw new Error("Missing Run script file link");
        link.click();
      });
      await until(() => window.artifactGolden.calls.some((call) =>
        call.method === "session.resolveFile" && String(call.params?.path ?? "").includes("run.py")));
      await until(() => window.artifactGolden.opened.some((entry) => String(entry.path).endsWith("run.py")));
      calls = await resolveCalls();
      call = calls.find((params) => String(params.path).includes("run.py"));
      assert.equal(call.sessionId, SESSION_ID);
      assert.equal(call.basePath, REPORT_PATH);
      assert.equal(call.baseSource, "workspace");
      assert.equal(call.path, "file:///fixture/worktree/diagnostics/golden-20261218/scripts/run.py");
      const opened = await page(() => window.artifactGolden.opened.map((entry) => entry.path));
      assert.ok(opened.some((path) => path.endsWith("manifest.json")));
      assert.ok(opened.some((path) => path.endsWith("run.py")));
    });

    await check("antigravity artifacts keep their source for assets and file resolution", async () => {
      await page(() => window.artifactGolden.reset());
      const logStart = asset.log.length;
      await page((next) => window.artifactGolden.render(next, window.artifactGolden.nativeReport),
        artifact("antigravity", "markdown", REPORT_PATH, "Native golden report"));
      await until(() => (document.querySelector(".conversation-artifact-preview .md")?.textContent || "")
        .includes("Native golden report"));
      const native = await waitForImage("Native chart");
      assert.equal(native.naturalWidth, 56);
      assert.equal(native.token, ASSET_TOKEN);
      assert.equal(native.basePath, REPORT_PATH);
      assert.equal(native.pathname, "/artifacts/" + SESSION_ID + "/antigravity/diagrams/native.png");

      await page(() => {
        const link = [...document.querySelectorAll(".conversation-artifact-preview .md .conversation-file-link")]
          .find((node) => (node.textContent || "").includes("Native script"));
        if (!link) throw new Error("Missing Native script link");
        link.click();
      });
      await until(() => window.artifactGolden.calls.some((call) =>
        call.method === "session.resolveFile" &&
        call.params?.baseSource === "antigravity" &&
        String(call.params?.path ?? "").includes("run.py")));
      const call = (await resolveCalls())
        .find((params) => params.baseSource === "antigravity" && String(params.path).includes("run.py"));
      assert.ok(call, "expected antigravity resolveFile call");
      assert.equal(call.sessionId, SESSION_ID);
      assert.equal(call.basePath, REPORT_PATH);
      assert.equal(call.baseSource, "antigravity");
      const requests = asset.log.slice(logStart);
      assert.ok(requests.some((entry) => entry.status === 200 &&
        entry.source === "antigravity" &&
        entry.resolvedPath === REPORT_DIR + "/diagrams/native.png" &&
        entry.mime === "image/png"));
      assert.ok(requests.every((entry) => entry.token === ASSET_TOKEN && entry.source === "antigravity"));
    });

    await check("single image artifacts stream through the read-only asset route", async () => {
      await page(() => window.artifactGolden.reset());
      const pngStart = asset.log.length;
      await page((next) => window.artifactGolden.render(next, ""),
        artifact("workspace", "image", REPORT_DIR + "/diagrams/fig1.png", "Figure 1"));
      await until(() => Boolean(document.querySelector(".conversation-artifact-preview img.conversation-artifact-image")));
      const png = await waitForImage("Figure 1");
      assert.equal(png.naturalWidth, 64);
      assert.equal(png.naturalHeight, 48);
      assert.equal(png.token, ASSET_TOKEN);
      assert.equal(png.basePath, null);
      assert.equal(png.pathname, "/artifacts/" + SESSION_ID + "/workspace/" + REPORT_DIR + "/diagrams/fig1.png");
      const pngRequests = asset.log.slice(pngStart);
      assert.ok(pngRequests.some((entry) => entry.status === 200 &&
        entry.resolvedPath === REPORT_DIR + "/diagrams/fig1.png" && entry.mime === "image/png"));
      const previewCalls = await page(() => window.artifactGolden.calls
        .filter((call) => call.method === "session.artifactPreview" && String(call.params?.path).endsWith(".png")));
      assert.equal(previewCalls.length, 0);

      const svgStart = asset.log.length;
      await page((next) => window.artifactGolden.render(next, ""),
        artifact("workspace", "image", REPORT_DIR + "/diagrams/fig1.svg", "Figure 1 SVG"));
      await until(() => {
        const img = document.querySelector(".conversation-artifact-preview img.conversation-artifact-image");
        return Boolean(img) && img.alt === "Figure 1 SVG";
      });
      const svg = await waitForImage("Figure 1 SVG");
      assert.equal(svg.naturalWidth, 120);
      assert.equal(svg.naturalHeight, 80);
      assert.equal(svg.basePath, null);
      assert.ok(asset.log.slice(svgStart).some((entry) => entry.status === 200 &&
        entry.resolvedPath === REPORT_DIR + "/diagrams/fig1.svg" && entry.mime === "image/svg+xml"));
    });

    if (optionalReport) {
      await check("AGENTA_GOLDEN_REPORT renders the real report read-only", async () => {
        await page(() => window.artifactGolden.reset());
        const logStart = asset.log.length;
        const expected = localReportAssets(optionalReport);
        await page((next, content) => window.artifactGolden.render(next, content),
          artifact("workspace", "markdown", OPTIONAL_REPORT_PATH, "Real golden report"), optionalReport.content);
        await until(() => (document.querySelector(".conversation-artifact-preview .md")?.textContent || "")
          .trim().length > 0);
        for (const assetInfo of expected) {
          await until((rel, prefix) => {
            const imgs = [...document.querySelectorAll(".conversation-artifact-preview img")];
            return imgs.some((img) => {
              let decoded;
              try {
                decoded = decodeURIComponent(new URL(img.src).pathname);
              } catch {
                return false;
              }
              if (!decoded.startsWith(prefix)) return false;
              const parts = [];
              for (const segment of decoded.slice(prefix.length).split("/")) {
                if (!segment || segment === ".") continue;
                if (segment === "..") {
                  if (!parts.length) return false;
                  parts.pop();
                } else {
                  parts.push(segment);
                }
              }
              if (parts.join("/") !== rel) return false;
              img.scrollIntoView({ block: "center" });
              return img.complete && img.naturalWidth > 0;
            });
          }, assetInfo.rel, "/artifacts/" + SESSION_ID + "/workspace/");
        }
        const requests = asset.log.slice(logStart);
        for (const assetInfo of expected) {
          assert.ok(requests.some((entry) => entry.status === 200 &&
            entry.resolvedPath === assetInfo.resolved &&
            entry.token === ASSET_TOKEN), "expected real report asset " + assetInfo.resolved);
        }
        const safety = await page(() => ({
          scripts: document.querySelectorAll(".conversation-artifact-preview .md script").length,
          unsafe: window.__goldenUnsafe,
        }));
        assert.equal(safety.scripts, 0);
        assert.equal(safety.unsafe, undefined);
        const clicked = await page(() => {
          const link = [...document.querySelectorAll(".conversation-artifact-preview .md .conversation-file-link")]
            .find((node) => String(node.getAttribute("title") ?? "").startsWith("file://"));
          if (!link) return false;
          link.click();
          return true;
        });
        if (clicked) {
          await until((basePath) => window.artifactGolden.calls.some((call) =>
            call.method === "session.resolveFile" &&
            call.params?.basePath === basePath &&
            String(call.params?.path ?? "").startsWith("file://")), OPTIONAL_REPORT_PATH);
          const call = (await resolveCalls())
            .find((params) => params.basePath === OPTIONAL_REPORT_PATH && String(params.path).startsWith("file://"));
          assert.ok(call, "expected file:// resolveFile with the document base");
          assert.equal(call.baseSource, "workspace");
        }
      });
    }

    await check("all requests stayed local and no unexpected RPC or console errors occurred", async () => {
      const unexpected = await page(() => window.artifactGolden.unexpected);
      assert.deepEqual(unexpected, []);
      const unexpectedErrors = errors.filter((message) =>
        !/Failed to load resource|net::ERR_(?:BLOCKED_BY_CLIENT|FAILED|ABORTED)|status of (?:401|403|404)/i.test(message));
      assert.deepEqual(unexpectedErrors, []);
      assert.ok(blockedNavigations.every((url) => url === "https://example.com/guide"));
      assert.equal(blockedRequests.some((url) => url.includes("127.0.0.1")), false,
        "blocked local requests: " + blockedRequests.join(", "));
      assert.ok(blockedRequests.includes("https://example.com/remote.png"));
      for (const entry of asset.log) {
        assert.equal(entry.token, ASSET_TOKEN);
        assert.notEqual(entry.token, RPC_TOKEN);
        assert.ok(entry.origin === null || entry.origin === "null" || entry.origin === "file://");
        assert.equal(entry.allowOrigin, entry.origin);
        assert.ok(!String(entry.url).startsWith("/rpc"));
        assert.ok(!String(entry.url).startsWith("/ws"));
        if (entry.status === 200) {
          assert.ok(entry.resolvedPath && !entry.resolvedPath.startsWith("/") && !entry.resolvedPath.includes(".."));
        }
      }
      assert.ok(allowedRequests.length > 0);
    });
  } finally {
    win.destroy();
    asset.server.closeAllConnections?.();
    await new Promise((resolveClose) => asset.server.close(resolveClose));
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
