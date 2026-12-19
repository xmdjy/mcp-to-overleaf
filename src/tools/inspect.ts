import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveProject } from "../overleaf/project-resolver.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { discoverProjects } from "../overleaf/discovery.js";
import {
  buildProgressHandler,
  formatErrorResult,
  formatSuccessResult,
  readOnlyAnnotations,
  type ToolRuntimeDeps,
} from "./shared.js";

const text = z.string().min(1).optional();
const line = z.number().int().positive().optional();
export const inspectSchema = z
  .object({
    view: z.enum(["projects", "tree", "outline", "source", "references", "checks", "comments", "diff"], {
      errorMap: () => ({ message: "Unknown inspection view." }),
    }),
    project: text,
    query: text,
    path: text,
    root: text,
    startLine: line,
    endLine: line,
    direction: z.enum(["pull", "publish"], { errorMap: () => ({ message: "Invalid direction." }) }).optional(),
    status: text,
    includeContext: z.boolean().optional(),
    depth: z.number().int().nonnegative().optional(),
    limit: line,
    profile: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
  })
  .strict("Unrecognized inspect arguments.");

export function registerInspect(server: McpServer, deps: ToolRuntimeDeps) {
  server.registerTool(
    "overleaf_inspect",
    {
      description:
        "List accessible Overleaf projects with view=projects. Other views are reserved for later milestones.",
      annotations: readOnlyAnnotations,
      inputSchema: inspectSchema,
    },
    async (args, extra) => {
      try {
        if (args.view !== "projects") {
          throw new OverleafMcpError(
            "CAPABILITY_UNAVAILABLE",
            "This inspection view is not available in Milestone 1.",
            {
              nextAction: "Use the projects view.",
              suggestedArgs: { view: "projects" },
            },
          );
        }
        const progress = buildProgressHandler(extra);
        const project = args.project ? resolveProject(args.project, deps.config, deps.state.listBindings()) : undefined;
        await progress(0, 1, "Discovering Overleaf projects");
        const result = await discoverProjects(deps, {
          profile: args.profile ?? project?.binding?.profile,
          origin: project?.origin,
          query: args.query,
          limit: args.limit,
          signal: extra.signal,
        });
        await progress(1, 1, "Discovery complete");
        const lines = result.projects.map(p => "- " + p.name + " (" + p.projectId + ")");
        return formatSuccessResult(lines.join("\n") || "No matching projects.", result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );
}
