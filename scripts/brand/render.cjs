// Rasterise the brand SVGs with Electron's Chromium (no extra dependencies).
// Usage (from the repo root): env -u ELECTRON_RUN_AS_NODE app/node_modules/.bin/electron scripts/brand/render.cjs scripts/brand/.render-jobs.json
const { app, BrowserWindow } = require("electron");
const fs = require("fs");
const os = require("os");
const path = require("path");

app.disableHardwareAcceleration();
app.commandLine.appendSwitch("force-device-scale-factor", "1");
setTimeout(() => {
  console.error("render timeout");
  app.exit(2);
}, 120000);

app.whenReady().then(async () => {
  const jobs = JSON.parse(fs.readFileSync(process.argv[process.argv.length - 1], "utf8"));
  const win = new BrowserWindow({
    width: 1024, height: 1024, show: false, frame: false, transparent: true,
    useContentSize: true, webPreferences: { offscreen: true },
  });
  const tmp = path.join(os.tmpdir(), `agenta-brand-${process.pid}.html`);
  for (const job of jobs) {
    win.setContentSize(job.width, job.height);
    const svg = fs.readFileSync(job.svg, "utf8");
    fs.writeFileSync(tmp, `<!doctype html><style>html,body{margin:0;background:transparent;overflow:hidden}svg{display:block;width:${job.width}px;height:${job.height}px}</style>${svg}`);
    await win.loadFile(tmp);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const image = await win.webContents.capturePage({ x: 0, y: 0, width: job.width, height: job.height });
    const size = image.getSize();
    const out = size.width === job.width ? image : image.resize({ width: job.width, height: job.height, quality: "best" });
    fs.mkdirSync(path.dirname(job.png), { recursive: true });
    fs.writeFileSync(job.png, out.toPNG());
  }
  fs.rmSync(tmp, { force: true });
  console.log(`rendered ${jobs.length} PNGs`);
  app.quit();
});
