import type {
  ArtifactStorageProviderType,
  DeploymentArtifactState,
  DeploymentBuildMetadata,
  DeploymentBuildOutputSummary,
  DeploymentFramework,
  DeploymentPackageManager,
  DeploymentRuntime,
  DeploymentStatus,
  DeploymentEventType,
  DeploymentEventActorType,
  EnvironmentDeploymentOverrides,
  ProjectEnvironmentType,
} from '../schemas/deployment.schema.js';
import type {
  GitHubAccountType,
  GitHubInstallationStatus,
  GitHubSyncFailureCode,
  ProjectGitHubRepositorySyncState,
} from '../schemas/github.schema.js';

export type ProjectRole = 'OWNER' | 'ADMIN' | 'DEVELOPER' | 'VIEWER';

export interface UserDTO {
  id: string;
  email: string;
  name: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuthResponse {
  user: UserDTO;
  accessToken: string;
  expiresIn: string;
}

export interface RefreshResponse {
  accessToken: string;
  expiresIn: string;
}

export interface MessageResponse {
  message: string;
}

export interface HealthCheckResponse {
  status: 'ok' | 'degraded';
  service: string;
  environment: string;
  timestamp: string;
  uptimeSeconds: number;
  checks: {
    database: 'up' | 'down';
  };
}

export interface ValidationFieldError {
  field: string;
  message: string;
}

export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    requestId?: string;
    details?: ValidationFieldError[];
  };
}

export interface ApiSuccessResponse<T> {
  data: T;
  requestId?: string;
}

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface ProjectMemberUserDTO {
  id: string;
  email: string;
  name: string;
}

