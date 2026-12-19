import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createMcpOverleafServer } from "./server.js";
import { createLogger } from "./utils/logger.js";

export async function serve() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const server = createMcpOverleafServer({ config });
  const transport = new StdioServerTransport();
  let finish!: () => void;
  const stopped = new Promise<void>(resolve => { finish = resolve; });
  let closing = false;
  function shutdown() {
    if (closing) return;
    closing = true;
    process.stdin.pause();
    void server.close().catch(() => {
      logger.error("MCP shutdown failed.");
      process.exitCode = 1;
    }).finally(finish);
  }
  function streamError(error: NodeJS.ErrnoException) {
    if (error.code !== "EPIPE") {
      process.exitCode = 1;
      logger.error("MCP stream failure.", { code: error.code });
    }
    shutdown();
  }
  // Repeated signals during the drain must not force an exit between file
  // installation and the corresponding SQLite update.
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
  process.stdin.on("error", streamError);
  process.stdout.on("error", streamError);
  server.server.onerror = () => logger.warn("MCP protocol error.");
  const disconnected = server.server.onclose;
  server.server.onclose = () => {
    disconnected?.();
    shutdown();
  };
  try {
    await server.connect(transport);
    await stopped;
  } catch (error) {
    shutdown();
    await stopped;
    throw error;
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    process.stdin.off("end", shutdown);
    process.stdin.off("close", shutdown);
    process.stdin.off("error", streamError);
    process.stdout.off("error", streamError);
  }
}
