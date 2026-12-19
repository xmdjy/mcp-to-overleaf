import { spawn } from "cross-spawn";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, win32 } from "node:path";
import { KILL_GRACE_MS, MAX_LOG_BYTES } from "../config.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { isPathWithin } from "./path-guard.js";

export interface ProcessOptions {
  input?: string | Buffer;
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

export function windowsSystemExecutable(name: "powershell" | "taskkill" | "icacls" | "whoami") {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!root || !/^[A-Za-z]:[\\/]/.test(root) || root.includes("\0")) {
    throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Expected an absolute Windows SystemRoot.");
  }
  const dir = win32.join(root, "System32");
  return name === "powershell"
    ? win32.join(dir, "WindowsPowerShell", "v1.0", "powershell.exe")
    : win32.join(dir, name + ".exe");
}

// Resolve the executable before spawn. On Windows a bare command can search
// the working directory even if neither "." nor an empty entry is on PATH.
function resolveProgram(command: string, env: NodeJS.ProcessEnv, cwd: string): string {
  const excluded = [process.cwd(), cwd];
  const outside = (path: string) => !excluded.some(root => isPathWithin(root, path));
  const dirs: string[] = [];
  for (const entry of (env.PATH ?? "").split(delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, "$1");
    if (!isAbsolute(dir) || (windows && !/^[A-Za-z]:[\\/]/.test(dir))) continue;
    try {
      const real = realpathSync.native(dir);
      if (outside(real) && statSync(real).isDirectory()) dirs.push(real);
    } catch {
      // Missing or inaccessible PATH entry.
    }
  }
  env.PATH = dirs.join(delimiter) || process.execPath;
  if (isAbsolute(command)) return command;
  if (/^[\w.-]+$/.test(command)) {
    const suffixes = !windows || /\.(exe|com)$/i.test(command) ? [""] : [".exe", ".com"];
    for (const dir of dirs) {
      for (const suffix of suffixes) {
        const path = join(dir, command + suffix);
        try {
          if (!statSync(path, { throwIfNoEntry: false })?.isFile() || !outside(path)) continue;
          accessSync(path, constants.X_OK);
          return path;
        } catch {
          // Try the next trusted PATH entry.
        }
      }
    }
  }
  throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Cannot find the requested executable on PATH.");
}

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
  // Only the restrictive settings requested by compilerEnv may cross this
  // second allowlist. Never inherit TeX policy from the calling shell.
  for (const key of ["openin_any", "openout_any"]) {
    if (overrides[key] === "p") env[key] = "p";
  }
  // The Linux secret service needs the caller's session bus. Never inherit
  // session variables automatically for other commands, particularly compilers.
  for (const key of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) {
    if (overrides[key]) env[key] = overrides[key];
  }
  return env;
}

export function clipboardEnv({ DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR, PATH } = process.env): NodeJS.ProcessEnv {
  return { DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR, PATH };
}

/** A compiler runs inside an untrusted source tree. Empty and relative PATH
 * entries would search that tree for the engine, BibTeX or helper programs. */
export function compilerEnv(): NodeJS.ProcessEnv {
  const env = sanitizedEnv();
  const absolute = (env.PATH ?? "").split(delimiter).filter(dir => isAbsolute(dir.replace(/^"(.*)"$/, "$1")));
  // An empty PATH can mean the current directory. A regular file cannot be
  // searched as a directory, and process.execPath is absolute on every host.
  env.PATH = absolute.join(delimiter) || process.execPath;
  env.openin_any = "p";
  env.openout_any = "p";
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
  const result = await runProcessBytes(command, args, options);
  return { ...result, stdout: result.stdout.toString() };
}

/** Binary stdout is required for Git blobs and NUL-delimited tree records. */
export async function runProcessBytes(
  command: string,
  args: string[],
  options: ProcessOptions = {},
): Promise<Omit<ProcessResult, "stdout"> & { stdout: Buffer }> {
  const { input, cwd = tmpdir(), timeoutMs = 180000, signal, maxOutputBytes = MAX_LOG_BYTES } = options;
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
  // Linux clipboard tools need the desktop session, but no home, compiler
  // settings or other inherited environment. Still resolve PATH below.
  const env = ["wl-paste", "xclip", "xsel"].includes(command)
    ? clipboardEnv(options.env)
    : sanitizedEnv(options.env);
  const program = resolveProgram(command, env, cwd);
  const taskkill = windows ? windowsSystemExecutable("taskkill") : undefined;
  // Never inherit Git configuration, repository selectors, tracing, or tokens.
  // Only explicit Git requests can opt into these variables.
  if (command === "git") {
    for (const key of [
      "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_TERMINAL_PROMPT", "GIT_ALLOW_PROTOCOL",
      "GIT_INDEX_FILE", "GIT_ASKPASS", "MCP_GIT_TOKEN",
    ]) {
      const value = options.env?.[key];
      if (value !== undefined) env[key] = value;
    }
  }
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      env,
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
      if (taskkill) {
        const killer = spawn(taskkill, ["/pid", String(pid), "/T", "/F"], {
          cwd: tmpdir(),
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
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr).toString(),
        });
    });
    child.stdin.on("error", () => stop(new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Could not pipe input.")));
    child.stdin.end(input);
  });
}
