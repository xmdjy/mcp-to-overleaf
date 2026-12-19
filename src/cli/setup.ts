import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { OverleafMcpError } from "../overleaf/errors.js";
import { writePrivateJson } from "../overleaf/profiles.js";

interface SetupOptions {
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  write?: (line: string) => void;
}

function options(args: string[]) {
  try {
    return parseArgs({
      args,
      strict: true,
      options: {
        client: { type: "string", default: "antigravity" },
        name: { type: "string", default: "overleaf" },
        "config-path": { type: "string" },
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean" },
      },
    }).values;
  } catch {
    throw new OverleafMcpError("INVALID_ARGS", "Invalid setup arguments. Run mcp-to-overleaf --help.");
  }
}

function nodeCommand(execPath: string, env: NodeJS.ProcessEnv) {
  const temporary = /(^|[\\/])fnm_multishells[\\/]/i;
  const candidates = [execPath];
  if (temporary.test(execPath) && env.FNM_DIR && isAbsolute(env.FNM_DIR)) {
    candidates.push(join(env.FNM_DIR, "aliases", "default", process.platform === "win32" ? "node.exe" : "bin/node"));
  }
  for (const candidate of candidates) {
    try {
      const command = realpathSync.native(candidate);
      if (!temporary.test(command) && statSync(command).isFile()) return { command };
    } catch {
      // A shell's fnm symlink can disappear before setup finishes.
    }
  }
  return {
    command: execPath,
    warning: "Could not resolve a stable Node executable. Replace command with a permanent absolute Node path.",
  };
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new OverleafMcpError("INVALID_ARGS", "Expected JSON objects for the config, mcpServers and selected server.");
  }
  return value as Record<string, unknown>;
}

function readConfig(path: string): Record<string, unknown> {
  let data: unknown;
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return {};
    if (!stat.isFile()) throw new OverleafMcpError("INVALID_PATH", "Expected a regular client config file.");
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)));
  } catch (error) {
    if (error instanceof OverleafMcpError) throw error;
    // JSON parser errors can include secrets from other server entries.
    throw new OverleafMcpError("INVALID_ARGS", "Cannot read client config as valid UTF-8 JSON. File left unchanged.");
  }
  return object(data);
}

export async function runSetup(args: string[], overrides: SetupOptions = {}) {
  const { client, name, "config-path": path, "dry-run": dryRun, json } = options(args);
  if (client !== "antigravity" && client !== "cursor") {
    throw new OverleafMcpError("INVALID_ARGS", "Choose --client antigravity or cursor.");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name) || name === "constructor" || name === "prototype") {
    throw new OverleafMcpError("INVALID_ARGS", "Invalid MCP server name.");
  }
  if (path !== undefined && (!path.trim() || /[\0\r\n]/.test(path))) {
    throw new OverleafMcpError("INVALID_PATH", "Invalid client config path.");
  }
  const env = overrides.env ?? process.env;
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  const configPath = resolve(path ?? join(home, client === "cursor" ? ".cursor/mcp.json" : ".gemini/config/mcp_config.json"));
  const { command, warning } = nodeCommand(overrides.execPath ?? process.execPath, env);
  const entry = { command, args: [resolve(import.meta.dirname, "../../dist/index.js")] };
  const config = readConfig(configPath);
  const servers = config.mcpServers === undefined ? {} : object(config.mcpServers);
  const existing = Object.hasOwn(servers, name) ? object(servers[name]) : {};
  if (!dryRun) {
    servers[name] = { ...existing, ...entry };
    config.mcpServers = servers;
    try {
      mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
      await writePrivateJson(configPath, config);
    } catch {
      throw new OverleafMcpError("INVALID_PATH", "Cannot write the client config. Check the path and permissions.");
    }
  }
  // Display only the fields setup owns. Existing config may contain credentials.
  const write = overrides.write ?? (line => process.stdout.write(line + "\n"));
  if (json) return write(JSON.stringify({ client, name, configPath, entry, dryRun, warning }, null, 2));
  write(`${dryRun ? "Would configure" : "Configured"} ${name} in ${configPath}`);
  write(JSON.stringify(entry, null, 2));
  if (warning) write(warning);
}
