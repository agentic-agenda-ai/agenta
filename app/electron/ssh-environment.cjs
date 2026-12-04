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
          resolve(reply.jsonrpc === "2.0" && reply.id === 1 && reply.result?.ok === true
            ? reply.result : false);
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
  let onDisconnect;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    channel?.close();
    child?.kill();
    if (!child) void cleanup();
    onDisconnect?.();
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
    async function verify(token, expectedId) {
      const result = !closed && await health(port, token);
      if (!result || closed) throw new Error("healthFailed");
      const id = result.environmentId;
      if (expectedId && id !== expectedId) throw new Error("environmentMismatch");
      if (typeof id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) {
        throw new Error("environmentIdMissing");
      }
      return id;
    }
    const id = await verify(token);

    return {
      id, port, close,
      alive: () => !closed,
      onDisconnect: (listener) => { onDisconnect = listener; },
      async authenticate() {
        const currentToken = await channel.read();
        await verify(currentToken, id);
        return currentToken;
      },
    };
  } catch (cause) {
    close();
    throw new Error(cause.message === "environmentIdMissing" ? cause.message : error);
  }
}

const retryDelays = [1000, 2000, 4000, 8000, 16000, 30000];

function createEnvironment(connect = connectSsh, publish = () => {}, delays = retryDelays) {
  let remote = null;
  let pending = null;
  let disposed = false;

  function update(selected, status) {
    selected.status = status;
    publish();
  }

  function attach(selected, tunnel) {
    selected.tunnel = tunnel;
    tunnel.onDisconnect(() => {
      if (selected === remote && selected.tunnel === tunnel) lost(selected, tunnel);
    });
    update(selected, { phase: "ready" });
  }

  function stop(selected) {
    if (!selected) return;
    clearTimeout(selected.timer);
    selected.attempt?.abort();
    const tunnel = selected.tunnel;
    selected.tunnel = null;
    tunnel?.close();
  }

  function retry(selected, error, delay) {
    if (disposed || remote !== selected) return;
    if (error === "environmentMismatch" || error === "environmentIdMissing" || delay === undefined) {
      update(selected, { phase: "failed", error });
      return;
    }
    update(selected, { phase: "backoff", retryAt: Date.now() + delay });
    selected.timer = setTimeout(() => void reconnect(selected), delay);
  }

  function lost(selected, tunnel, error = "sshFailed") {
    if (disposed || remote !== selected || selected.tunnel !== tunnel) return;
    selected.tunnel = null;
    tunnel.close();
    selected.failures = 0;
    retry(selected, error, delays[0]);
  }

  async function reconnect(selected) {
    if (disposed || remote !== selected || selected.attempt || selected.tunnel) return;
    clearTimeout(selected.timer);
    const controller = new AbortController();
    selected.attempt = controller;
    update(selected, { phase: "connecting" });
    let tunnel;
    try {
      tunnel = await connect(selected.target, controller.signal);
      controller.signal.throwIfAborted();
      if (tunnel.id !== selected.id) throw new Error("environmentMismatch");
      if (!tunnel.alive()) throw new Error("sshFailed");
      attach(selected, tunnel);
    } catch (error) {
      tunnel?.close();
      if (!controller.signal.aborted) retry(selected, error.message, delays[++selected.failures]);
    } finally {
      selected.attempt = null;
    }
  }

  return {
    get remote() { return remote; },
    get status() { return remote && { ...remote.target, ...remote.status }; },
    async authenticate(selected, tunnel) {
      try {
        return await tunnel.authenticate();
      } catch (error) {
        lost(selected, tunnel, error.message);
        throw error;
      }
    },
    retry() {
      if (!remote) return;
      if (remote.tunnel) {
        publish();
      } else {
        remote.failures = 0;
        void reconnect(remote);
      }
    },
    async switchTo(target, prepare) {
      if (pending || disposed) throw new Error("switchBusy");
      const controller = new AbortController();
      pending = controller;
      let tunnel;
      try {
        tunnel = target && await connect(target, controller.signal);
        const candidate = tunnel && { target, id: tunnel.id, tunnel, failures: 0 };
        if (candidate && target.host === remote?.target.host &&
            target.port === remote.target.port && candidate.id !== remote.id) {
          throw new Error("environmentMismatch");
        }
        if (candidate && remote && candidate.id === remote.id && tunnel.alive() && !controller.signal.aborted) {
          stop(remote);
          remote.target = target;
          attach(remote, tunnel);
          return remote;
        }
        await prepare(candidate);
        if (controller.signal.aborted || (tunnel && !tunnel.alive())) throw new Error("sshFailed");
        stop(remote);
        remote = candidate;
        if (candidate) attach(candidate, tunnel);
        else publish();
        return remote;
      } catch (error) {
        tunnel?.close();
        throw error;
      } finally {
        pending = null;
      }
    },
    close() {
      disposed = true;
      pending?.abort();
      stop(remote);
    },
  };
}

module.exports = { authenticatedHealth, connectSsh, createEnvironment, sshTarget };
