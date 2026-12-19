import { loadConfig } from "../config.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { version } from "../version.js";

const help = [
  "mcp-to-overleaf [serve]     Start the MCP server on stdin/stdout (also the default).",
  "mcp-to-overleaf --version",
  "mcp-to-overleaf setup [--client antigravity|cursor] [--name NAME] [--config-path PATH] [--dry-run] [--json]",
  "mcp-to-overleaf auth [--mode web|git] [--stdin|--clipboard] [--cookie-name NAME] [--file-store]",
  "mcp-to-overleaf auth status [--mode web|git]",
  "mcp-to-overleaf auth logout [--mode web|git]",
  "mcp-to-overleaf projects [--query TEXT] [--limit N] [--json] [--file-store]",
  "mcp-to-overleaf projects --bindings [--json]",
  "mcp-to-overleaf projects add ALIAS ID_OR_URL [--local-root DIR] [--sync-backend web|git|local]",
  "    [--compile-target remote|latexmk|docker|tectonic]",
  "    [--review-policy warn|protect] [--default-root PATH] [--root PATH] [--include GLOB] [--exclude GLOB]",
  "mcp-to-overleaf projects remove ALIAS     Remove a local binding only.",
  "mcp-to-overleaf doctor [--project ALIAS_OR_ID_OR_URL] [--sync-backend web|git] [--json] [--file-store]",
  "",
  "Use --profile NAME and --base-url ORIGIN to select an account.",
  "After setup, restart the client and use overleaf_connect in chat or with fromClipboard: true.",
  "For terminal auth, paste browser cURL, Cookie header, session value or Git token at the hidden prompt.",
  "Never pass credentials as arguments. File credentials require --file-store or",
  "OVERLEAF_MCP_ALLOW_FILE_CREDENTIALS=true (also required for file access over MCP).",
  "Local-only bindings require --local-root DIR.",
  "Set OVERLEAF_MCP_ALLOWED_ROOTS before binding an existing local directory.",
].join("\n");

export async function runCli(argv: string[], env: NodeJS.ProcessEnv = process.env) {
  const [command, ...args] = argv;
  if (command === "--help" || command === "--version") {
    if (args.length) throw new OverleafMcpError("INVALID_ARGS", "Unexpected arguments.");
    process.stdout.write((command === "--help" ? help : version) + "\n");
    return;
  }
  if (command === "setup") return (await import("./setup.js")).runSetup(args, { env });
  const config = loadConfig(env);
  switch (command) {
    case "auth":
      return (await import("./auth.js")).runAuth(args, config);
    case "projects":
      return (await import("./projects.js")).runProjects(args, config);
    case "doctor":
      return (await import("./doctor.js")).runDoctor(args, config);
    default:
      throw new OverleafMcpError("INVALID_ARGS", "Unknown command. Run mcp-to-overleaf --help.");
  }
}
