import type { OverleafErrorCode } from "./errors.js";

export type SyncBackend = "web" | "git" | "local";
export type SourceBackend = SyncBackend;
export type CompileTarget = "remote" | "latexmk" | "docker" | "tectonic";
export type ReviewPolicy = "warn" | "protect";
export type WebAuthState =
  | "unconfigured"
  | "unverified"
  | "verified"
  | "expired"
  | "challenge"
  | "denied"
  | "unavailable";

export interface CredentialRef {
  origin: string;
  mode: "web" | "git";
  profile: string;
}

export interface StoredCredential extends CredentialRef {
  cookie?: string;
  userAgent?: string;
  token?: string;
  accountEmail?: string;
}

export interface OverleafProjectSummary {
  projectId: string;
  name: string;
  owner?: string;
  accessLevel?: string;
  lastUpdated?: string;
  archived?: boolean;
  trashed?: boolean;
}

export interface ProjectIdentity {
  origin: string;
  projectId: string;
}

export interface ProjectBinding extends ProjectIdentity {
  alias: string;
  localRoot?: string;
  workspaceId: string;
  syncBackend: SyncBackend;
  reviewPolicy: ReviewPolicy;
  defaultRoot?: string;
  compileTarget?: CompileTarget;
  roots: string[];
  profile: string;
  include: string[];
  exclude: string[];
}

export type LocalTool = "git" | "latexmk" | "docker" | "tectonic" | "pdftoppm" | "mutool" | "synctex";

export interface CapabilityState {
  origin: string;
  profile: string;
  local: Record<LocalTool, boolean>;
  auth: { web: WebAuthState; git: "configured" | "unconfigured" };
  project?: ProjectIdentity & {
    alias?: string;
    syncBackend?: SyncBackend;
    reviewPolicy?: ReviewPolicy;
    visible?: boolean;
    accessLevel?: string;
  };
  source: Record<SourceBackend, boolean>;
  compile: Record<CompileTarget, boolean>;
}

export interface SourceEntry {
  path: string;
  kind: "doc" | "file";
  sha256: string;
  /** Optional LF projection. The original hash still identifies the exact workspace bytes. */
  webTextSha256?: string;
  size?: number;
  docId?: string;
  docVersion?: number;
  otType?: string;
  fileId?: string;
  gitCommit?: string;
}

export interface SourceSnapshot {
  snapshotId: string;
  projectKey: string;
  backend: SourceBackend;
  manifestHash: string;
  entries: SourceEntry[];
  createdAt: number;
}

export interface SyncBaseline extends SourceEntry {
  projectKey: string;
  baseBlobId: string;
  updatedAt: number;
}

export interface ChangeSetRecord {
  changeSetId: string;
  projectKey: string;
  direction: "pull" | "publish";
  transport: "web-ot" | SyncBackend;
  planJson: string;
  expiresAt: number;
  consumedAt?: number;
  publicationId?: string;
}

export type PublicationStatus =
  | "pending"
  | "in_flight"
  | "verified"
  | "verified_with_concurrent_changes"
  | "failed"
  | "unknown"
  | "skipped"
  | "partial";

export interface PublicationRecord {
  publicationId: string;
  projectKey: string;
  changeSetId: string;
  status: PublicationStatus;
  createdAt: number;
  updatedAt: number;
}

export interface PublicationOpRecord {
  publicationId: string;
  opIndex: number;
  path: string;
  kind: "create_folder" | "upload_asset" | "create_doc" | "update_doc" | "git_push";
  status: PublicationStatus;
  errorCode?: OverleafErrorCode;
  updatedAt: number;
}

export interface RemoteBuildContext {
  projectId: string;
  editorId: string;
  remoteBuildId: string;
  clsiServerId: string;
  outputManifest: { path: string; type?: string }[];
}

export interface BuildRecord {
  buildId: string;
  projectKey: string;
  snapshotId: string;
  buildIdentityHash: string;
  root: string;
  target: CompileTarget;
  engine: string;
  status: string;
  summaryJson: string;
  remoteContextJson?: string;
  buildDir: string;
  expiresAt: number;
}
