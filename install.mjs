#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { applyEdits, modify, parse, printParseErrorCode } from "jsonc-parser";

const REPO_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_SRC = path.join(REPO_DIR, "plugin", "sandbox-escape.js");

const SANDBOX_BASE = "@hamzaabili/opencode-sandbox";
const AUTO_MODE_BASE = "@mellena1/opencode-auto-mode";
const SANDBOX_PLUGIN = `${SANDBOX_BASE}@0.4.0`;
const AUTO_MODE_PLUGIN = `${AUTO_MODE_BASE}@0.5.2`;

const ESCALATION_RULE = {
  action: "shell_escalated",
  resource: "*",
  effect: "ask",
};

const DEFAULT_POLICY = {
  network: "deny",
  mode: "enforce",
  toolGuard: "enforce",
  webfetch: "allow",
};

const USAGE = `Usage: node install.mjs [options]

Options:
  --config-dir <path>     OpenCode config directory
                          (default: $OPENCODE_CONFIG_DIR, $XDG_CONFIG_HOME/opencode, ~/.config/opencode)
  --judge-model <spec>    Reviewer model for auto-mode: provider/model[#variant]
                          e.g. opencode-go/deepseek-v4.1-flash#low
                          If omitted, auto-mode uses the location's default model.
  --dry-run               Show planned changes without writing files
  --skip-version-check    Do not check that the opencode CLI is V2
  -h, --help              Show this help
`;

