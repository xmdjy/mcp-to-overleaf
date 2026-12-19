import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createMcpOverleafServer } from "./server.js";
import { createLogger } from "./utils/logger.js";

export async function serve() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const server = createMcpOverleafServer({ config });
  const transport = new StdioServerTransport();
  let closing = false;
  function shutdown() {
    if (closing) return;
    closing = true;
    process.stdin.pause();
    void server.close().catch(() => {
      logger.error("MCP shutdown failed.");
      process.exitCode = 1;
    });
  }
  function streamError(error: NodeJS.ErrnoException) {
    if (error.code !== "EPIPE") {
      process.exitCode = 1;
      logger.error("MCP stream failure.", { code: error.code });
    }
    shutdown();
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
  process.stdin.on("error", streamError);
  process.stdout.on("error", streamError);
  server.server.onerror = () => logger.warn("MCP protocol error.");
  try {
    await server.connect(transport);
  } catch (error) {
    shutdown();
    throw error;
  }
}
