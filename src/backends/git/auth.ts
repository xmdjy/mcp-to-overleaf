import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OverleafMcpError } from "../../overleaf/errors.js";
import { canonicalIdentity } from "../../overleaf/project-resolver.js";
import type { ProjectIdentity } from "../../overleaf/types.js";

export function gitRemoteUrl(identity: ProjectIdentity): string {
  const { origin, projectId } = canonicalIdentity(identity);
  const cloud = origin === "https://www.overleaf.com" || origin === "https://overleaf.com";
  return (cloud ? "https://git.overleaf.com/" : origin + "/git/") + projectId;
}

export function gitEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home, USERPROFILE: home, LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "no-config"),
  };
}

/** Never answer a username prompt with the token. Git may include usernames in errors and URLs. */
export async function withGitAuth<T>(token: string, run: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  if (!token || /[\r\n\0]/.test(token)) throw new OverleafMcpError("AUTH_REQUIRED", "A Git token is required.");
  const dir = await mkdtemp(join(tmpdir(), "mcp-git-"));
  try {
    const windows = process.platform === "win32";
    const helper = join(dir, windows ? "askpass.cmd" : "askpass");
    // Delayed expansion inserts the value after cmd.exe has parsed metacharacters.
    const script = windows
      ? [
          "@echo off",
          "setlocal DisableDelayedExpansion",
          'set "prompt=%~1"',
          "setlocal EnableDelayedExpansion",
          'if "!prompt:~0,8!"=="Username" echo git',
          'if "!prompt:~0,8!"=="Password" echo(!MCP_GIT_TOKEN!',
          "",
        ].join("\r\n")
      : `#!/bin/sh
case "$1" in
  Username*) printf '%s\\n' git ;;
  Password*) printf '%s\\n' "$MCP_GIT_TOKEN" ;;
  *) exit 1 ;;
esac
`;
    await writeFile(helper, script, { mode: 0o700, flag: "wx" });
    return await run({ ...gitEnvironment(dir), GIT_ASKPASS: helper, MCP_GIT_TOKEN: token });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