function parseArgs(argv) {
  const options = {
    configDir: undefined,
    judgeModelSpec: undefined,
    dryRun: false,
    skipVersionCheck: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--config-dir") {
      const value = argv[++i];
      if (!value) throw new Error("--config-dir requires a value");
      options.configDir = value;
    } else if (arg.startsWith("--config-dir=")) {
      options.configDir = arg.slice("--config-dir=".length);
    } else if (arg === "--judge-model") {
      const value = argv[++i];
      if (!value) throw new Error("--judge-model requires a value");
      options.judgeModelSpec = value;
    } else if (arg.startsWith("--judge-model=")) {
      options.judgeModelSpec = arg.slice("--judge-model=".length);
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--skip-version-check") {
      options.skipVersionCheck = true;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function resolveConfigDir(flagValue) {
  if (flagValue) return path.resolve(flagValue);
  if (process.env.OPENCODE_CONFIG_DIR) return path.resolve(process.env.OPENCODE_CONFIG_DIR);
  const base = process.env.XDG_CONFIG_HOME
    ? path.resolve(process.env.XDG_CONFIG_HOME)
    : path.join(os.homedir(), ".config");
  return path.join(base, "opencode");
}

function parseJudgeModel(spec) {
  const hash = spec.indexOf("#");
  const ref = hash === -1 ? spec : spec.slice(0, hash);
  const variant = hash === -1 ? undefined : spec.slice(hash + 1);
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) {
    throw new Error(`--judge-model must be provider/model[#variant], got "${spec}"`);
  }
  if (variant !== undefined && !variant) {
    throw new Error(`--judge-model has an empty #variant: "${spec}"`);
  }
  const model = {
    providerID: ref.slice(0, slash),
    id: ref.slice(slash + 1),
  };
  if (variant) model.variant = variant;
  return model;
}

function checkOpencodeVersion(skip) {
  if (skip) return;
  const result = spawnSync("opencode", ["--version"], { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    console.warn("warning: could not run `opencode --version`; continuing (OpenCode V2 is required)");
    return;
  }
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(`${result.stdout ?? ""}${result.stderr ?? ""}`);
  if (!match) {
    console.warn("warning: could not parse `opencode --version`; continuing (OpenCode V2 is required)");
    return;
  }
  const major = Number(match[1]);
  if (major < 2) {
    throw new Error(
      `OpenCode ${match[0]} detected. This setup requires OpenCode V2. Upgrade first: https://opencode.ai/docs/`,
    );
  }
  console.log(`OpenCode ${match[0]} detected`);
}

function parseJsonc(text, file) {
  const errors = [];
  const data = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const first = errors[0];
    throw new Error(
      `Cannot parse ${file} as JSONC: ${printParseErrorCode(first.error)} at offset ${first.offset}`,
    );
  }
  if (data === undefined || data === null) return {};
  if (typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${file} must contain a JSON object at the top level`);
  }
  return data;
}

function formattingOptions(text) {
  return {
    tabSize: 2,
    insertSpaces: true,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  };
}

function setJsoncValue(text, dataPath, value, file) {
  const edits = modify(text, dataPath, value, { formattingOptions: formattingOptions(text) });
  const next = applyEdits(text, edits);
  parseJsonc(next, file);
  return next;
}

function entryPackageName(entry) {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && typeof entry.package === "string") return entry.package;
  return null;
}

function basePackageName(spec) {
  if (spec.startsWith("@")) {
    const slash = spec.indexOf("/");
    if (slash === -1) return spec;
    const at = spec.indexOf("@", slash);
    return at === -1 ? spec : spec.slice(0, at);
  }
  const at = spec.indexOf("@");
  return at === -1 ? spec : spec.slice(0, at);
}

function findPluginIndex(entries, baseName) {
  return entries.findIndex((entry) => {
    const pkg = entryPackageName(entry);
    return pkg !== null && basePackageName(pkg) === baseName;
  });
}

function makeAutoModeEntry(existing, judgeModel) {
  const existingOptions =
    existing && typeof existing === "object" && !Array.isArray(existing) && existing.options &&
    typeof existing.options === "object" && !Array.isArray(existing.options)
      ? existing.options
      : {};
  const options = { ...existingOptions, review: "prompts" };
  if (judgeModel) options.model = judgeModel;
  const base = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
  const entry = {
    ...base,
    package: base.package ?? AUTO_MODE_PLUGIN,
    options,
  };
  if (!judgeModel && existingOptions.model !== undefined) entry.options.model = existingOptions.model;
  return entry;
}

function mergeConfig(text, file, judgeModel) {
  let next = text;

  const ensureArray = (key) => {
    const data = parseJsonc(next, file);
    if (data[key] === undefined) {
      next = setJsoncValue(next, [key], [], file);
      return;
    }
    if (!Array.isArray(data[key])) {
      throw new Error(`"${key}" in ${file} must be an array`);
    }
  };

  ensureArray("plugins");

  // Sandbox plugin
  {
    const data = parseJsonc(next, file);
    const entries = data.plugins;
    if (findPluginIndex(entries, SANDBOX_BASE) === -1) {
      next = setJsoncValue(next, ["plugins", entries.length], SANDBOX_PLUGIN, file);
    }
  }

  // Auto-mode plugin (object with options)
  {
    const data = parseJsonc(next, file);
    const entries = data.plugins;
    const index = findPluginIndex(entries, AUTO_MODE_BASE);
    if (index === -1) {
      const entry = makeAutoModeEntry(undefined, judgeModel);
      next = setJsoncValue(next, ["plugins", entries.length], entry, file);
    } else {
      const desired = makeAutoModeEntry(entries[index], judgeModel);
      if (!isDeepStrictEqual(desired, entries[index])) {
        next = setJsoncValue(next, ["plugins", index], desired, file);
      }
    }
  }

  // Permission rule for explicit escalation requests
  ensureArray("permissions");
  {
    const data = parseJsonc(next, file);
    const rules = data.permissions;
    const hasRule = rules.some(
      (rule) =>
        rule &&
        typeof rule === "object" &&
        rule.action === ESCALATION_RULE.action &&
        rule.resource === ESCALATION_RULE.resource &&
        rule.effect === ESCALATION_RULE.effect,
    );
    if (!hasRule) {
      next = setJsoncValue(next, ["permissions", rules.length], ESCALATION_RULE, file);
    }
  }

  return next;
}

function mergePolicy(text, file) {
  let policy;
  try {
    policy = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} must be strict JSON (no comments): ${error.message}`);
  }
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error(`${file} must contain a JSON object at the top level`);
  }
  let changed = false;
  for (const [key, value] of Object.entries(DEFAULT_POLICY)) {
    if (policy[key] === undefined) {
      policy[key] = value;
      changed = true;
    }
  }
  if ("unsandboxedCommands" in policy) {
    delete policy.unsandboxedCommands;
    changed = true;
  }
  return { policy, changed, text: changed ? `${JSON.stringify(policy, null, 2)}\n` : text };
}

