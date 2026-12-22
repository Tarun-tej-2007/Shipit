import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Redis } from 'ioredis';
import { logger } from './config/logger.js';
import {
  parseWorkerEnv,
  sanitizeWorkerErrorMessage,
  type WorkerRuntimeConfig,
} from './config/worker.js';
import { checkDatabaseHealth, disconnectPrisma, prisma } from './repositories/prisma.js';
import { createRedisClient } from './repositories/redis.js';
import { resolveConfiguredArtifactStorage } from './services/artifactStorage.js';
import {
  createDeploymentWorker,
  type CreateDeploymentWorkerOptions,
  type DeploymentWorker,
} from './workers/deploymentWorker.js';
import type { DeploymentExecutor } from './workers/deploymentExecutor.js';
import {
  type DockerSandboxClient,
  HttpDockerSandboxClient,
} from './workers/dockerClient.js';
import {
  createSandboxedDeploymentExecutor,
  reconcileOrphanedSandboxContainers,
} from './workers/sandboxDeploymentExecutor.js';

export type WorkerExitHandler = (code: number) => void;

export interface WorkerSignalRegistrar {
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  off(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

export interface CreateWorkerRunnerDeps {
  readonly rawEnv?: Record<string, string | undefined>;
  readonly workerConfig?: WorkerRuntimeConfig;
  readonly connectDatabase?: () => Promise<void>;
  readonly checkDatabase?: () => Promise<boolean>;
  readonly disconnectDatabase?: () => Promise<void>;
  readonly createRedisSubscriber?: (redisUrl: string) => Redis;
  readonly dockerClient?: DockerSandboxClient;
  readonly verifyDockerOnStartup?: boolean;
  readonly executor?: DeploymentExecutor;
  readonly orphanReconciler?: () => Promise<number>;
  readonly createWorker?: (options: CreateDeploymentWorkerOptions) => DeploymentWorker;
  readonly signalRegistrar?: WorkerSignalRegistrar;
  readonly exit?: WorkerExitHandler;
}

export interface StartedWorkerRunner {
  readonly worker: DeploymentWorker;
  readonly config: WorkerRuntimeConfig;
  shutdown(signal?: string): Promise<void>;
  waitForShutdown(): Promise<void>;
}

async function closeRedisClientSafely(client: Redis | null): Promise<void> {
  if (!client || client.status === 'end') {
    return;
  }
  if (client.status === 'ready') {
    await client.quit().catch(() => {
      client.disconnect();
    });
    return;
  }
  client.disconnect();
}

/**
 * Starts the standalone deployment worker process with fail-closed startup checks
 * and idempotent graceful shutdown across SIGINT/SIGTERM signals.
 */
export async function startWorkerRunner(
  deps: CreateWorkerRunnerDeps = {},
): Promise<StartedWorkerRunner> {
  const config = deps.workerConfig ?? parseWorkerEnv(deps.rawEnv ?? process.env);

  if (!deps.executor && (!config.buildSandbox.enabled || !config.buildSandbox.config)) {
    throw new Error(
      'Invalid worker configuration: BUILD_SANDBOX_ENABLED=true is required to start the deployment worker; refusing to start with an unconfigured executor',
    );
  }

  const configuredStorage = resolveConfiguredArtifactStorage(config.artifactStorage);
  if (config.isProduction && !configuredStorage) {
    throw new Error(
      'Invalid worker configuration: ARTIFACT_STORAGE_ENABLED=true is required in production worker mode',
    );
  }

  const connectDatabase = deps.connectDatabase ?? (() => prisma.$connect());
  const checkDatabase = deps.checkDatabase ?? checkDatabaseHealth;
  const disconnectDatabase = deps.disconnectDatabase ?? disconnectPrisma;
  const signalRegistrar: WorkerSignalRegistrar = deps.signalRegistrar ?? process;
  const exit: WorkerExitHandler = deps.exit ?? ((code) => process.exit(code));

  let databaseConnected = false;
  let redisSubscriber: Redis | null = null;
  let signalsRegistered = false;
  let detachSignals: (() => void) | null = null;

  try {
    await connectDatabase();
    databaseConnected = true;

    const dbHealthy = await checkDatabase();
    if (!dbHealthy) {
      throw new Error('PostgreSQL database health check failed during worker startup');
    }
    logger.info('Worker connected to PostgreSQL via Prisma');

    let resolvedDockerClient = deps.dockerClient;
    if (!resolvedDockerClient && config.buildSandbox.enabled && config.buildSandbox.config) {
      resolvedDockerClient = new HttpDockerSandboxClient({
        dockerHost: config.buildSandbox.config.dockerHost,
        tlsVerify: config.buildSandbox.config.dockerTlsVerify,
        certPath: config.buildSandbox.config.dockerCertPath,
      });
    }

    const shouldVerifyDocker =
      deps.verifyDockerOnStartup ?? (config.buildSandbox.enabled && Boolean(resolvedDockerClient));
    if (shouldVerifyDocker && resolvedDockerClient && config.buildSandbox.config) {
      await resolvedDockerClient.ping();
      await resolvedDockerClient.ensureImageAvailable(config.buildSandbox.config.image);
      logger.info(
        { image: config.buildSandbox.config.image },
        'Worker verified Docker build sandbox daemon and pinned build image',
      );
    }

    if (config.redisWakeupEnabled && config.redisUrl) {
      const subscriberFactory = deps.createRedisSubscriber ?? createRedisClient;
      const candidateSubscriber = subscriberFactory(config.redisUrl);
      try {
        if (candidateSubscriber.status === 'wait') {
          await candidateSubscriber.connect();
        }
        redisSubscriber = candidateSubscriber;
        logger.info('Worker initialized Redis wake-up subscriber');
      } catch (redisErr) {
        await closeRedisClientSafely(candidateSubscriber);
        logger.warn(
          { reason: sanitizeWorkerErrorMessage(redisErr) },
          'Redis wake-up connection unavailable at startup; continuing with authoritative PostgreSQL polling',
        );
      }
    }

    const executor =
      deps.executor ??
      createSandboxedDeploymentExecutor({
        sandboxEnv: config.buildSandbox,
        dockerClient: resolvedDockerClient,
        artifactStorageEnv: config.artifactStorage,
        artifactStorageProvider: configuredStorage?.provider ?? null,
        artifactStorageConfig: configuredStorage?.config ?? null,
      });

    const orphanReconciler =
      deps.orphanReconciler ??
      (resolvedDockerClient
        ? () => reconcileOrphanedSandboxContainers({ dockerClient: resolvedDockerClient })
        : undefined);

    const createWorkerFn = deps.createWorker ?? createDeploymentWorker;
    const worker = createWorkerFn({
      pollIntervalMs: config.pollIntervalMs,
      leaseDurationMs: config.leaseDurationMs,
      heartbeatIntervalMs: config.heartbeatIntervalMs,
      redisSubscriber,
      executor,
      ...(orphanReconciler ? { orphanReconciler } : {}),
      artifactStorageEnv: config.artifactStorage,
      artifactStorageProvider: configuredStorage?.provider ?? null,
      artifactStorageConfig: configuredStorage?.config ?? null,
    });

    let shutdownPromise: Promise<void> | null = null;
    let resolveCompletion: (() => void) | null = null;
    const completionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });

    const onSigint = () => {
      void shutdown('SIGINT');
    };
    const onSigterm = () => {
      void shutdown('SIGTERM');
    };
    detachSignals = () => {
      if (!signalsRegistered) {
        return;
      }
      signalsRegistered = false;
      signalRegistrar.off('SIGINT', onSigint);
      signalRegistrar.off('SIGTERM', onSigterm);
    };

    const shutdown = (signal = 'SIGTERM'): Promise<void> => {
      if (shutdownPromise) {
        logger.info({ signal }, 'Worker shutdown already in progress; awaiting active completion');
        return shutdownPromise;
      }

      shutdownPromise = (async () => {
        logger.info(
          { workerId: worker.workerId, signal },
          'Graceful worker shutdown initiated; stopping new claims and draining active execution',
        );

        let shutdownFailed = false;
        try {
          try {
            await worker.stop();
          } catch (stopErr) {
            shutdownFailed = true;
            logger.error(
              { workerId: worker.workerId, err: sanitizeWorkerErrorMessage(stopErr) },
              'Error while stopping deployment worker',
            );
          }

          try {
            await closeRedisClientSafely(redisSubscriber);
          } catch (redisCloseErr) {
            shutdownFailed = true;
            logger.error(
              { workerId: worker.workerId, err: sanitizeWorkerErrorMessage(redisCloseErr) },
              'Error while disconnecting Redis subscriber during worker shutdown',
            );
          }

          try {
            await disconnectDatabase();
          } catch (dbCloseErr) {
            shutdownFailed = true;
            logger.error(
              { workerId: worker.workerId, err: sanitizeWorkerErrorMessage(dbCloseErr) },
              'Error while disconnecting PostgreSQL during worker shutdown',
            );
          }

          logger.info(
            { workerId: worker.workerId, exitCode: shutdownFailed ? 1 : 0 },
            'Worker shutdown complete',
          );
        } finally {
          detachSignals?.();
          resolveCompletion?.();
          exit(shutdownFailed ? 1 : 0);
        }
      })();

      return shutdownPromise;
    };

    signalRegistrar.on('SIGINT', onSigint);
    signalRegistrar.on('SIGTERM', onSigterm);
    signalsRegistered = true;

    worker.start();
    logger.info(
      {
        workerId: worker.workerId,
        environment: config.isProduction ? 'production' : 'non-production',
        pollIntervalMs: config.pollIntervalMs,
        leaseDurationMs: config.leaseDurationMs,
        heartbeatIntervalMs: config.heartbeatIntervalMs,
        redisWakeupEnabled: Boolean(redisSubscriber),
        artifactStorageEnabled: Boolean(configuredStorage),
      },
      'ShipIt deployment worker started cleanly',
    );

    return {
      worker,
      config,
      shutdown,
      waitForShutdown: () => completionPromise,
    };
  } catch (err) {
    detachSignals?.();
    await closeRedisClientSafely(redisSubscriber).catch(() => undefined);
    if (databaseConnected) {
      await disconnectDatabase().catch(() => undefined);
    }
    throw err;
  }
}

export async function runWorkerProcess(): Promise<void> {
  const runner = await startWorkerRunner();
  await runner.waitForShutdown();
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  runWorkerProcess().catch((error: unknown) => {
    logger.fatal(
      { err: sanitizeWorkerErrorMessage(error) },
      'Failed to start or run ShipIt deployment worker',
    );
    process.exit(1);
  });
}
