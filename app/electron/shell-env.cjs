const { spawn } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

const ENV_START = "__AGENTA_ENV_START__";
const ENV_END = "__AGENTA_ENV_END__";
const SHELL_TIMEOUT_MS = 3000;
const SHELL_MAX_BUFFER = 512 * 1024;

const ALLOWLISTED_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "LANG",
  "LC_ALL",
  "CODEX_HOME",
  "AGENTA_CODEX_BIN",
  "AGENTA_DSH_BIN",
  "AGENTA_ANTIGRAVITY_BIN",
  "AGENTA_ANTIGRAVITY_ACP_CMD",
  "AGENTA_ANTIGRAVITY_HTTPS_PROXY",
  "AGENTA_ANTIGRAVITY_HTTP_PROXY",
  "AGENTA_ANTIGRAVITY_ALL_PROXY",
  "AGENTA_ANTIGRAVITY_NO_PROXY",
  "AGENTA_CODEX_HTTPS_PROXY",
  "AGENTA_CODEX_HTTP_PROXY",
  "AGENTA_CODEX_ALL_PROXY",
  "AGENTA_CODEX_NO_PROXY",
  "AGENTA_DSH_HTTPS_PROXY",
  "AGENTA_DSH_HTTP_PROXY",
  "AGENTA_DSH_ALL_PROXY",
  "AGENTA_DSH_NO_PROXY",
  "AGENTA_LARK_CLI",
];

const ALLOWLISTED_SET = new Set(ALLOWLISTED_KEYS);

const FALLBACK_PATHS = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
];

function splitPath(value) {
  if (typeof value !== "string" || !value) return [];
  return value.split(path.delimiter).filter(Boolean);
}

function mergePath(shellPath, currentPath, homeDir = os.homedir()) {
  const userFallbacks = homeDir
    ? [path.join(homeDir, ".local", "bin"), path.join(homeDir, ".cargo", "bin")]
    : [];
  const merged = [];
  const seen = new Set();

  for (const segment of [
    ...splitPath(shellPath),
    ...splitPath(currentPath),
    ...userFallbacks,
    ...FALLBACK_PATHS,
  ]) {
    if (!segment || seen.has(segment)) continue;
    seen.add(segment);
    merged.push(segment);
  }

  return merged.join(path.delimiter);
}

function parseShellEnvOutput(stdout) {
  if (typeof stdout !== "string" || !stdout) return {};
  const start = stdout.indexOf(ENV_START);
  if (start === -1) return {};
  const afterStart = start + ENV_START.length;
  const end = stdout.indexOf(ENV_END, afterStart);
  if (end === -1) return {};

  const parsed = {};
  const block = stdout.slice(afterStart, end);
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine) continue;
    const eq = rawLine.indexOf("=");
    if (eq <= 0) continue;
    const key = rawLine.slice(0, eq);
    const value = rawLine.slice(eq + 1);
    if ((key === "PATH" || ALLOWLISTED_SET.has(key)) && value) {
      parsed[key] = value;
    }
  }
  return parsed;
}

function readLoginShellEnv(shellPath, env) {
  const command = `/usr/bin/printf "${ENV_START}\\n"; /usr/bin/env; /usr/bin/printf "${ENV_END}\\n"`;
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    let child;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    try {
      child = spawn(shellPath, ["-ilc", command], {
        env: {
          ...env,
          DISABLE_AUTO_UPDATE: "true",
          ZSH_TMUX_AUTOSTART: "false",
        },
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish("");
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore kill failure
      }
      finish("");
    }, SHELL_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => {
      if (output.length >= SHELL_MAX_BUFFER) return;
      output += chunk.toString("utf8");
      if (output.length > SHELL_MAX_BUFFER) {
        output = output.slice(0, SHELL_MAX_BUFFER);
      }
    });
    child.on("error", () => finish(""));
    child.on("close", (code) => {
      finish(code === 0 ? output : "");
    });
  });
}

async function resolveShellEnv(options = {}) {
  const baseEnv = { ...(options.env || process.env) };
  delete baseEnv.ELECTRON_RUN_AS_NODE;

  const platform = options.platform || process.platform;
  const homeDir = options.homeDir ?? baseEnv.HOME ?? os.homedir();
  if (platform !== "darwin" || baseEnv.AGENTA_SKIP_SHELL_ENV === "1") {
    return baseEnv;
  }

  const shellPath = baseEnv.SHELL || "/bin/zsh";
  const stdout = options.readShellEnv
    ? await options.readShellEnv(shellPath, baseEnv)
    : await readLoginShellEnv(shellPath, baseEnv);

  const parsed = parseShellEnvOutput(stdout);
  baseEnv.PATH = mergePath(parsed.PATH || "", baseEnv.PATH || "", homeDir);

  for (const key of ALLOWLISTED_KEYS) {
    if (!baseEnv[key] && parsed[key]) {
      baseEnv[key] = parsed[key];
    }
  }

  return baseEnv;
}

module.exports = {
  ALLOWLISTED_KEYS,
  FALLBACK_PATHS,
  mergePath,
  parseShellEnvOutput,
  resolveShellEnv,
};