function resolveConfigFile(configDir) {
  for (const name of ["opencode.jsonc", "opencode.json"]) {
    const candidate = path.join(configDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(configDir, "opencode.jsonc");
}

function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }

  const judgeModel = options.judgeModelSpec ? parseJudgeModel(options.judgeModelSpec) : undefined;
  if (process.platform === "win32") {
    throw new Error(
      "Native Windows is not supported by the sandbox plugin (it fails closed on win32). " +
        "Install OpenCode, Node.js and this repository inside WSL2 (Linux), then run the installer from the WSL shell. See README → Windows (WSL2).",
    );
  }
  checkOpencodeVersion(options.skipVersionCheck);

  const configDir = resolveConfigDir(options.configDir);
  const configFile = resolveConfigFile(configDir);
  const policyFile = path.join(configDir, "opencode-sandbox.json");
  const pluginDest = path.join(configDir, "plugins", "sandbox-escape.js");

  const plan = [];
  const stage = (file, oldContent, newContent, label) => {
    if (oldContent === newContent) return;
    plan.push({ file, oldContent, newContent, label });
  };

  // 1. Local plugin
  if (!fs.existsSync(PLUGIN_SRC)) {
    throw new Error(`Plugin source not found: ${PLUGIN_SRC}`);
  }
  const pluginSrc = fs.readFileSync(PLUGIN_SRC, "utf8");
  const pluginOld = fs.existsSync(pluginDest) ? fs.readFileSync(pluginDest, "utf8") : null;
  stage(pluginDest, pluginOld, pluginSrc, "local shell escalation plugin");

  // 2. Trusted sandbox policy
  const policyOld = fs.existsSync(policyFile) ? fs.readFileSync(policyFile, "utf8") : null;
  const policyNew =
    policyOld === null
      ? `${JSON.stringify(DEFAULT_POLICY, null, 2)}\n`
      : mergePolicy(policyOld, policyFile).text;
  stage(policyFile, policyOld, policyNew, "sandbox trusted policy");

  // 3. opencode.json(c)
  const configOld = fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : null;
  const configText =
    configOld ?? `{\n  "$schema": "https://opencode.ai/config.json"\n}\n`;
  const configNew = mergeConfig(configText, configFile, judgeModel);
  stage(configFile, configOld, configNew, "OpenCode config (plugins + shell_escalated rule)");

  if (options.dryRun) {
    if (plan.length === 0) {
      console.log("Everything is already installed; no changes needed.");
    } else {
      console.log("Dry run — would apply:");
      for (const item of plan) {
        console.log(`  - ${item.label}: ${item.oldContent === null ? "create" : "update"} ${item.file}`);
      }
    }
    return;
  }

  if (plan.length === 0) {
    console.log("Everything is already installed; no changes needed.");
  } else {
    const stamp = timestamp();
    for (const item of plan) {
      fs.mkdirSync(path.dirname(item.file), { recursive: true });
      if (item.oldContent !== null) {
        const backup = `${item.file}.bak.${stamp}`;
        fs.copyFileSync(item.file, backup);
        console.log(`backup: ${backup}`);
      }
      fs.writeFileSync(item.file, item.newContent);
      console.log(`${item.oldContent === null ? "created" : "updated"}: ${item.file} (${item.label})`);
    }
  }

  if (judgeModel) {
    console.log(`judge model: ${judgeModel.providerID}/${judgeModel.id}${judgeModel.variant ? `#${judgeModel.variant}` : ""}`);
  } else {
    console.log(
      "judge model: not set — auto-mode will use the location's default model. " +
        "Re-run with --judge-model provider/model[#variant] to choose a cheap reviewer.",
    );
  }

  console.log(`
Next steps:
  1. Open a new OpenCode session (or continue an existing one).
  2. Verify the sandbox: run a normal shell command \`echo $HOME\`; it should show
     a synthetic path like /Users/<you>/.cache/opencode-sandbox-.../home (macOS).
  3. Verify escalation: ask the agent to run a shell command with
     sandbox_permissions="require_escalated" and a justification; the approval
     model should decide, and an allowed command runs on the host.
  4. If verification fails, check the OpenCode log and the auto-mode log
     (auto-mode writes events.log to your OS temp directory, in opencode-auto-mode/).
`);
}

try {
  main();
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
