import { logLevels, type LogLevel } from "../config.js";
import { redact, redactMetadata } from "./redact.js";

export function createLogger(minLevel: LogLevel = "info") {
  function writer(level: LogLevel) {
    return (message: string, metadata?: unknown) => {
      if (logLevels.indexOf(level) < logLevels.indexOf(minLevel)) return;
      const entry = {
        timestamp: new Date().toISOString(),
        level,
        message: redact(message),
        metadata: redactMetadata(metadata),
      };
      process.stderr.write(JSON.stringify(entry) + "\n");
    };
  }
  return { debug: writer("debug"), info: writer("info"), warn: writer("warn"), error: writer("error") };
}
