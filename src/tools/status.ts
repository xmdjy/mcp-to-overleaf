import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveProject } from "../overleaf/project-resolver.js";
import {
  buildProgressHandler,
  formatErrorResult,
  formatSuccessResult,
  readOnlyAnnotations,
  type ToolRuntimeDeps,
} from "./shared.js";

export function registerStatus(server: McpServer, deps: ToolRuntimeDeps) {
  server.registerTool(
    "overleaf_status",
    {
      description:
        "Check profile authentication, local tools and project prerequisites. Git credentials are not tested against a remote.",
      annotations: readOnlyAnnotations,
      inputSchema: z
        .object({ project: z.string().min(1).optional(), refresh: z.boolean().optional() })
        .strict("Unrecognized status arguments."),
    },
    async (args, extra) => {
      try {
        const progress = buildProgressHandler(extra);
        const project = args.project ? resolveProject(args.project, deps.config, deps.state.listBindings()) : undefined;
        await progress(0, 1, "Checking tools and authentication");
        const status = await deps.capabilities.status({ project, refresh: args.refresh });
        await progress(1, 1, "Checks complete");
        const tools = Object.entries(status.local)
          .filter(([, present]) => present)
          .map(([name]) => name);
        const text = [
          "**" + status.profile + "** at " + status.origin,
          status.project && "Project " + status.project.projectId + " · " + (status.project.syncBackend ?? "unbound"),
          "Web " + status.auth.web + " · Git " + status.auth.git,
          "Local tools " + (tools.join(", ") || "none detected"),
        ]
          .filter(Boolean)
          .join("\n\n");
        return formatSuccessResult(text, status);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );
}
