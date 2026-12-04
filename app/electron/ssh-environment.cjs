const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const http = require("node:http");
const net = require("node:net");
const { promisify } = require("node:util");

const ssh = "/usr/bin/ssh";

// Only the login user's default token is eligible. Each line on stdin requests
// a fresh read, including after agentad rotates its token on restart.
const readTokenCommand = `while IFS= read -r request; do
  dir="$HOME/.agenta"
  file="$dir/auth.token"
  if [ -n "$HOME" ] && [ -d "$dir" ] && [ ! -L "$dir" ] && [ -O "$dir" ] &&
     [ -f "$file" ] && [ ! -L "$file" ] && [ -O "$file" ]; then
    /usr/bin/head -c 33 "$file" 2>/dev/null
  fi
  printf '\\n'
done`;

function sshTarget(host, port) {
  const validHost = typeof host === "string" && host.length <= 320 &&
    /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,252}$/.test(host) &&
    !/\s/.test(host);
  if (!validHost) throw new Error("invalidHost");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalidPort");
  return { host, port };
}

function masterArgs(host, socket) {
  return [
    "-M", "-S", socket, "-T", "-a", "-x",
    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2",
    "-o", "ControlPersist=no", "-o", "ForkAfterAuthentication=no",
    "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
    "-o", "RemoteCommand=none", "-o", "StdinNull=no",
    "-o", "SessionType=default", "-o", "EscapeChar=none",
    "-o", "UpdateHostKeys=no",
    "--", host, readTokenCommand,
  ];
}

function forwardingArgs(host, socket, localPort, port) {
  return [
    "-F", "/dev/null", "-S", socket, "-O", "forward",
    "-o", "ExitOnForwardFailure=yes",
    "-L", `127.0.0.1:${localPort}:127.0.0.1:${port}`, "--", host,
  ];
}

function loopbackPort() {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const { port } = listener.address();
      listener.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function authenticatedHealth(port, token) {
  return new Promise((resolve) => {
    const request = http.request({
      hostname: "127.0.0.1", port, path: "/rpc", method: "POST",
      agent: false,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(4000),
    }, (response) => {
      response.on("error", () => resolve(false));
      if (response.statusCode !== 200) {
        response.destroy();
        resolve(false);
        return;
      }
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
        if (body.length > 16384) {
          response.destroy();
          resolve(false);
        }
      });
      response.on("end", () => {
        try {
          const reply = JSON.parse(body);
          resolve(reply.jsonrpc === "2.0" && reply.id === 1 && reply.result?.ok === true);
        } catch {
          resolve(false);
        }
      });
    });
    request.on("error", () => resolve(false));
    request.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "app.health" }));
  });
}

function tokenChannel(child) {
  let pending = null;
  let closed = false;
  let output = "";
  function finish(error, token) {
    if (!pending) return;
    const { resolve, reject, timer } = pending;
    pending = null;
    clearTimeout(timer);
    if (error) reject(new Error(error));
    else resolve(token);
  }
  function close() {
    closed = true;
    output = "";
    finish("sshFailed");
  }
  child.once("close", close);
  child.once("error", close);
  child.stdin.on("error", close);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (closed) return;
    output += chunk;
    // A valid response is the daemon's 32 hexadecimal digits and a newline.
    if (pending && /^[a-f0-9]{32}\n$/.test(output) && output.length === 33) {
      const token = output.slice(0, 32);
      output = "";
      finish(null, token);
    } else if (!pending || output.includes("\n") || output.length > 32) {
      close();
      child.kill();
    }
  });

  return {
    close,
    read(timeout = 5000) {
      if (closed) return Promise.reject(new Error("sshFailed"));
      if (pending) return pending.promise;
      let request;
      const promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          close();
          child.kill();
        }, timeout);
        request = { resolve, reject, timer };
      });
      pending = { ...request, promise };
      child.stdin.write("token\n");
      return promise;
    },
  };
}

async function connectSsh(target, signal, {
  spawnSsh = (args) => spawn(ssh, args, { stdio: ["pipe", "pipe", "ignore"] }),
  forward = (args, signal) => promisify(execFile)(ssh, args, { signal, timeout: 5000 }),
  getPort = loopbackPort,
  health = authenticatedHealth,
} = {}) {
  const directory = await fs.mkdtemp("/tmp/agenta-ssh-");
  const socket = `${directory}/ctl`;
  let child;
  let channel;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    channel?.close();
    child?.kill();
    if (!child) void cleanup();
  }
  async function cleanup() {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  }

  let error = "sshFailed";
  try {
    signal.throwIfAborted();
    child = spawnSsh(masterArgs(target.host, socket));
    channel = tokenChannel(child);
    child.once("exit", close);
    child.once("close", () => {
      close();
      void cleanup();
    });
    signal.addEventListener("abort", close, { once: true });

    const token = await channel.read(15000);
    const port = await getPort();
    if (closed) throw new Error(error);
    // A failed bind must fail the switch, including if another process took
    // the port between allocation and the OpenSSH control request.
    await forward(forwardingArgs(target.host, socket, port, target.port), signal);
    error = "healthFailed";
    if (closed || !await health(port, token) || closed) throw new Error(error);

    return { target, port, alive: () => !closed, readToken: () => channel.read(), close };
  } catch {
    close();
    throw new Error(error);
  }
}

function createEnvironment(connect = connectSsh) {
  let remote = null;
  let pending = null;
  let disposed = false;

  return {
    get remote() { return remote; },
    async switchTo(target, prepare) {
      if (pending || disposed) throw new Error("switchBusy");
      const controller = new AbortController();
      pending = controller;
      let candidate;
      try {
        candidate = target && await connect(target, controller.signal);
        await prepare(candidate);
        if (controller.signal.aborted || (candidate && !candidate.alive())) throw new Error("sshFailed");
        const previous = remote;
        remote = candidate;
        previous?.close();
        return remote;
      } catch (error) {
        candidate?.close();
        throw error;
      } finally {
        pending = null;
      }
    },
    close() {
      disposed = true;
      pending?.abort();
      remote?.close();
    },
  };
}

module.exports = { authenticatedHealth, connectSsh, createEnvironment, sshTarget };
