const fs = require("node:fs/promises");
const path = require("node:path");

const LOCAL_FILE_ACTIONS = new Set(["reveal", "app", "default", "choose"]);
const REVEAL_ONLY_EXTENSION = /\.(app|workflow|pkg|mpkg|dmg|webloc|inetloc|url|terminal)$/i;
const HTML_EXTENSION = /\.html?$/i;
const APP_EXTENSION = /\.app$/i;

function actionAllowed(action) {
  return typeof action === "string" && LOCAL_FILE_ACTIONS.has(action);
}

// Keep workspace and default-open protections separate from explicit editing.
function requiresReveal(target, stat) {
  return (stat.isFile() && (stat.mode & 0o111) !== 0) || /\.command$/i.test(target) || REVEAL_ONLY_EXTENSION.test(target);
}

function isDangerousLocalFile(target, stat) {
  return requiresReveal(target, stat) || HTML_EXTENSION.test(target);
}

function decideLocalOpenAction(target, stat, action, verifiedEditor = false) {
  // Only the main process can attest to a specific editor. "choose" can
  // select a browser, shell, or another handler that runs the document.
  if (action === "app" && verifiedEditor && stat.isFile() && !REVEAL_ONLY_EXTENSION.test(target)) return "app";
  if (action === "reveal" || isDangerousLocalFile(target, stat)) return "reveal";
  return action === "default" ? "open" : "app";
}

async function resolveLocalFileTarget(requestedPath, action) {
  if (typeof requestedPath !== "string" || !requestedPath || !path.isAbsolute(requestedPath)) return null;
  const target = await fs.realpath(requestedPath).catch(() => null);
  if (!target) return null;
  const stat = await fs.lstat(target).catch(() => null);
  // A macOS app bundle is a directory. Default-open may only reveal it.
  const revealDirectory = action === "reveal" || (action === "default" && APP_EXTENSION.test(target));
  if (!stat || !(stat.isFile() || (revealDirectory && stat.isDirectory()))) return null;
  return { target, stat };
}

async function resolveAllowedApp(appPath, roots) {
  if (typeof appPath !== "string" || !path.isAbsolute(appPath) || !APP_EXTENSION.test(appPath)) return null;
  const realApp = await fs.realpath(appPath).catch(() => null);
  const appStat = realApp ? await fs.lstat(realApp).catch(() => null) : null;
  if (!realApp || !appStat?.isDirectory() || !APP_EXTENSION.test(realApp)) return null;
  const allowedRoots = (await Promise.all(
    roots.map((root) => fs.realpath(root).catch(() => null)),
  )).filter(Boolean);
  if (!allowedRoots.some((root) => realApp.startsWith(root + path.sep))) return null;
  return realApp;
}

async function resolveChosenApp(picked) {
  if (typeof picked !== "string" || !path.isAbsolute(picked) || !APP_EXTENSION.test(picked)) return null;
  const realApp = await fs.realpath(picked).catch(() => null);
  const appStat = realApp ? await fs.lstat(realApp).catch(() => null) : null;
  if (!realApp || !appStat?.isDirectory() || !APP_EXTENSION.test(realApp)) return null;
  return realApp;
}

module.exports = {
  actionAllowed,
  decideLocalOpenAction,
  isDangerousLocalFile,
  requiresReveal,
  resolveAllowedApp,
  resolveChosenApp,
  resolveLocalFileTarget,
};
