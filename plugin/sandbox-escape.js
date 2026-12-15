import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_CHARS = 40_000;

const ESCALATION_GUIDE = `Sandbox escalation:
Commands run inside an OS sandbox (the workspace is writable; the host home is hidden and network access is denied). If a command that is important for the user's request fails because of the sandbox (for example DNS/network errors, registry or dependency download failures, writes outside the workspace, or needing host credentials), or needs a GUI app, rerun it with sandbox_permissions="require_escalated" and a short user-facing justification. Do not message the user before requesting escalation. Every escalated call is reviewed by an approval model, which may allow it, deny it, or ask the user. Be judicious with escalation and do not try to bypass approvals or use escalation for routine commands that work inside the sandbox. Omit sandbox_permissions and justification for normal sandboxed commands.`;

const SHELL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description: "Shell command string to execute",
    },
    workdir: {
      type: "string",
      description:
        "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead.",
    },
    timeout: {
      type: "number",
      description:
        "Optional timeout in milliseconds (default 120000). When it expires, a foreground command moves to the background and a background command is stopped.",
    },
    background: {
      type: "boolean",
      description:
        "Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use '&' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion.",
    },
    sandbox_permissions: {
      type: "string",
      enum: ["use_default", "require_escalated"],
      description:
        'Per-command sandbox override. Defaults to "use_default" (sandboxed). Use "require_escalated" to request running this command outside the sandbox on the host; requires justification.',
    },
    justification: {
      type: "string",
      description:
        'Short user-facing reason why this command must run outside the sandbox. Required with sandbox_permissions="require_escalated"; omit otherwise.',
    },
  },
  required: ["command"],
  additionalProperties: false,
};

function clip(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n[... truncated ${text.length - MAX_OUTPUT_CHARS} chars]`;
}

function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function runOnHost(command, cwd, timeoutMs, signal) {
  return new Promise((resolve) => {
    const shell = process.env.SHELL || "/bin/bash";
    const child = spawn(shell, ["-lc", command], {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const onAbort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code: null, signal: null, stdout, stderr, error: String(error), timedOut });
    });
    child.on("close", (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code, signal: sig, stdout, stderr, timedOut });
    });
  });
}

function formatResult(result, timeoutMs) {
  const parts = [];
  if (result.error) parts.push(`spawn error: ${result.error}`);
  if (result.timedOut) parts.push(`timed out after ${timeoutMs / 1000}s`);
  parts.push(
    `exit code: ${result.code ?? "none"}${result.signal ? ` (signal ${result.signal})` : ""}`,
  );
  if (result.stdout.trim()) parts.push(`stdout:\n${clip(result.stdout)}`);
  if (result.stderr.trim()) parts.push(`stderr:\n${clip(result.stderr)}`);
  return parts.join("\n");
}

export default {
  id: "sandbox-escape",
  async setup(ctx) {
    const fallbackCwd = ctx.location?.directory ?? process.cwd();

    async function sessionDirectory(sessionID) {
      try {
        const session = await ctx.session.get({ sessionID });
        const dir = session?.location?.directory;
        if (typeof dir === "string" && dir) return dir;
      } catch {
        // fall back to the plugin location directory
      }
      return fallbackCwd;
    }

    async function assertEscalation(context, command, justification, workdir) {
      const input = {
        sessionID: context.sessionID,
        agent: context.agent,
        source: { type: "tool", messageID: context.messageID, id: context.id },
        action: "shell_escalated",
        resources: [command, `justification: ${justification}`],
      };
      if (typeof workdir === "string" && workdir) input.metadata = { workdir };
      await ctx.permission.assert(input);
    }

    async function runEscalated(input, context) {
      const command = typeof input?.command === "string" ? input.command.trim() : "";
      const justification = typeof input?.justification === "string" ? input.justification.trim() : "";
      if (!command) throw new Error("command is required");
      if (!justification) {
        throw new Error(
          'justification is required when sandbox_permissions="require_escalated"; provide a short reason for the escalation',
        );
      }
      if (input.background === true) {
        throw new Error(
          'sandbox_permissions="require_escalated" does not support background=true; run a foreground command',
        );
      }

      await context.progress({ status: `reviewing sandbox escalation: ${command.slice(0, 80)}` });
      await assertEscalation(context, command, justification, input.workdir);

      const base = await sessionDirectory(context.sessionID);
      const workdir = typeof input.workdir === "string" && input.workdir ? expandHome(input.workdir) : base;
      const cwd = path.isAbsolute(workdir) ? workdir : path.resolve(base, workdir);
      const timeoutMs =
        typeof input.timeout === "number" && Number.isFinite(input.timeout) && input.timeout > 0
          ? input.timeout
          : DEFAULT_TIMEOUT_MS;

      const started = Date.now();
      const result = await runOnHost(command, cwd, timeoutMs, context.signal);
      const wallTimeSeconds = (Date.now() - started) / 1000;
      const output = {
        exitCode: result.code ?? null,
        wallTimeSeconds,
        output: `${result.stdout}${result.stderr}${result.timedOut ? "\n[timed out]" : ""}${result.error ? `\n[spawn error: ${result.error}]` : ""}`,
      };
      if (result.signal) output.signal = result.signal;
      if (result.timedOut) output.killed = "timed out";
      else if (result.signal) output.killed = `signal ${result.signal}`;
      return { content: formatResult(result, timeoutMs), output };
    }

    await ctx.tool.transform((editor) => {
      editor.update("shell", (tool) => {
        const originalExecute = tool.execute;
        tool.description = `${tool.description}\n\n${ESCALATION_GUIDE}`;
        tool.input = SHELL_INPUT_SCHEMA;
        tool.execute = async (input, context) => {
          const mode = input?.sandbox_permissions ?? "use_default";
          if (mode === "require_escalated") {
            return runEscalated(input, context);
          }
          if (mode !== "use_default") {
            throw new Error(`unsupported sandbox_permissions value: ${String(mode)}`);
          }
          const clean = { ...input };
          delete clean.sandbox_permissions;
          delete clean.justification;
          return originalExecute(clean, context);
        };
      });
    });
  },
};
