import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { parse } from "jsonc-parser";

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INSTALLER = path.join(REPO_DIR, "install.mjs");

function runInstaller(args) {
  return spawnSync(
    process.execPath,
    [INSTALLER, "--skip-version-check", ...args],
    { encoding: "utf8" },
  );
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-sandbox-escalation-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readJsonc(file) {
  const errors = [];
  const data = parse(fs.readFileSync(file, "utf8"), errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  assert.deepEqual(errors, []);
  return data;
}

test("fresh install writes plugin, policy and config", (t) => {
  const configDir = tempDir(t);
  const result = runInstaller([
    "--config-dir",
    configDir,
    "--judge-model",
    "opencode-go/deepseek-v4.1-flash#low",
  ]);
  assert.equal(result.status, 0, result.stderr);

  const plugin = path.join(configDir, "plugins", "sandbox-escape.js");
  assert.ok(fs.existsSync(plugin));
  assert.equal(
    fs.readFileSync(plugin, "utf8"),
    fs.readFileSync(path.join(REPO_DIR, "plugin", "sandbox-escape.js"), "utf8"),
  );

  const config = readJsonc(path.join(configDir, "opencode.jsonc"));
  assert.deepEqual(config.plugins, [
    "@hamzaabili/opencode-sandbox@0.4.0",
    {
      package: "@mellena1/opencode-auto-mode@0.5.2",
      options: {
        review: "prompts",
        model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "low" },
      },
    },
  ]);
  assert.deepEqual(config.permissions, [
    { action: "shell_escalated", resource: "*", effect: "ask" },
  ]);

  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(configDir, "opencode-sandbox.json"), "utf8")),
    { network: "deny", mode: "enforce", toolGuard: "enforce", webfetch: "allow" },
  );
});

test("merges into existing config, preserves comments and other settings", (t) => {
  const configDir = tempDir(t);
  const configFile = path.join(configDir, "opencode.jsonc");
  fs.writeFileSync(
    configFile,
    `{
  "$schema": "https://opencode.ai/config.json",
  // keep this comment
  "model": "openai/gpt-5.2",
  "plugins": [
    "some-other-plugin",
  ],
  "permissions": [
    // existing rule
    { "action": "shell", "resource": "git reset*", "effect": "ask" },
  ],
}
`,
  );
  fs.writeFileSync(
    path.join(configDir, "opencode-sandbox.json"),
    `{
  "network": "deny",
  "unsandboxedCommands": ["git push *", "curl *"],
  "readablePaths": ["/tmp/foo"]
}
`,
  );

  const args = [
    "--config-dir",
    configDir,
    "--judge-model",
    "opencode-go/deepseek-v4.1-flash#low",
  ];
  const first = runInstaller(args);
  assert.equal(first.status, 0, first.stderr);

  const text = fs.readFileSync(configFile, "utf8");
  assert.match(text, /\/\/ keep this comment/);
  assert.match(text, /\/\/ existing rule/);
  const config = readJsonc(configFile);
  assert.equal(config.model, "openai/gpt-5.2");
  assert.equal(config.plugins[0], "some-other-plugin");
  assert.equal(config.plugins.filter((e) => e === "@hamzaabili/opencode-sandbox@0.4.0").length, 1);
  assert.equal(
    config.plugins.filter(
      (e) => typeof e === "object" && e.package.startsWith("@mellena1/opencode-auto-mode"),
    ).length,
    1,
  );
  assert.equal(
    config.permissions.filter((r) => r.action === "shell" && r.resource === "git reset*").length,
    1,
  );
  assert.equal(config.permissions.filter((r) => r.action === "shell_escalated").length, 1);

  const policy = JSON.parse(fs.readFileSync(path.join(configDir, "opencode-sandbox.json"), "utf8"));
  assert.equal("unsandboxedCommands" in policy, false);
  assert.deepEqual(policy.readablePaths, ["/tmp/foo"]);
  assert.equal(policy.mode, "enforce");

  const second = runInstaller(args);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /Everything is already installed/);
  assert.equal(fs.readFileSync(configFile, "utf8"), text);
});

test("existing auto-mode plugin entry is updated in place", (t) => {
  const configDir = tempDir(t);
  const configFile = path.join(configDir, "opencode.jsonc");
  fs.writeFileSync(
    configFile,
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: [
          "@hamzaabili/opencode-sandbox",
          { package: "@mellena1/opencode-auto-mode", options: { custom: true } },
        ],
        permissions: [],
      },
      null,
      2,
    ) + "\n",
  );

  const result = runInstaller(["--config-dir", configDir]);
  assert.equal(result.status, 0, result.stderr);
  const config = readJsonc(configFile);
  assert.equal(config.plugins.length, 2);
  assert.deepEqual(config.plugins[1], {
    package: "@mellena1/opencode-auto-mode",
    options: { custom: true, review: "prompts" },
  });
  assert.deepEqual(config.permissions, [
    { action: "shell_escalated", resource: "*", effect: "ask" },
  ]);
});

test("dry-run does not write files", (t) => {
  const configDir = tempDir(t);
  const result = runInstaller(["--config-dir", configDir, "--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Dry run/);
  assert.deepEqual(fs.readdirSync(configDir), []);
});
