import { McpServer, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { NativeWebTransport } from "./backends/web/transport.js";
import { Capabilities, type ToolProbe } from "./overleaf/capabilities.js";
import { createCredentialStore } from "./overleaf/credentials.js";
import { OverleafMcpError } from "./overleaf/errors.js";
import { StateStore } from "./overleaf/state-store.js";
import { registerArtifact } from "./tools/artifact.js";
import { registerBuild } from "./tools/build.js";
import { registerConnect } from "./tools/connect.js";
import { registerPull } from "./tools/pull.js";
import { registerPublish } from "./tools/publish.js";
import { registerInspect } from "./tools/inspect.js";
import { formatErrorResult, type ToolRuntimeDeps } from "./tools/shared.js";
import { registerStatus } from "./tools/status.js";
import { readClipboard } from "./utils/clipboard.js";
import { version } from "./version.js";

export type ServerOverrides = Partial<ToolRuntimeDeps> & { probeTool?: ToolProbe };

export function createMcpOverleafServer(overrides: ServerOverrides = {}): McpServer {
  const config = overrides.config ?? loadConfig();
  const credentials = overrides.credentials ?? createCredentialStore(config);
  const webTransport = overrides.webTransport ?? new NativeWebTransport(config.timeoutSec * 1000);
  const capabilities =
    overrides.capabilities ?? new Capabilities(config, credentials, webTransport, overrides.probeTool);
  const state = overrides.state ?? new StateStore(config);
  const deps = {
    config, credentials, webTransport, capabilities, state,
    gitRemote: overrides.gitRemote, readClipboard: overrides.readClipboard ?? readClipboard,
  };
  const shutdown = new AbortController();
  const active = new Set<Promise<unknown>>();
  let draining: Promise<void> | undefined;

  async function drain() {
    shutdown.abort();
    try {
      // Shared probes have their own cancellation controller. Waiting for
      // status/build callbacks before cancelling those probes can deadlock.
      capabilities.close();
    } finally {
      if (active.size) await Promise.allSettled(active);
      try {
        webTransport.close?.();
      } finally {
        state.close();
      }
    }
  }

  // close() can be called before connect(). A peer disconnect only fires onclose.
  class OverleafServer extends McpServer {
    // Inspect and status can also take locks, create previews or recover a
    // workspace. Track every tool, including callbacks still resolving a project.
    override registerTool: McpServer["registerTool"] = (name, config, callback) => {
      const tracked = async (...args: Parameters<typeof callback>) => {
        if (shutdown.signal.aborted) {
          return formatErrorResult(new OverleafMcpError("CANCELLED", "Server is shutting down."));
        }
        // Both SDK signatures (with and without inputSchema) pass extra last.
        const extra = args[args.length - 1] as Parameters<ToolCallback>[0];
        extra.signal = AbortSignal.any([extra.signal, shutdown.signal]);
        const pending = Promise.resolve().then(async () => {
          let release;
          try {
            release = state.beginCacheUse();
            return await Reflect.apply(callback, undefined, args);
          } catch (error) {
            return formatErrorResult(error);
          } finally {
            release?.();
          }
        });
        active.add(pending);
        try {
          return await pending;
        } finally {
          active.delete(pending);
        }
      };
      return super.registerTool(name, config, tracked as typeof callback);
    };

    override async close() {
      draining ??= drain();
      try {
        await super.close();
      } finally {
        await draining;
      }
    }
  }
  try {
    const server = new OverleafServer({ name: "mcp-to-overleaf", version });
    server.server.onclose = () => {
      draining ??= drain();
      void draining.catch(() => server.server.onerror?.(new Error("MCP shutdown failed.")));
    };
    registerStatus(server, deps);
    registerConnect(server, deps);
    registerInspect(server, deps);
    registerPull(server, deps);
    registerPublish(server, deps);
    registerBuild(server, deps);
    registerArtifact(server, deps);
    return server;
  } catch (error) {
    void drain().catch(() => {});
    throw error;
  }
}
