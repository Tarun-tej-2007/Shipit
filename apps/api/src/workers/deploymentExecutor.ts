import type {
  ArtifactStorageProviderType,
  DeploymentBuildMetadata,
  DeploymentFramework,
  DeploymentPackageManager,
  DeploymentRuntime,
  EnvironmentDeploymentOverrides,
  ProjectEnvironmentType,
} from '@shipit/shared';
import type { WorkerTerminalOrRetryOutcome } from '../repositories/deploymentWorker.repository.js';
import type { ResolvedDeploymentEnvironmentVariable } from '../services/deployment.service.js';

export interface ReservedArtifactTarget {
  readonly artifactId: string;
  readonly storageProvider: ArtifactStorageProviderType;
  readonly objectKey: string;
  readonly retentionDays: number;
}

export interface DeploymentArtifactReservationCapability {
  reserveArtifactUpload(input: {
    readonly sha256Digest: string;
    readonly manifestSha256: string;
    readonly totalBytes: number;
    readonly uncompressedBytes: number;
    readonly fileCount: number;
    readonly outputDirectory: string;
  }): Promise<
    | { readonly ok: true; readonly target: ReservedArtifactTarget }
    | { readonly ok: false; readonly reason: string }
  >;
  markArtifactUploadFailed(input: {
    readonly artifactId: string;
    readonly failureCode: string;
    readonly failureMessage: string;
  }): Promise<void>;
}

export interface DeploymentExecutionContext {
  readonly deploymentId: string;
  readonly projectId: string;
  readonly workerId: string;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly environment: {
    readonly id: string | null;
    readonly type: ProjectEnvironmentType;
    readonly name: string;
    readonly slug: string;
  };
  readonly source: {
    readonly githubInstallationId: bigint;
    readonly githubRepositoryId: bigint;
    readonly repositoryOwner: string;
    readonly repositoryName: string;
    readonly repositoryFullName: string;
    readonly repositoryHtmlUrl: string;
    readonly repositoryIsPrivate: boolean;
    readonly gitRef: string;
    readonly commitSha: string;
  };
  readonly config: {
    readonly framework: DeploymentFramework;
    readonly runtime: DeploymentRuntime;
    readonly runtimeVersion: string | null;
    readonly packageManager: DeploymentPackageManager | null;
    readonly installCommand: string | null;
    readonly buildCommand: string | null;
    readonly startCommand: string | null;
    readonly rootDirectory: string;
    readonly outputDirectory: string | null;
    readonly buildMetadata: DeploymentBuildMetadata;
    readonly environmentConfigOverrides: EnvironmentDeploymentOverrides;
  };
  readonly environmentVariables: ReadonlyArray<ResolvedDeploymentEnvironmentVariable>;
  readonly abortSignal: AbortSignal;
  readonly artifactReservation?: DeploymentArtifactReservationCapability;
}

export type DeploymentExecutionResult = WorkerTerminalOrRetryOutcome;

/**
 * Orchestration boundary implemented by build/execution runners.
 * Production deployments require an isolated sandboxed executor and never succeed on placeholder stubs.
 */
export interface DeploymentExecutor {
  execute(context: DeploymentExecutionContext): Promise<DeploymentExecutionResult>;
}

/**
 * Fail-closed default executor when no sandboxed build runner is installed.
 * Never executes repository shell commands and never marks deployments SUCCEEDED.
 */
export class UnconfiguredDeploymentExecutor implements DeploymentExecutor {
  public execute(_context: DeploymentExecutionContext): Promise<DeploymentExecutionResult> {
    return Promise.resolve({
      outcome: 'FAILED',
      failureCode: 'BUILD_SANDBOX_NOT_IMPLEMENTED',
      failureMessage:
        'Isolated build execution runner is not enabled in this deployment phase',
      retryable: false,
    });
  }
}

export const unconfiguredDeploymentExecutor = new UnconfiguredDeploymentExecutor();
