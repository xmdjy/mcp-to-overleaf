import { spawn } from "cross-spawn";
import { KILL_GRACE_MS, MAX_LOG_BYTES } from "../config.js";
import { OverleafMcpError } from "../overleaf/errors.js";

export interface ProcessOptions {
  input?: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

const windows = process.platform === "win32";
const inherited = [
  "PATH",
  "HOME",
  "TEXMFVAR",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  ...(windows ? ["SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE"] : []),
];

export function sanitizedEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of inherited) {
    const value = overrides[key] ?? process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // The Linux secret service needs the caller's session bus. Never inherit
  // session variables automatically for other commands, particularly compilers.
  for (const key of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) {
    if (overrides[key]) env[key] = overrides[key];
  }
  return env;
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    /* the group may have already exited */
  }
}

export async function runProcess(
  command: string,
  args: string[],
  options: ProcessOptions = {},
): Promise<ProcessResult> {
  const { input, cwd, timeoutMs = 180000, signal, maxOutputBytes = MAX_LOG_BYTES } = options;
  if (signal?.aborted) throw new OverleafMcpError("CANCELLED", "Process cancelled.");
  if (
    !Number.isSafeInteger(maxOutputBytes) ||
    maxOutputBytes < 0 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 0x7fffffff
  ) {
    throw new OverleafMcpError("INVALID_ARGS", "Invalid process limits.");
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: sanitizedEnv(options.env),
      detached: !windows,
      windowsHide: true,
      stdio: "pipe",
    });
    const stdout: Buffer[] = [],
      stderr: Buffer[] = [];
    let bytes = 0;
    let failure: OverleafMcpError | undefined;
    let escalation: NodeJS.Timeout | undefined;
    function stop(reason: OverleafMcpError) {
      if (failure) return;
      failure = reason;
      const pid = child.pid;
      if (!pid) return;
      if (windows) {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          env: sanitizedEnv(),
          windowsHide: true,
          stdio: "ignore",
        });
        killer.once("error", () => child.kill());
        killer.once("exit", code => {
          if (code) child.kill();
        });
      } else {
        signalGroup(pid, "SIGTERM");
        escalation = setTimeout(() => signalGroup(pid, "SIGKILL"), KILL_GRACE_MS);
      }
    }
    const cancel = () => stop(new OverleafMcpError("CANCELLED", "Process cancelled."));
    const timer = setTimeout(() => stop(new OverleafMcpError("TIMEOUT", "Process timed out.")), timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });

    function capture(chunks: Buffer[], chunk: Buffer) {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) {
        stop(new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Process output exceeded its limit."));
      } else chunks.push(chunk);
    }
    child.stdout.on("data", chunk => capture(stdout, chunk));
    child.stderr.on("data", chunk => capture(stderr, chunk));
    child.on("error", () => {
      failure ??= new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Unable to start the requested program.");
    });
    child.once("close", code => {
      clearTimeout(timer);
      clearTimeout(escalation);
      // A descendant may still be running after closing its inherited pipes.
      if (escalation && child.pid) signalGroup(child.pid, "SIGKILL");
      signal?.removeEventListener("abort", cancel);
      if (failure) reject(failure);
      else
        resolve({
          code: code ?? -1,
          stdout: Buffer.concat(stdout).toString(),
          stderr: Buffer.concat(stderr).toString(),
        });
    });
    child.stdin.on("error", () => stop(new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Could not pipe input.")));
    child.stdin.end(input);
  });
}
