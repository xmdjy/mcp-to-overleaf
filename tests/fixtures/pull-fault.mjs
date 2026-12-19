// Preload only in the stdio test child. Stop at actual filesystem boundaries
// so that no catch/finally in the server can manufacture a clean shutdown.
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const fault = process.env.PULL_FAULT;
const { rename, link, unlink } = fs;
fs.rename = async (from, to) => {
  await rename(from, to);
  if (fault === "rename" && basename(to) === "previous") process.exit(77);
};
fs.unlink = async path => {
  await unlink(path);
  if (fault === "cleanup" && basename(path) === "incoming") process.exit(77);
};
fs.link = async (from, to) => {
  await link(from, to);
  if (basename(to) !== "main.tex") return;
  if (fault === "link") process.exit(77);
  if (fault !== "EOF" && fault !== "SIGTERM") return;

  await new Promise(resolve => {
    const stream = fault === "EOF" ? process.stdin : process;
    stream.once(fault === "EOF" ? "end" : fault, () => setImmediate(resolve));
    process.stderr.write("ready-to-drain\n");
  });
  // The shutdown handlers have run but this tool is still between link and cleanup.
  const db = new DatabaseSync(join(process.env.OVERLEAF_MCP_HOME, "state.sqlite"), { readOnly: true });
  if (!db.prepare("SELECT 1 FROM project_locks WHERE pid=?").get(process.pid)) process.exit(78);
  db.close();
};
syncBuiltinESMExports();
