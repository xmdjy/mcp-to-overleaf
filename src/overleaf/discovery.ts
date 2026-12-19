import type { Config } from "../config.js";
import type { WebTransport } from "../backends/web/transport.js";
import { listProjects } from "../backends/web/projects.js";
import type { CredentialStore, ProfileMetadata } from "./credentials.js";
import { OverleafMcpError } from "./errors.js";
import type { ProjectBinding, SyncBackend } from "./types.js";

export function needsDefaultOrigin(input: string, bindings: readonly ProjectBinding[]): boolean {
  return /^[a-f\d]{24}$/i.test(input) && !bindings.some(b => b.projectId === input.toLowerCase());
}

export function selectOrigin(
  config: Config, profiles: ProfileMetadata[], profile: string, origin?: string, backend?: SyncBackend,
): string {
  if (!origin) {
    const matching = profiles.filter(p =>
      (!backend || p.mode === backend) && p.profile === profile && config.allowedOrigins.includes(p.origin));
    const web = matching.filter(p => p.mode === "web");
    const origins = new Set((web.length ? web : matching).map(p => p.origin));
    if (origins.size > 1 && !origins.has(config.baseUrl)) {
      throw new OverleafMcpError("AMBIGUOUS_PROJECT", "Select a project URL or specify the profile's base URL.");
    }
    origin = origins.size === 1 ? [...origins][0] : config.baseUrl;
  }
  if (!config.allowedOrigins.includes(origin)) {
    throw new OverleafMcpError("POLICY_DENIED", "The requested origin is outside the allowlist.");
  }
  return origin;
}

export async function discoverProjects(
  deps: { config: Config; credentials: CredentialStore; webTransport: WebTransport },
  options: { profile?: string; origin?: string; query?: string; limit?: number; signal?: AbortSignal },
) {
  const { config, credentials, webTransport } = deps;
  const profile = options.profile ?? config.defaultProfile;
  const origin = selectOrigin(config, await credentials.list(), profile, options.origin, "web");
  const credential = await credentials.get({ origin, profile, mode: "web" });
  if (!credential) {
    throw new OverleafMcpError("AUTH_REQUIRED", "No Web session for this profile.", {
      nextAction: "Run mcp-to-overleaf auth --mode web in a terminal.",
    });
  }
  const projects = await listProjects(webTransport, credential, options);
  return { origin, profile, projects };
}
