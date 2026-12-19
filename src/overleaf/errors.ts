export type OverleafErrorCode =
  | "AUTH_REQUIRED"
  | "AUTH_EXPIRED"
  | "CHALLENGE_REQUIRED"
  | "ACCESS_DENIED"
  | "PROJECT_NOT_FOUND"
  | "AMBIGUOUS_PROJECT"
  | "AMBIGUOUS_ROOT"
  | "CAPABILITY_UNAVAILABLE"
  | "PROTOCOL_UNSUPPORTED"
  | "POLICY_DENIED"
  | "INVALID_ARGS"
  | "INVALID_PATH"
  | "PROJECT_BUSY"
  | "WORKSPACE_BUSY"
  | "STALE_BASE"
  | "LOCAL_DIVERGED"
  | "SYNC_CONFLICT"
  | "REVIEW_METADATA_AT_RISK"
  | "UNSUPPORTED_OT_FORMAT"
  | "PARTIAL_WRITE"
  | "OUTCOME_UNKNOWN"
  | "CHANGESET_EXPIRED"
  | "CHANGESET_CONSUMED"
  | "NO_COMPATIBLE_COMPILER"
  | "COMPILER_NOT_FOUND"
  | "COMPILE_TIMEOUT"
  | "ARTIFACT_EXPIRED"
  | "RATE_LIMITED"
  | "NETWORK_ERROR"
  | "STORAGE_FULL"
  | "TIMEOUT"
  | "CANCELLED"
  | "OUTPUT_LIMIT_EXCEEDED";

export interface ErrorOptions {
  retryable?: boolean;
  nextAction?: string;
  suggestedArgs?: Record<string, unknown>;
  details?: Record<string, unknown>;
}

export class OverleafMcpError extends Error {
  readonly retryable: boolean;
  readonly nextAction?: string;
  readonly suggestedArgs?: Record<string, unknown>;
  readonly details?: Record<string, unknown>;

  constructor(
    readonly code: OverleafErrorCode,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(message);
    this.name = "OverleafMcpError";
    this.retryable = code !== "OUTCOME_UNKNOWN" && code !== "PARTIAL_WRITE" && (options.retryable ?? false);
    this.nextAction = options.nextAction;
    this.suggestedArgs = options.suggestedArgs;
    this.details = options.details;
  }
}

// Never echo platform messages, filenames, URLs or nested causes into MCP output.
export function classifySystemError(error: unknown): OverleafMcpError | undefined {
  if (!(error instanceof Error)) return;
  switch ((error as NodeJS.ErrnoException).code) {
    case "EACCES": case "EPERM": case "EROFS":
      return new OverleafMcpError("ACCESS_DENIED", "Check local file and directory permissions.");
    case "ENOENT": case "ENOTDIR": case "EISDIR": case "ELOOP":
      return new OverleafMcpError("INVALID_PATH", "A required path is missing or has an unexpected type.");
    case "ENOSPC": case "EDQUOT":
      return new OverleafMcpError("STORAGE_FULL", "Free disk space or check the storage quota.");
    case "ABORT_ERR":
      return new OverleafMcpError("CANCELLED", "Operation cancelled.");
    case "ETIMEDOUT":
      return new OverleafMcpError("TIMEOUT", "The operation timed out.");
    case "ECONNRESET": case "ECONNREFUSED": case "ENOTFOUND": case "EAI_AGAIN": case "ENETUNREACH":
      return new OverleafMcpError("NETWORK_ERROR", "Check network connectivity and the configured origin.");
  }
  if (error.name === "AbortError") return new OverleafMcpError("CANCELLED", "Operation cancelled.");
  if (error.name === "TimeoutError") return new OverleafMcpError("TIMEOUT", "The operation timed out.");
}
