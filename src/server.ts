import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { NativeWebTransport } from "./backends/web/transport.js";
import { Capabilities, type ToolProbe } from "./overleaf/capabilities.js";
import { createCredentialStore } from "./overleaf/credentials.js";
import { StateStore } from "./overleaf/state-store.js";
import { registerArtifact } from "./tools/artifact.js";
import { registerBuild } from "./tools/build.js";
import { registerPull } from "./tools/pull.js";
import { registerPublish } from "./tools/publish.js";
import { registerInspect } from "./tools/inspect.js";
import type { ToolRuntimeDeps } from "./tools/shared.js";
import { registerStatus } from "./tools/status.js";
import { version } from "./version.js";

export type ServerOverrides = Partial<ToolRuntimeDeps> & { probeTool?: ToolProbe };

export function createMcpOverleafServer(overrides: ServerOverrides = {}): McpServer {
  const config = overrides.config ?? loadConfig();
  const credentials = overrides.credentials ?? createCredentialStore(config);
  const webTransport = overrides.webTransport ?? new NativeWebTransport(config.timeoutSec * 1000);
  const capabilities =
    overrides.capabilities ?? new Capabilities(config, credentials, webTransport, overrides.probeTool);
  const state = overrides.state ?? new StateStore(config);
  const deps = { config, credentials, webTransport, capabilities, state, gitRemote: overrides.gitRemote };
  let closed = false;
  function dispose() {
    if (closed) return;
    closed = true;
    try {
      capabilities.close();
    } finally {
      try {
        webTransport.close?.();
      } finally {
        state.close();
      }
    }
  }

  // close() can be called before connect(). A peer disconnect only fires onclose.
  class OverleafServer extends McpServer {
    override async close() {
      try {
        await super.close();
      } finally {
        dispose();
      }
    }
  }
  try {
    const server = new OverleafServer({ name: "mcp-to-overleaf", version });
    server.server.onclose = dispose;
    registerStatus(server, deps);
    registerInspect(server, deps);
    registerPull(server, deps);
    registerPublish(server, deps);
    registerBuild(server, deps);
    registerArtifact(server, deps);
    return server;
  } catch (error) {
    dispose();
    throw error;
  }
}
