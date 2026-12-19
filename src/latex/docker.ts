import { randomUUID } from "node:crypto";
import { OverleafMcpError } from "../overleaf/errors.js";
import { compilerEnv, type ProcessOptions, type runProcess } from "../utils/process-runner.js";

export function inspectImageArgs(image: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]*$/.test(image)) {
    throw new OverleafMcpError("INVALID_ARGS", "Invalid OVERLEAF_MCP_DOCKER_IMAGE reference.");
  }
  return ["image", "inspect", "--format={{.Id}}", "--", image];
}

const userNamespaces = new WeakMap<typeof runProcess, { enabled: boolean; expires: number }>();

async function dockerUser(execute: typeof runProcess, { cwd, signal }: ProcessOptions) {
  if (!process.getuid || !process.getgid) return [];
  const host = ["--user", process.getuid() + ":" + process.getgid()];
  const cached = userNamespaces.get(execute);
  if (cached && cached.expires > Date.now()) return cached.enabled ? [] : host;
  try {
    const info = await execute("docker", ["info", "--format", "{{json .SecurityOptions}}"], {
      cwd, signal, env: compilerEnv(), timeoutMs: 5000, maxOutputBytes: 65536,
    });
    if (info.code !== 0) return host;
    // A remapped UID cannot open the caller's private staging files as the
    // numeric host UID. Leave container UID selection to the mapped daemon.
    const enabled = /\b(?:rootless|userns)\b/i.test(info.stdout);
    userNamespaces.set(execute, { enabled, expires: Date.now() + 60_000 });
    return enabled ? [] : host;
  } catch (error) {
    if (!(error instanceof OverleafMcpError) || signal?.aborted || error.code === "CANCELLED") throw error;
    return host;
  }
}

// Both operations expose exactly one input and a fresh, disposable output directory.
// --pull=never also protects against the image disappearing between inspect and run.
export async function runContainer(
  execute: typeof runProcess, image: string, input: { source: string } | { pdf: string },
  out: string, command: string[], options: ProcessOptions,
) {
  const container = "mcp-overleaf-" + randomUUID();
  const user = await dockerUser(execute, options);
  const mount = "source" in input ? input.source + ":/src:ro" : input.pdf + ":/input.pdf:ro";
  const args = [
    "run", "--rm", "--pull=never", "--network=none", "--name", container, ...user, "--env", "HOME=/tmp",
    "-v", mount, "-v", out + ":/out:rw", "--workdir", "source" in input ? "/src" : "/out",
    image, ...command,
  ];
  try {
    return await execute("docker", args, { ...options, env: compilerEnv() });
  } catch (error) {
    // Terminating the client alone may leave the daemon job running.
    if (!(error instanceof OverleafMcpError && error.code === "CAPABILITY_UNAVAILABLE")) {
      await execute("docker", ["rm", "-f", container], { cwd: options.cwd, env: compilerEnv(), timeoutMs: 5000 }).catch(() => {});
    }
    throw error;
  }
}
