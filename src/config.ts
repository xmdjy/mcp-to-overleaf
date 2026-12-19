import { delimiter, join, resolve } from "node:path";
import { homedir } from "node:os";
import { realpathSync, statSync } from "node:fs";
import { OverleafMcpError } from "./overleaf/errors.js";
import { normalizeOrigin, validateProfile } from "./overleaf/identity.js";
import { projectKey } from "./overleaf/project-resolver.js";
import { readProfiles } from "./overleaf/profiles.js";

export { normalizeOrigin, validateProfile };

export const MAX_FILE_READ_BYTES = 2 * 1024 * 1024;
export const MAX_ASSET_BYTES = 25 * 1024 * 1024;
export const MAX_ZIP_BYTES = 100 * 1024 * 1024;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 2000;
export const MAX_LOG_BYTES = 8 * 1024 * 1024;
export const MAX_LOG_SLICE_BYTES = 64 * 1024;
export const MAX_HTTP_JSON_BYTES = 8 * 1024 * 1024;
export const MAX_OT_DOC_BYTES = 2 * 1024 * 1024;
export const MAX_RETAINED_BUILDS = 32;
export const MAX_RENDER_PAGES = 5;
export const MAX_RENDER_BYTES = 8 * 1024 * 1024;
export const KILL_GRACE_MS = 3000;

export const logLevels = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof logLevels)[number];
export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  function invalid(key: string): never {
    throw new OverleafMcpError("INVALID_ARGS", "Invalid OVERLEAF_MCP_" + key);
  }
  function value(key: string, fallback: string) {
    const raw = env["OVERLEAF_MCP_" + key] ?? fallback;
    if (!raw.trim() || raw.includes("\0")) invalid(key);
    return raw;
  }
  function bool(key: string, fallback: boolean) {
    const raw = value(key, String(fallback));
    if (raw !== "true" && raw !== "false") invalid(key);
    return raw === "true";
  }
  function integer(key: string, fallback: number, min: number, max: number) {
    const raw = value(key, String(fallback));
    if (!/^\d+$/.test(raw) || +raw < min || +raw > max) invalid(key);
    return +raw;
  }
  const homeDir = resolve(value("HOME", join(homedir(), ".mcp-to-overleaf")));
  if (statSync(homeDir, { throwIfNoEntry: false })?.isDirectory() === false) invalid("HOME");
  const baseUrl = normalizeOrigin(value("BASE_URL", "https://www.overleaf.com"));
  const allowedOriginsExplicit = env.OVERLEAF_MCP_ALLOWED_ORIGINS !== undefined;
  const origins = allowedOriginsExplicit
    ? value("ALLOWED_ORIGINS", "")
        .split(",")
        .map(s => normalizeOrigin(s.trim()))
    : [baseUrl, ...readProfiles(homeDir).map(p => normalizeOrigin(p.origin))];
  const allowedRoots =
    env.OVERLEAF_MCP_ALLOWED_ROOTS?.split(delimiter).map(path => {
      if (!path.trim()) invalid("ALLOWED_ROOTS");
      try {
        const dir = realpathSync.native(path);
        if (statSync(dir).isDirectory()) return dir;
      } catch {
        /* report the setting without exposing filesystem details */
      }
      return invalid("ALLOWED_ROOTS");
    }) ?? [];
  // A project ID alone could also identify a different deployment's project.
  const trustedProjects = env.OVERLEAF_MCP_TRUSTED_PROJECTS?.split(",").map(value => {
    const parts = /^(https?:\/\/[^/]+)\/project\/([a-f0-9]{24})\/?$/i.exec(value.trim());
    if (!parts) return invalid("TRUSTED_PROJECTS");
    return projectKey({ origin: parts[1], projectId: parts[2] });
  }) ?? [];
  const logLevel = logLevels.find(level => level === value("LOG_LEVEL", "info")) ?? invalid("LOG_LEVEL");
  return {
    homeDir,
    baseUrl,
    allowedOrigins: [...new Set(origins)],
    allowedOriginsExplicit,
    allowedRoots,
    trustedProjects,
    allowLocalCompile: bool("ALLOW_LOCAL_COMPILE", true),
    allowShellEscape: bool("ALLOW_SHELL_ESCAPE", false),
    allowFileCredentials: bool("ALLOW_FILE_CREDENTIALS", false),
    allowChatAuth: bool("ALLOW_CHAT_AUTH", true),
    dockerImage: value("DOCKER_IMAGE", "texlive/texlive:latest"),
    defaultProfile: validateProfile(value("DEFAULT_PROFILE", "default")),
    timeoutSec: integer("TIMEOUT_SEC", 180, 10, 1800),
    heartbeatMs: integer("HEARTBEAT_MS", 15000, 1000, 60000),
    buildTtlMs: integer("BUILD_TTL_MS", 3600000, 60000, 86400000),
    changeSetTtlMs: integer("CHANGESET_TTL_MS", 900000, 60000, 3600000),
    logLevel,
  };
}
