const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  ALLOWLISTED_KEYS,
  mergePath,
  parseShellEnvOutput,
  resolveShellEnv,
} = require("../electron/shell-env.cjs");

test("mergePath prioritizes shell PATH over current PATH and deduplicates segments", () => {
  const merged = mergePath(
    "/custom/bin::/opt/homebrew/bin:/usr/bin:",
    "/usr/bin:/local/tools:/custom/bin",
    "/Users/tester",
  );
  const parts = merged.split(":");
  assert.deepEqual(parts.slice(0, 4), [
    "/custom/bin",
    "/opt/homebrew/bin",
    "/usr/bin",
    "/local/tools",
  ]);
  assert.equal(parts.filter((entry) => entry === "/custom/bin").length, 1);
  assert.equal(parts.filter((entry) => entry === "/usr/bin").length, 1);
  assert.ok(parts.includes("/Users/tester/.local/bin"));
  assert.ok(parts.includes("/Users/tester/.cargo/bin"));
  assert.ok(parts.includes("/opt/homebrew/sbin"));
  assert.ok(!parts.includes(""));
});

test("parseShellEnvOutput ignores shell banner noise and non-allowlisted variables", () => {
  const stdout = [
    "/Users/tester/.zshenv:1: no such file",
    "Welcome banner",
    "__AGENTA_ENV_START__",
    "SECRET_TOKEN=should-not-pass",
    "ANTHROPIC_API_KEY=should-not-pass",
    "AGENTA_CLAUDE_BIN=/opt/bin/claude-agent-acp",
    "AGENTA_CLAUDE_HTTPS_PROXY=http://127.0.0.1:8888",
    "PATH=/opt/homebrew/bin:/usr/bin",
    "HTTPS_PROXY=http://127.0.0.1:7890",
    "AGENTA_ANTIGRAVITY_HTTPS_PROXY=http://127.0.0.1:17890",
    "AGENTA_LARK_CLI=/opt/homebrew/bin/lark-cli",
    "__AGENTA_ENV_END__",
    "PATH=/wrong/after",
  ].join("\n");

  const parsed = parseShellEnvOutput(stdout);
  assert.deepEqual(parsed, {
    PATH: "/opt/homebrew/bin:/usr/bin",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    AGENTA_ANTIGRAVITY_HTTPS_PROXY: "http://127.0.0.1:17890",
    AGENTA_CLAUDE_BIN: "/opt/bin/claude-agent-acp",
    AGENTA_CLAUDE_HTTPS_PROXY: "http://127.0.0.1:8888",
    AGENTA_LARK_CLI: "/opt/homebrew/bin/lark-cli",
  });
  assert.equal(parsed.SECRET_TOKEN, undefined);
  assert.ok(ALLOWLISTED_KEYS.includes("HTTPS_PROXY"));
  assert.ok(ALLOWLISTED_KEYS.includes("AGENTA_ANTIGRAVITY_HTTPS_PROXY"));
});

test("resolveShellEnv strips ELECTRON_RUN_AS_NODE and honors AGENTA_SKIP_SHELL_ENV=1", async () => {
  const skipped = await resolveShellEnv({
    platform: "darwin",
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      AGENTA_SKIP_SHELL_ENV: "1",
      PATH: "/usr/bin",
    },
    readShellEnv: () => {
      throw new Error("should not invoke login shell when skipped");
    },
  });
  assert.equal("ELECTRON_RUN_AS_NODE" in skipped, false);
  assert.equal(skipped.PATH, "/usr/bin");

  const resolved = await resolveShellEnv({
    platform: "darwin",
    homeDir: "/Users/tester",
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      PATH: "/usr/bin:/bin",
      CODEX_HOME: "/explicit/codex-home",
    },
    readShellEnv: async () => [
      "__AGENTA_ENV_START__",
      "PATH=/Users/tester/.nvm/bin:/opt/homebrew/bin",
      "CODEX_HOME=/shell/codex-home",
      "HTTP_PROXY=http://127.0.0.1:8080",
      "__AGENTA_ENV_END__",
    ].join("\n"),
  });
  assert.equal("ELECTRON_RUN_AS_NODE" in resolved, false);
  assert.equal(resolved.CODEX_HOME, "/explicit/codex-home");
  assert.equal(resolved.HTTP_PROXY, "http://127.0.0.1:8080");
  assert.ok(resolved.PATH.startsWith("/Users/tester/.nvm/bin:/opt/homebrew/bin:/usr/bin:/bin"));
});
