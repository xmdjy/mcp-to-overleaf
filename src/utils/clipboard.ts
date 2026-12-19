import { tmpdir } from "node:os";
import { OverleafMcpError } from "../overleaf/errors.js";
import { clipboardEnv, runProcess, windowsSystemExecutable } from "./process-runner.js";

export async function readClipboard({
  platform = process.platform, run = runProcess, cwd = tmpdir(),
}: { platform?: NodeJS.Platform; run?: typeof runProcess; cwd?: string } = {}): Promise<string> {
  const commands: [string, string[]][] = [];
  let env: NodeJS.ProcessEnv | undefined;
  if (platform === "darwin") {
    commands.push(["/usr/bin/pbpaste", []]);
  } else if (platform === "win32") {
    commands.push([windowsSystemExecutable("powershell"), [
      "-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw",
    ]]);
  } else if (platform === "linux") {
    env = clipboardEnv();
    if (env.WAYLAND_DISPLAY) commands.push(["wl-paste", ["--no-newline"]]);
    commands.push(["xclip", ["-o", "-selection", "clipboard"]], ["xsel", ["--clipboard", "--output"]]);
  }

  for (const [command, args] of commands) {
    let result;
    try {
      result = await run(command, args, { cwd, env, timeoutMs: 5000, maxOutputBytes: 256 * 1024 });
    } catch (error) {
      // Never forward process diagnostics. A limit or timeout must not
      // silently substitute a different selection from another backend.
      if (error instanceof OverleafMcpError && error.code !== "CAPABILITY_UNAVAILABLE") {
        throw new OverleafMcpError(error.code, "Could not read the clipboard within the configured limits.");
      }
      continue;
    }
    if (result.code !== 0) continue;
    const value = result.stdout.trim();
    if (!value) throw new OverleafMcpError("INVALID_ARGS", "The clipboard contains no text.");
    return value;
  }
  throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "No usable clipboard command is available.", {
    nextAction: "Check your desktop session and clipboard tools, or use mcp-to-overleaf auth in a terminal.",
  });
}
