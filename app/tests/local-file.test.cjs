const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const {
  actionAllowed,
  decideLocalOpenAction,
  isDangerousLocalFile,
  requiresReveal,
  resolveAllowedApp,
  resolveChosenApp,
  resolveLocalFileTarget,
} = require("../electron/local-file.cjs");

async function tempDir(t) {
  const created = await fs.mkdtemp(path.join(os.tmpdir(), "agenta-local-file-"));
  t.after(() => fs.rm(created, { recursive: true, force: true }));
  return fs.realpath(created);
}

test("local file action whitelist excludes browser and unknown actions", () => {
  for (const action of ["reveal", "app", "default", "choose"]) {
    assert.equal(actionAllowed(action), true);
  }
  for (const action of ["browser", "open", "DEFAULT", "", null, undefined, 1]) {
    assert.equal(actionAllowed(action), false);
  }
});

test("resolveLocalFileTarget requires an absolute canonical path and allows directories only for reveal", async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, "notes.md");
  await fs.writeFile(file, "hello", { mode: 0o644 });
  const fileLink = path.join(dir, "notes-link.md");
  await fs.symlink(file, fileLink);
  const folder = path.join(dir, "folder");
  await fs.mkdir(folder);
  const folderLink = path.join(dir, "folder-link");
  await fs.symlink(folder, folderLink);

  const resolved = await resolveLocalFileTarget(fileLink, "default");
  assert.equal(resolved.target, file);
  assert.equal(resolved.stat.isFile(), true);

  assert.equal(await resolveLocalFileTarget("notes.md", "default"), null);
  assert.equal(await resolveLocalFileTarget(path.join(dir, "missing.md"), "default"), null);
  assert.equal(await resolveLocalFileTarget(folder, "default"), null);
  assert.equal(await resolveLocalFileTarget(folderLink, "choose"), null);
  assert.equal(await resolveLocalFileTarget(file, "reveal").then((entry) => entry.target), file);
  assert.equal(await resolveLocalFileTarget(folder, "reveal").then((entry) => entry.target), folder);
  assert.equal(await resolveLocalFileTarget(folderLink, "reveal").then((entry) => entry.target), folder);
  assert.equal(await resolveLocalFileTarget("/dev/null", "default"), null);
});

test("scripts and HTML require an explicit verified editor, packages stay reveal-only", async (t) => {
  const dir = await tempDir(t);
  const safe = path.join(dir, "notes.md");
  await fs.writeFile(safe, "hello", { mode: 0o644 });
  const executable = path.join(dir, "verify_dataset.py");
  await fs.writeFile(executable, "print('hi')", { mode: 0o755 });
  const command = path.join(dir, "run.command");
  await fs.writeFile(command, "#!/bin/sh\n");
  const html = path.join(dir, "interactive.html");
  await fs.writeFile(html, "<script>alert(1)</script>");
  const htm = path.join(dir, "interactive.htm");
  await fs.writeFile(htm, "<script>alert(1)</script>");

  const safeStat = await fs.lstat(safe);
  assert.equal(requiresReveal(safe, safeStat), false);
  assert.equal(isDangerousLocalFile(safe, safeStat), false);
  assert.equal(decideLocalOpenAction(safe, safeStat, "default"), "open");
  assert.equal(decideLocalOpenAction(safe, safeStat, "app"), "app");
  assert.equal(decideLocalOpenAction(safe, safeStat, "choose"), "app");
  assert.equal(decideLocalOpenAction(safe, safeStat, "reveal"), "reveal");

  for (const target of [executable, command, html, htm]) {
    const stat = await fs.lstat(target);
    assert.equal(isDangerousLocalFile(target, stat), true, target);
    assert.equal(decideLocalOpenAction(target, stat, "app", true), "app", target);
    for (const action of ["default", "choose", "reveal"]) {
      assert.equal(decideLocalOpenAction(target, stat, action, true), "reveal");
    }
    for (const action of ["default", "app", "choose", "reveal"]) {
      assert.equal(decideLocalOpenAction(target, stat, action), "reveal", `${action} ${target}`);
    }
  }
  for (const extension of ["app", "pkg", "mpkg", "DMG", "workflow", "webloc", "terminal"]) {
    assert.equal(decideLocalOpenAction("unsafe." + extension, safeStat, "app", true), "reveal");
  }
  // Artifact/workspace reveal behavior stays unchanged for HTML.
  assert.equal(requiresReveal(html, await fs.lstat(html)), false);
});

test("app paths must be real .app directories and renderer-supplied apps stay inside search roots", async (t) => {
  const dir = await tempDir(t);
  const root = path.join(dir, "Applications");
  const allowed = path.join(root, "Cursor.app");
  const outside = path.join(dir, "Outside.app");
  const sibling = path.join(dir, "Applications-evil", "Evil.app");
  const escaped = path.join(root, "Escape.app");
  const notBundle = path.join(root, "Notes");
  const fileNamedApp = path.join(root, "Fake.app");
  await fs.mkdir(path.join(allowed, "Contents"), { recursive: true });
  await fs.mkdir(path.join(outside, "Contents"), { recursive: true });
  await fs.mkdir(path.join(sibling, "Contents"), { recursive: true });
  await fs.mkdir(notBundle);
  await fs.writeFile(fileNamedApp, "not a bundle");
  await fs.symlink(outside, escaped);

  const bundle = await resolveLocalFileTarget(allowed, "default");
  assert.equal(decideLocalOpenAction(bundle.target, bundle.stat, "default"), "reveal");
  assert.equal(await resolveAllowedApp(allowed, [root]), allowed);
  assert.equal(await resolveAllowedApp(outside, [root]), null);
  assert.equal(await resolveAllowedApp(sibling, [root]), null);
  assert.equal(await resolveAllowedApp(escaped, [root]), null);
  assert.equal(await resolveAllowedApp(notBundle, [root]), null);
  assert.equal(await resolveAllowedApp(fileNamedApp, [root]), null);
  assert.equal(await resolveAllowedApp("Cursor.app", [root]), null);
  assert.equal(await resolveAllowedApp(path.join(root, "Missing.app"), [root]), null);
  assert.equal(await resolveAllowedApp(allowed, [path.join(dir, "missing-root")]), null);

  assert.equal(await resolveChosenApp(allowed), allowed);
  assert.equal(await resolveChosenApp(outside), outside);
  assert.equal(await resolveChosenApp(notBundle), null);
  assert.equal(await resolveChosenApp(fileNamedApp), null);
  assert.equal(await resolveChosenApp("Cursor.app"), null);
});
