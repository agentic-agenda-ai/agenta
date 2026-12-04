const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { Readable } = require("node:stream");
const { test } = require("node:test");
const { authenticatedHealth, connectSsh, createEnvironment, sshTarget } = require("../electron/ssh-environment.cjs");

const target = sshTarget("dev.user@mac-mini", 4719);
const fixtureToken = "a".repeat(32);

test("accepts explicit aliases and destinations and rejects options, shell text and invalid ports", () => {
  assert.deepEqual(sshTarget("dev_box", 65535), { host: "dev_box", port: 65535 });
  assert.deepEqual(sshTarget("user@example.net", 1), { host: "user@example.net", port: 1 });
  for (const host of ["-oProxyCommand=foo", "ssh://host", "u@-host", "u@@host", "a b", "a;echo", "a\n", "a:22", "*", "a%b", 7, null]) {
    assert.throws(() => sshTarget(host, 4719), { message: "invalidHost" });
  }
  for (const port of [undefined, null, "22", 0, -1, 65536, 1.5, Infinity]) {
    assert.throws(() => sshTarget("dev-box", port), { message: "invalidPort" });
  }
});

async function fixture(t, options = {}) {
  const home = await fs.mkdtemp("/tmp/agenta-ssh-test-");
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, ".agenta"));
  const tokenPath = path.join(home, ".agenta", "auth.token");
  await fs.writeFile(tokenPath, fixtureToken, { mode: 0o600 });

  const data = { tokenPath, calls: [], exits: [] };
  data.connect = (signal) => connectSsh(target, signal, {
    spawnSsh(args) {
      data.masterArgs = args;
      data.controlDirectory = path.dirname(args[args.indexOf("-S") + 1]);
      const child = spawn("/bin/sh", ["-c", args.at(-1)], {
        env: { ...process.env, HOME: home, AGENTA_HOME: path.join(home, "wrong") },
        stdio: ["pipe", "pipe", "ignore"],
      });
      data.child = child;
      data.exits.push(once(child, "close"));
      return child;
    },
    getPort: async () => 15389,
    forward: async (args) => {
      data.calls.push(["forward", ...args]);
      if (options.forwardFails) throw new Error("fixture bind failure");
    },
    health: async (port, token) => {
      data.calls.push(["health", port, token]);
      return options.healthy ?? true;
    },
  });
  t.after(async () => {
    data.child?.kill();
    await Promise.all(data.exits);
  });
  return data;
}

test("uses one strict SSH login, loopback-only forwarding and a fresh login-user token", async (t) => {
  const f = await fixture(t);
  const remote = await f.connect(new AbortController().signal);
  t.after(() => remote.close());
  for (const option of ["BatchMode=yes", "StrictHostKeyChecking=yes", "ClearAllForwardings=yes", "ControlPersist=no"]) {
    assert.ok(f.masterArgs.includes(option));
  }
  assert.deepEqual(f.masterArgs.slice(-3, -1), ["--", target.host]);
  assert.ok(!f.masterArgs.some((arg) => arg.includes(fixtureToken)));
  assert.deepEqual(f.calls[0], ["forward", "-F", "/dev/null", "-S", path.join(f.controlDirectory, "ctl"),
    "-O", "forward", "-o", "ExitOnForwardFailure=yes", "-L", "127.0.0.1:15389:127.0.0.1:4719", "--", target.host]);
  assert.deepEqual(f.calls[1], ["health", 15389, fixtureToken]);
  await fs.writeFile(f.tokenPath, "b".repeat(32));
  assert.deepEqual(await Promise.all([remote.readToken(), remote.readToken()]), ["b".repeat(32), "b".repeat(32)]);
  remote.close();
  remote.close();
  await Promise.all(f.exits);
  assert.equal(remote.alive(), false);
  await assert.rejects(remote.readToken(), { message: "sshFailed" });
});

test("rejects symlinked, missing and malformed tokens before forwarding", async (t) => {
  for (const kind of ["link", "missing", "malformed"]) {
    await t.test(kind, async (t) => {
      const f = await fixture(t);
      await fs.rename(f.tokenPath, `${f.tokenPath}.saved`);
      if (kind === "link") await fs.symlink(`${f.tokenPath}.saved`, f.tokenPath);
      if (kind === "malformed") await fs.writeFile(f.tokenPath, "private fixture stdout");
      await assert.rejects(f.connect(new AbortController().signal), { message: "sshFailed" });
      assert.deepEqual(f.calls, []);
      await Promise.all(f.exits);
    });
  }
});

test("failed forwarding or failed authentication leaves the active environment in place", async (t) => {
  for (const options of [{ forwardFails: true }, { healthy: false }]) {
    await t.test(JSON.stringify(options), async (t) => {
      const f = await fixture(t, options);
      let activeClosed = false;
      const active = { alive: () => true, close: () => { activeClosed = true; } };
      const state = createEnvironment((destination, signal) =>
        destination === target ? f.connect(signal) : Promise.resolve(active));
      await state.switchTo({ host: "current", port: 4719 }, () => {});
      await assert.rejects(state.switchTo(target, () => assert.fail("unverified candidate")),
        { message: options.forwardFails ? "sshFailed" : "healthFailed" });
      assert.equal(state.remote, active);
      assert.equal(activeClosed, false);
      await Promise.all(f.exits);
      await state.switchTo(null, () => {});
      assert.equal(state.remote, null);
      assert.equal(activeClosed, true);
    });
  }
});

test("closing the client aborts an in-flight switch and closes the active tunnel", async (t) => {
  const f = await fixture(t);
  const state = createEnvironment((_target, signal) => f.connect(signal));
  let started;
  const preparing = new Promise((resolve) => { started = resolve; });
  let resume;
  const paused = new Promise((resolve) => { resume = resolve; });
  const switching = state.switchTo(target, () => { started(); return paused; });
  await preparing;
  await assert.rejects(state.switchTo(null, () => {}), { message: "switchBusy" });
  state.close();
  resume();
  await assert.rejects(switching, { message: "sshFailed" });
  await Promise.all(f.exits);
  assert.equal(state.remote, null);
});

test("an exited active tunnel stays selected until an explicit switch", async (t) => {
  const f = await fixture(t);
  const state = createEnvironment((_target, signal) => f.connect(signal));
  await state.switchTo(target, () => {});
  f.child.kill();
  await Promise.all(f.exits);
  assert.equal(state.remote.target, target);
  assert.equal(state.remote.alive(), false);
  state.close();
});

test("health requires a successful authenticated JSON-RPC reply and disallows redirects", async (t) => {
  let reply = { jsonrpc: "2.0", id: 1, result: { ok: true } };
  let status = 200;
  t.mock.method(http, "request", (options, respond) => {
    assert.equal(options.hostname, "127.0.0.1");
    assert.equal(options.port, 15389);
    assert.equal(options.path, "/rpc");
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, `Bearer ${fixtureToken}`);
    assert.equal(options.agent, false);
    const request = new EventEmitter();
    request.end = (body) => {
      assert.equal(JSON.parse(body).method, "app.health");
      const response = Readable.from([JSON.stringify(reply)]);
      response.statusCode = status;
      respond(response);
    };
    return request;
  });
  assert.equal(await authenticatedHealth(15389, fixtureToken), true);
  status = 401;
  assert.equal(await authenticatedHealth(15389, fixtureToken), false);
  status = 302;
  assert.equal(await authenticatedHealth(15389, fixtureToken), false);
  status = 200;
  reply = { ok: true };
  assert.equal(await authenticatedHealth(15389, fixtureToken), false);
});