export interface ProjectMemberDTO {
  id: string;
  projectId: string;
  userId: string;
  role: ProjectRole;
  user: ProjectMemberUserDTO;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectSummaryDTO {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  defaultBranch: string;
  ownerId: string;
  currentUserRole: ProjectRole;
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectDetailDTO {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  defaultBranch: string;
  ownerId: string;
  currentUserRole: ProjectRole;
  members: ProjectMemberDTO[];
  createdAt: string;
  updatedAt: string;
}

export interface PaginatedProjectsResponse {
  items: ProjectSummaryDTO[];
  pagination: PaginationMeta;
}

export interface ArchiveProjectResponse {
  id: string;
  slug: string;
  archivedAt: string;
  message: string;
}

export interface GitHubStatusDTO {
  configured: boolean;
  appName: string | null;
}

export interface GitHubInstallInitiationDTO {
  redirectUrl: string;
  expiresAt: string;
}

export interface GitHubVerifiedUserDTO {
  id: string;
  login: string;
  avatarUrl: string | null;
}

export interface GitHubVerifiedInstallationDTO {
  id: string;
  accountLogin: string;
  accountType: 'User' | 'Organization';
  repositorySelection: string;
}

export interface GitHubVerifiedConnectionDTO {
  connected: true;
  shipitUserId: string;
  setupAction: string | null;
  githubUser: GitHubVerifiedUserDTO;
  installation: GitHubVerifiedInstallationDTO;
}

export interface GitHubInstallationDTO {
  id: string;
  githubInstallationId: string;
  appId: string;
  accountId: string;
  accountLogin: string;
  accountType: GitHubAccountType;
  targetType: string;
  repositorySelection: string;
  permissions: Record<string, string>;
  status: GitHubInstallationStatus;
  connectedByUserId: string;
  connectedGithubUserId: string;
  connectedGithubLogin: string;
  suspendedAt: string | null;
  disconnectedAt: string | null;
  uninstalledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectGitHubConnectionDTO {
  projectId: string;
  connected: boolean;
  installation: GitHubInstallationDTO | null;
  linkedByUserId: string | null;
  linkedAt: string | null;
}

export interface GitHubWebhookAckDTO {
  received: true;
  deliveryId: string;
  event: string;
  action: string | null;
  status: 'processed' | 'ignored' | 'deduplicated';
  reason?: string;
}

export interface GitHubRepositoryDTO {
  id: string;
  nodeId: string | null;
  name: string;
  fullName: string;
  ownerLogin: string;
  ownerType: GitHubAccountType;
  description: string | null;
  isPrivate: boolean;
  defaultBranch: string;
  htmlUrl: string;
  archived: boolean;
  disabled: boolean;
}

export interface GitHubDiscoveryTruncationMeta {
  truncated: boolean;
  maxPages: number;
  fetchedPages: number;
  upstreamTotalCount: number;
}

export interface PaginatedGitHubRepositoriesResponse {
  items: GitHubRepositoryDTO[];
  pagination: PaginationMeta;
  discovery: GitHubDiscoveryTruncationMeta;
}

export type ProjectGitHubRepositorySyncStatus =
  | 'ACTIVE'
  | 'ARCHIVED'
  | 'DISABLED'
  | 'INACCESSIBLE'
  | 'DELETED'
  | 'INSTALLATION_INACTIVE';

export interface SelectedProjectGitHubRepositoryDTO {
  id: string;
  name: string;
  fullName: string;
  ownerLogin: string;
  ownerType: GitHubAccountType;
  description: string | null;
  isPrivate: boolean;
  defaultBranch: string;
  htmlUrl: string;
  archived: boolean;
  disabled: boolean;
  syncStatus: ProjectGitHubRepositorySyncStatus;
}

export interface ProjectGitHubRepositorySyncTelemetryDTO {
  state: ProjectGitHubRepositorySyncState;
  lastAttemptAt: string | null;
  lastSuccessfulAt: string | null;
  lastFailedAt: string | null;
  lastErrorCode: GitHubSyncFailureCode | null;
  lastErrorMessage: string | null;
  retryable: boolean;
  attemptCount: number;
}

export interface ProjectGitHubRepositoryConnectionDTO {
  projectId: string;
  selected: boolean;
  repository: SelectedProjectGitHubRepositoryDTO | null;
  selectedByUserId: string | null;
  selectedAt: string | null;
  sync: ProjectGitHubRepositorySyncTelemetryDTO | null;
}

export type ProjectGitHubRepositorySyncOutcome = 'SYNCED' | 'INACCESSIBLE';

export interface ProjectGitHubRepositorySyncResponseDTO {
  projectId: string;
  synced: boolean;
  outcome: ProjectGitHubRepositorySyncOutcome;
  message: string;
  repository: SelectedProjectGitHubRepositoryDTO;
  selectedByUserId: string;
  selectedAt: string;
  lastSyncedAt: string;
  sync: ProjectGitHubRepositorySyncTelemetryDTO;
}

export interface ProjectDeploymentConfigDTO {
  id: string;
  projectId: string;
  projectGitHubRepositoryId: string | null;
  githubRepositoryId: string | null;
  repositoryFullName: string | null;
  framework: DeploymentFramework;
  runtime: DeploymentRuntime;
  runtimeVersion: string | null;
  packageManager: DeploymentPackageManager | null;
  installCommand: string | null;
  buildCommand: string | null;
  startCommand: string | null;
  rootDirectory: string;
  outputDirectory: string | null;
  buildMetadata: DeploymentBuildMetadata;
  updatedByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectDeploymentConfigConnectionDTO {
  projectId: string;
  configured: boolean;
  config: ProjectDeploymentConfigDTO | null;
}

export interface ProjectEnvironmentDTO {
  id: string;
  projectId: string;
  type: ProjectEnvironmentType;
  name: string;
  slug: string;
  description: string | null;
  branch: string | null;
  autoDeploy: boolean;
  isDefault: boolean;
  deploymentConfigOverrides: EnvironmentDeploymentOverrides;
  variableCount: number;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentVariableDTO {
  id: string;
  projectId: string;
  environmentId: string;
  key: string;
  isSecret: boolean;
  value: string | null;
  maskedValue: string | null;
  createdByUserId: string;
  updatedByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentActorUserDTO {
  id: string;
  name: string;
  email: string;
}

export interface DeploymentArtifactDTO {
  id: string;
  deploymentId: string;
  projectId: string;
  attemptCount: number;
  storageProvider: ArtifactStorageProviderType;
  state: DeploymentArtifactState;
  sha256Digest: string;
  manifestSha256: string;
  totalBytes: number;
  uncompressedBytes: number;
  fileCount: number;
  outputDirectory: string;
  contentType: string;
  failureCode: string | null;
  failureMessage: string | null;
  uploadedAt: string | null;
  verifiedAt: string | null;
  expiresAt: string | null;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentDTO {
  id: string;
  projectId: string;
  environmentId: string | null;
  environmentType: ProjectEnvironmentType;
  environmentName: string;
  environmentSlug: string;
  projectGitHubRepositoryId: string | null;
  githubInstallationId: string;
  githubRepositoryId: string;
  repositoryOwner: string;
  repositoryName: string;
  repositoryFullName: string;
  repositoryHtmlUrl: string;
  repositoryIsPrivate: boolean;
  repositoryDefaultBranch: string;
  gitRef: string;
  commitSha: string;
  commitMessage: string | null;
  status: DeploymentStatus;
  statusReason: string | null;
  attemptCount: number;
  maxAttempts: number;
  workerId: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  buildLogs: string | null;
  buildLogsTruncated: boolean;
  buildDurationMs: number | null;
  outputSummary: DeploymentBuildOutputSummary | null;
  artifact: DeploymentArtifactDTO | null;
  framework: DeploymentFramework;
  runtime: DeploymentRuntime;
  runtimeVersion: string | null;
  packageManager: DeploymentPackageManager | null;
  installCommand: string | null;
  buildCommand: string | null;
  startCommand: string | null;
  rootDirectory: string;
  outputDirectory: string | null;
  buildMetadata: DeploymentBuildMetadata;
  environmentConfigOverrides: EnvironmentDeploymentOverrides;
  createdByUser: DeploymentActorUserDTO;
  cancelledByUser: DeploymentActorUserDTO | null;
  queuedAt: string;
  claimedAt: string | null;
  startedAt: string | null;
  cancelRequestedAt: string | null;
  cancelledAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentEventDTO {
  id: string;
  deploymentId: string;
  projectId: string;
  sequence: number;
  type: DeploymentEventType;
  actorType: DeploymentEventActorType;
  actorUserId: string | null;
  workerId: string | null;
  message: string;
  metadata: Record<string, string | number | boolean | null>;
  createdAt: string;
}

export interface PaginatedDeploymentsResponse {
  items: DeploymentDTO[];
  pagination: PaginationMeta;
}

export interface PaginatedDeploymentEventsResponse {
  items: DeploymentEventDTO[];
  pagination: PaginationMeta;
}
