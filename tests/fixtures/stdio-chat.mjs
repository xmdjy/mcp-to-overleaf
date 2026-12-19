import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "../../dist/config.js";
import { FileCredentialStore } from "../../dist/overleaf/credentials.js";
import { createMcpOverleafServer } from "../../dist/server.js";

// Force the temporary file store. A fresh profile would otherwise write a
// test session to the user's OS keychain even with file fallback enabled.
const config = loadConfig();
const server = createMcpOverleafServer({ config, credentials: new FileCredentialStore(config) });
process.stdin.once("end", () => server.close());
await server.connect(new StdioServerTransport());
