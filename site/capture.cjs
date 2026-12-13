// Render site/index.html offscreen and save full-page screenshots (zh/en, light/dark, mobile).
// Usage: env \
//     -u ELECTRON_RUN_AS_NODE \
//     app/node_modules/.bin/electron \
//     site/capture.cjs
const { app, BrowserWindow, nativeTheme } = require("electron");
const { join } = require("node:path");
const { writeFileSync, mkdirSync } = require("node:fs");

const out = join(__dirname, "preview");
const shots = [
  { name: "desktop-zh-light", width: 1440, lang: "zh", dark: false },
  { name: "desktop-en-dark", width: 1440, lang: "en", dark: true },
  { name: "mobile-zh-light", width: 390, lang: "zh", dark: false },
  { name: "hero-zh-light", width: 1440, lang: "zh", dark: false, viewport: true },
];

// Keep running between shots; the default would quit when the first window closes.
app.on("window-all-closed", () => {});

app.whenReady().then(async () => {
  mkdirSync(out, { recursive: true });
  for (const shot of shots) {
    nativeTheme.themeSource = shot.dark ? "dark" : "light";
    const win = new BrowserWindow({ show: false, width: shot.width, height: 900, webPreferences: { offscreen: true } });
    const load = () => win.loadFile(join(__dirname, "index.html"), { query: { lang: shot.lang } });
    // A fresh offscreen window occasionally aborts its first navigation; one retry is enough.
    await load().catch(() => new Promise((r) => setTimeout(r, 300)).then(load));
    await new Promise((r) => setTimeout(r, 400));
    const height = await win.webContents.executeJavaScript("document.documentElement.scrollHeight");
    if (!shot.viewport) win.setContentSize(shot.width, Math.min(height, 16000));
    await new Promise((r) => setTimeout(r, 500));
    const image = await win.webContents.capturePage();
    writeFileSync(join(out, `${shot.name}.png`), image.toPNG());
    const overflow = await win.webContents.executeJavaScript(
      "document.documentElement.scrollWidth - document.documentElement.clientWidth");
    console.log(`${shot.name}: ${shot.width}x${height} horizontalOverflow=${overflow}`);
    win.destroy();
  }
  app.quit();
});
