import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Config } from "../config.js";
import { listProjects } from "../backends/web/projects.js";
import { verifyWebSession, webAuthState } from "../backends/web/session.js";
import type { WebTransport } from "../backends/web/transport.js";
import { runProcess } from "../utils/process-runner.js";
import type { CredentialStore, ProfileMetadata } from "./credentials.js";
import { selectOrigin } from "./discovery.js";
import { validateWorkspaceRoot } from "./policy.js";
import type { CapabilityState, LocalTool, ProjectBinding, ProjectIdentity, WebAuthState } from "./types.js";

const versions: Record<LocalTool, string[]> = {
  git: ["--version"],
  latexmk: ["-norc", "-v"],
  docker: ["--version"],
  tectonic: ["--version"],
  pdftoppm: ["-v"],
  mutool: ["-v"],
  synctex: ["--version"],
};

export type ToolProbe = (tool: LocalTool, args: string[], signal: AbortSignal) => Promise<boolean>;

function hasWorkspace(binding: ProjectBinding | undefined, config: Config): boolean {
  if (!binding?.localRoot) return false;
  try {
    return statSync(validateWorkspaceRoot(config, binding.localRoot)).isDirectory();
  } catch {
    return false;
  }
}

async function available(tool: LocalTool, args: string[], signal: AbortSignal): Promise<boolean> {
  try {
    return (await runProcess(tool, args, { cwd: tmpdir(), signal, timeoutMs: 5000, maxOutputBytes: 65536 })).code === 0;
  } catch {
    return false;
  }
}

type Project = ProjectIdentity & { binding?: ProjectBinding };
type WebProbe = { web: WebAuthState; accessLevel?: string; visible?: boolean };
type LocalProbe = { local: CapabilityState["local"]; dockerImage: boolean };

// Only nonsecret facts are cached. Share in-flight work, including concurrent refreshes.
class ProbeCache<T> {
  private entries = new Map<string, { value: Promise<T>; expires?: number }>();

  clear() {
    this.entries.clear();
  }

  get(key: string, refresh: boolean, probe: () => Promise<T>) {
    const current = this.entries.get(key);
    if (current && (!current.expires || (!refresh && current.expires > Date.now()))) return current.value;
    const entry: { value: Promise<T>; expires?: number } = { value: probe() };
    this.entries.set(key, entry);
    entry.value.then(
      () => {
        entry.expires = Date.now() + 60_000;
      },
      () => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    );
    if (this.entries.size > 100) this.entries.delete(this.entries.keys().next().value!);
    return entry.value;
  }
}

export class Capabilities {
  private readonly localCache = new ProbeCache<LocalProbe>();
  private readonly webCache = new ProbeCache<WebProbe>();
  private readonly controller = new AbortController();

  constructor(
    private readonly config: Config,
    private readonly credentials: CredentialStore,
    private readonly transport: WebTransport,
    private readonly probeTool: ToolProbe = available,
  ) {}

  close() {
    this.controller.abort();
  }

  invalidateAuth() {
    this.webCache.clear();
  }

  private async localTools(): Promise<LocalProbe> {
    const { signal } = this.controller;
    signal.throwIfAborted();
    const tools = Object.keys(versions) as LocalTool[];
    const entries = await Promise.all(
      tools.map(async tool => [tool, await this.probeTool(tool, versions[tool], signal)] as const),
    );
    const local = Object.fromEntries(entries) as CapabilityState["local"];
    signal.throwIfAborted();
    const dockerImage =
      local.docker &&
      this.config.allowLocalCompile &&
      (await this.probeTool("docker", ["image", "inspect", "--format={{.Id}}", "--", this.config.dockerImage], signal));
    return { local, dockerImage };
  }

  async localStatus() {
    return (await this.localCache.get("tools", false, () => this.localTools())).local;
  }

  private async verify(profile: ProfileMetadata, project?: Project): Promise<WebProbe> {
    const { signal } = this.controller;
    try {
      const credential = await this.credentials.get(profile);
      if (!credential) return { web: "unconfigured" };
      if (project) {
        const [match] = await listProjects(this.transport, credential, { query: project.projectId, signal, limit: 1 });
        return { web: "verified", visible: match?.projectId === project.projectId, accessLevel: match?.accessLevel };
      }
      await verifyWebSession(this.transport, credential, signal);
      return { web: "verified" };
    } catch (error) {
      return { web: webAuthState(error) };
    }
  }

  async status(
    options: { project?: Project; origin?: string; profile?: string; refresh?: boolean } = {},
  ): Promise<CapabilityState> {
    const { project, refresh = false } = options;
    const binding = project?.binding;
    const profile = options.profile ?? binding?.profile ?? this.config.defaultProfile;
    const profiles = await this.credentials.list();
    const origin = selectOrigin(this.config, profiles, profile, project?.origin ?? options.origin);
    const matching = profiles.filter(p => p.origin === origin && p.profile === profile);
    const web = matching.find(p => p.mode === "web");
    const git = matching.some(p => p.mode === "git");
    const key = JSON.stringify([origin, profile, project?.projectId, web?.updatedAt]);
    const [tools, auth] = await Promise.all([
      this.localCache.get("tools", refresh, () => this.localTools()),
      web ? this.webCache.get(key, refresh, () => this.verify(web, project)) : ({ web: "unconfigured" } as WebProbe),
    ]);
    const { local, dockerImage } = tools;
    const enabled = this.config.allowLocalCompile;
    const remote = auth.web === "verified" && auth.visible !== false;
    return {
      origin,
      profile,
      local,
      auth: { web: auth.web, git: git ? "configured" : "unconfigured" },
      project: project && {
        origin,
        projectId: project.projectId,
        alias: binding?.alias,
        syncBackend: binding?.syncBackend,
        reviewPolicy: binding?.reviewPolicy,
        visible: auth.visible,
        accessLevel: auth.accessLevel,
      },
      source: { web: remote, git: git && local.git, local: hasWorkspace(binding, this.config) },
      compile: { remote, docker: dockerImage, latexmk: enabled && local.latexmk, tectonic: enabled && local.tectonic },
    };
  }
}
