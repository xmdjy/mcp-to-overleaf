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
