import type { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import {
  DEFAULT_WORKER_CONFIG_HEARTBEAT_INTERVAL_MS,
  DEFAULT_WORKER_CONFIG_LEASE_DURATION_MS,
  DEFAULT_WORKER_CONFIG_POLL_INTERVAL_MS,
  parseWorkerEnv,
  sanitizeWorkerErrorMessage,
} from '../src/config/worker.js';
import * as redisRepo from '../src/repositories/redis.js';
import { startWorkerRunner } from '../src/worker.js';
import type { DeploymentExecutor } from '../src/workers/deploymentExecutor.js';
import {
  createDeploymentWorker,
  type CreateDeploymentWorkerOptions,
  type DeploymentWorker,
} from '../src/workers/deploymentWorker.js';
import type { DockerSandboxClient } from '../src/workers/dockerClient.js';

const BASE_TEST_ENV: Record<string, string | undefined> = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgresql://shipit:pass@localhost:5434/shipit_dev?schema=public',
  JWT_ACCESS_SECRET: 'test_secret_at_least_thirty_two_characters_long',
  CORS_ORIGIN: 'http://localhost:5173',
};

const PROD_VALID_SANDBOX_AND_S3_ENV: Record<string, string | undefined> = {
  ...BASE_TEST_ENV,
  NODE_ENV: 'production',
  REDIS_URL: 'redis://localhost:6380',
  BUILD_SANDBOX_ENABLED: 'true',
  DOCKER_HOST: 'unix:///var/run/docker.sock',
  BUILD_SANDBOX_IMAGE: 'node:20.18.1-alpine3.20',
  ARTIFACT_STORAGE_ENABLED: 'true',
  ARTIFACT_STORAGE_PROVIDER: 's3',
  ARTIFACT_S3_BUCKET: 'shipit-prod-artifacts',
  ARTIFACT_S3_REGION: 'us-east-1',
  ARTIFACT_S3_ACCESS_KEY_ID: 'prod-ak-id',
  ARTIFACT_S3_SECRET_ACCESS_KEY: 'prod-sk-secret',
  ARTIFACT_S3_LIFECYCLE_RULE_CONFIGURED: 'true',
};

function createFakeSignalRegistrar() {
  const listeners: Record<'SIGINT' | 'SIGTERM', Array<() => void>> = {
    SIGINT: [],
    SIGTERM: [],
  };
  return {
    on(event: 'SIGINT' | 'SIGTERM', listener: () => void) {
      listeners[event].push(listener);
      return this;
    },
    off(event: 'SIGINT' | 'SIGTERM', listener: () => void) {
      listeners[event] = listeners[event].filter((fn) => fn !== listener);
      return this;
    },
    emit(event: 'SIGINT' | 'SIGTERM') {
      for (const fn of [...listeners[event]]) {
        fn();
      }
    },
    listenerCount(event: 'SIGINT' | 'SIGTERM'): number {
      return listeners[event].length;
    },
  };
}

function createMockRedisSubscriber(overrides: Partial<Redis> = {}): Redis {
  return {
    status: 'wait',
    connect: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    subscribe: vi.fn<() => Promise<number>>(() => Promise.resolve(1)),
    unsubscribe: vi.fn<() => Promise<number>>(() => Promise.resolve(0)),
    on: vi.fn(),
    off: vi.fn(),
    quit: vi.fn<() => Promise<'OK'>>(() => Promise.resolve('OK')),
    disconnect: vi.fn(),
    ...overrides,
  } as unknown as Redis;
}

describe('Phase 2.4.1 — Dedicated Worker Runner & Operational Lifecycle', () => {
  it('validates worker defaults, bounds, Redis wake-up option, and heartbeat/lease invariant', () => {
    const devDefaults = parseWorkerEnv(BASE_TEST_ENV);
    expect(devDefaults.pollIntervalMs).toBe(DEFAULT_WORKER_CONFIG_POLL_INTERVAL_MS);
    expect(devDefaults.leaseDurationMs).toBe(DEFAULT_WORKER_CONFIG_LEASE_DURATION_MS);
    expect(devDefaults.heartbeatIntervalMs).toBe(DEFAULT_WORKER_CONFIG_HEARTBEAT_INTERVAL_MS);
    expect(devDefaults.redisWakeupEnabled).toBe(false);

    const minValid = parseWorkerEnv({
      ...BASE_TEST_ENV,
      REDIS_URL: 'redis://localhost:6380',
      WORKER_POLL_INTERVAL_MS: '500',
      WORKER_LEASE_DURATION_MS: '10000',
      WORKER_HEARTBEAT_INTERVAL_MS: '4999',
    });
    expect(minValid.pollIntervalMs).toBe(500);
    expect(minValid.leaseDurationMs).toBe(10_000);
    expect(minValid.heartbeatIntervalMs).toBe(4_999);
    expect(minValid.redisWakeupEnabled).toBe(true);

    const maxValid = parseWorkerEnv({
      ...BASE_TEST_ENV,
      REDIS_URL: 'redis://localhost:6380',
      WORKER_POLL_INTERVAL_MS: '60000',
      WORKER_LEASE_DURATION_MS: '600000',
      WORKER_HEARTBEAT_INTERVAL_MS: '120000',
      WORKER_REDIS_WAKEUP_ENABLED: 'false',
    });
    expect(maxValid.pollIntervalMs).toBe(60_000);
    expect(maxValid.leaseDurationMs).toBe(600_000);
    expect(maxValid.heartbeatIntervalMs).toBe(120_000);
    expect(maxValid.redisWakeupEnabled).toBe(false);

    // Invalid bounds and heartbeat/lease ratio
    expect(() =>
      parseWorkerEnv({ ...BASE_TEST_ENV, WORKER_POLL_INTERVAL_MS: '499' }),
    ).toThrow(/WORKER_POLL_INTERVAL_MS/i);
    expect(() =>
      parseWorkerEnv({ ...BASE_TEST_ENV, WORKER_POLL_INTERVAL_MS: '60001' }),
    ).toThrow(/WORKER_POLL_INTERVAL_MS/i);
    expect(() =>
      parseWorkerEnv({ ...BASE_TEST_ENV, WORKER_LEASE_DURATION_MS: '9999' }),
    ).toThrow(/WORKER_LEASE_DURATION_MS/i);
    expect(() =>
      parseWorkerEnv({ ...BASE_TEST_ENV, WORKER_LEASE_DURATION_MS: '600001' }),
    ).toThrow(/WORKER_LEASE_DURATION_MS/i);
    expect(() =>
      parseWorkerEnv({ ...BASE_TEST_ENV, WORKER_HEARTBEAT_INTERVAL_MS: '999' }),
    ).toThrow(/WORKER_HEARTBEAT_INTERVAL_MS/i);
    expect(() =>
      parseWorkerEnv({ ...BASE_TEST_ENV, WORKER_HEARTBEAT_INTERVAL_MS: '120001' }),
    ).toThrow(/WORKER_HEARTBEAT_INTERVAL_MS/i);
    expect(() =>
      parseWorkerEnv({
        ...BASE_TEST_ENV,
        WORKER_LEASE_DURATION_MS: '20000',
        WORKER_HEARTBEAT_INTERVAL_MS: '10000',
      }),
    ).toThrow(/strictly less than half/i);
    expect(() =>
      parseWorkerEnv({
        ...BASE_TEST_ENV,
        WORKER_LEASE_DURATION_MS: '20001',
        WORKER_HEARTBEAT_INTERVAL_MS: '10000',
      }),
    ).toThrow(/strictly less than half/i);
    expect(() =>
      parseWorkerEnv({
        ...BASE_TEST_ENV,
        WORKER_REDIS_WAKEUP_ENABLED: 'maybe',
      }),
    ).toThrow(/WORKER_REDIS_WAKEUP_ENABLED/i);
    expect(() =>
      parseWorkerEnv({
        ...BASE_TEST_ENV,
        WORKER_REDIS_WAKEUP_ENABLED: 'true',
      }),
    ).toThrow(/REDIS_URL/i);
  });

  it('enforces production worker requirements while keeping API server config independent of worker-only Docker credentials', () => {
    // API server env parses cleanly in production WITHOUT DOCKER_HOST, DOCKER_CERT_PATH, BUILD_SANDBOX_ENABLED, or WORKER_*
    const apiProdEnv = parseEnv({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://shipit:pass@db.internal:5432/shipit_prod?schema=public',
      JWT_ACCESS_SECRET: 'production_api_jwt_secret_over_32_characters',
      CORS_ORIGIN: 'https://app.shipit.example',
    });
    expect(apiProdEnv.isProduction).toBe(true);
    expect(apiProdEnv.buildSandbox.enabled).toBe(false);
    expect(apiProdEnv.artifactStorage.enabled).toBe(false);
    expect(createApp()).toBeDefined();

    // Production worker mode requires BUILD_SANDBOX_ENABLED=true and ARTIFACT_STORAGE_ENABLED=true (S3 only)
    expect(() =>
      parseWorkerEnv({
        ...PROD_VALID_SANDBOX_AND_S3_ENV,
        BUILD_SANDBOX_ENABLED: 'false',
        DOCKER_HOST: undefined,
        BUILD_SANDBOX_IMAGE: undefined,
      }),
    ).toThrow(/BUILD_SANDBOX_ENABLED=true/i);

    expect(() =>
      parseWorkerEnv({
        ...PROD_VALID_SANDBOX_AND_S3_ENV,
        ARTIFACT_STORAGE_ENABLED: 'false',
      }),
    ).toThrow(/ARTIFACT_STORAGE_ENABLED=true/i);

    expect(() =>
      parseWorkerEnv({
        ...PROD_VALID_SANDBOX_AND_S3_ENV,
        ARTIFACT_STORAGE_PROVIDER: 'local',
        ARTIFACT_LOCAL_DIR: '/var/tmp/artifacts',
      }),
    ).toThrow(/Local filesystem artifact storage is forbidden in production/i);

    const parsedProdWorker = parseWorkerEnv(PROD_VALID_SANDBOX_AND_S3_ENV);
    expect(parsedProdWorker.isProduction).toBe(true);
    expect(parsedProdWorker.buildSandbox.enabled).toBe(true);
    expect(parsedProdWorker.artifactStorage.enabled).toBe(true);
    expect(parsedProdWorker.artifactStorage.config?.provider).toBe('S3');

    // Error sanitizer scrubs DB/Redis credentials & PEM blocks
    const redacted = sanitizeWorkerErrorMessage(
      new Error(
        'connect ECONNREFUSED postgresql://user:supersecret@db.host:5432/db redis://:pass@redis:6379 -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
      ),
    );
    expect(redacted).not.toContain('supersecret');
    expect(redacted).not.toContain('abc');
    expect(redacted).toContain('[REDACTED]');
    expect(redacted).toContain('[REDACTED_PRIVATE_KEY]');
  });

  it('wires sandbox executor, orphan reconciler, artifact storage, and Redis wake-up cleanly and skips Redis when disabled or unavailable', async () => {
    const capturedOptions: CreateDeploymentWorkerOptions[] = [];
    const workerStartMock = vi.fn();
    const mockWorker: DeploymentWorker = {
      workerId: 'worker-wired-1',
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 15_000,
      pollIntervalMs: 2_000,
      isRunning: () => true,
      start: workerStartMock,
      stop: vi.fn(() => Promise.resolve()),
      notifyWakeup: vi.fn(),
      runOnce: vi.fn(() => Promise.resolve({ processed: false, deploymentId: null })),
    };

    const pingMock = vi.fn(() => Promise.resolve());
    const ensureImageMock = vi.fn(() => Promise.resolve());
    const dockerClient: DockerSandboxClient = {
      ping: pingMock,
      ensureImageAvailable: ensureImageMock,
      createContainer: vi.fn(),
      startContainer: vi.fn(),
      putArchive: vi.fn(),
      execCommand: vi.fn(),
      getArchive: vi.fn(),
      killContainer: vi.fn(),
      removeContainer: vi.fn(),
      listManagedContainers: vi.fn(() => Promise.resolve([])),
    };

    const subscriberQuitMock = vi.fn<() => Promise<'OK'>>(() => Promise.resolve('OK'));
    const subscriberConnectMock = vi.fn<() => Promise<void>>(() => {
      (subscriber as { status: string }).status = 'ready';
      return Promise.resolve();
    });
    const subscriber = createMockRedisSubscriber({
      status: 'wait',
      connect: subscriberConnectMock,
      quit: subscriberQuitMock,
    });
    const signals = createFakeSignalRegistrar();
    const runner = await startWorkerRunner({
      rawEnv: PROD_VALID_SANDBOX_AND_S3_ENV,
      connectDatabase: vi.fn(() => Promise.resolve()),
      checkDatabase: vi.fn(() => Promise.resolve(true)),
      disconnectDatabase: vi.fn(() => Promise.resolve()),
      createRedisSubscriber: vi.fn(() => subscriber),
      dockerClient,
      createWorker: (opts) => {
        capturedOptions.push(opts);
        return mockWorker;
      },
      signalRegistrar: signals,
      exit: vi.fn(),
    });

    expect(pingMock).toHaveBeenCalledTimes(1);
    expect(ensureImageMock).toHaveBeenCalledWith('node:20.18.1-alpine3.20');
    expect(subscriberConnectMock).toHaveBeenCalledTimes(1);
    expect(capturedOptions).toHaveLength(1);
    expect(capturedOptions[0]!.pollIntervalMs).toBe(2_000);
    expect(capturedOptions[0]!.leaseDurationMs).toBe(60_000);
    expect(capturedOptions[0]!.heartbeatIntervalMs).toBe(15_000);
    expect(capturedOptions[0]!.redisSubscriber).toBe(subscriber);
    expect(capturedOptions[0]!.orphanReconciler).toBeDefined();
    expect(capturedOptions[0]!.artifactStorageProvider?.providerName).toBe('S3');
    expect(workerStartMock).toHaveBeenCalledTimes(1);
    await runner.shutdown('SIGTERM');
    expect(subscriberQuitMock).toHaveBeenCalledTimes(1);

    // Transient Redis connect failure leaving client in non-ready state ('reconnecting')
    // must call disconnect() directly without awaiting quit() and continue via PostgreSQL polling.
    const failingQuitMock = vi.fn<() => Promise<'OK'>>(() => Promise.resolve('OK'));
    const failingDisconnectMock = vi.fn();
    const failingRedis = createMockRedisSubscriber({
      status: 'wait',
      connect: vi.fn(() => {
        (failingRedis as { status: string }).status = 'reconnecting';
        return Promise.reject(new Error('ECONNREFUSED redis://:secret@127.0.0.1:6380'));
      }),
      quit: failingQuitMock,
      disconnect: failingDisconnectMock,
    });
    const fallbackOptions: CreateDeploymentWorkerOptions[] = [];
    const fallbackRunner = await startWorkerRunner({
      rawEnv: PROD_VALID_SANDBOX_AND_S3_ENV,
      connectDatabase: vi.fn(() => Promise.resolve()),
      checkDatabase: vi.fn(() => Promise.resolve(true)),
      disconnectDatabase: vi.fn(() => Promise.resolve()),
      createRedisSubscriber: vi.fn(() => failingRedis),
      dockerClient,
      createWorker: (opts) => {
        fallbackOptions.push(opts);
        return mockWorker;
      },
      signalRegistrar: createFakeSignalRegistrar(),
      exit: vi.fn(),
    });
    expect(fallbackOptions[0]!.redisSubscriber).toBeNull();
    expect(failingDisconnectMock).toHaveBeenCalledTimes(1);
    expect(failingQuitMock).not.toHaveBeenCalled();
    await fallbackRunner.shutdown('SIGINT');

    // No Redis created when WORKER_REDIS_WAKEUP_ENABLED=false
    const redisFactory = vi.fn(() => createMockRedisSubscriber());
    const disabledRedisRunner = await startWorkerRunner({
      rawEnv: {
        ...PROD_VALID_SANDBOX_AND_S3_ENV,
        WORKER_REDIS_WAKEUP_ENABLED: 'false',
      },
      connectDatabase: vi.fn(() => Promise.resolve()),
      checkDatabase: vi.fn(() => Promise.resolve(true)),
      disconnectDatabase: vi.fn(() => Promise.resolve()),
      createRedisSubscriber: redisFactory,
      dockerClient,
      createWorker: () => mockWorker,
      signalRegistrar: createFakeSignalRegistrar(),
      exit: vi.fn(),
    });
    expect(redisFactory).not.toHaveBeenCalled();
    await disabledRedisRunner.shutdown('SIGTERM');
  });

  it('fails closed on unconfigured executor, DB failure, or Docker failure and cleans up already-opened resources', async () => {
    const connectDb = vi.fn(() => Promise.resolve());
    const disconnectDb = vi.fn(() => Promise.resolve());

    await expect(
      startWorkerRunner({
        rawEnv: BASE_TEST_ENV,
        connectDatabase: connectDb,
        disconnectDatabase: disconnectDb,
      }),
    ).rejects.toThrow(/BUILD_SANDBOX_ENABLED=true is required/i);
    expect(connectDb).not.toHaveBeenCalled();

    await expect(
      startWorkerRunner({
        rawEnv: PROD_VALID_SANDBOX_AND_S3_ENV,
        connectDatabase: connectDb,
        checkDatabase: vi.fn(() => Promise.resolve(false)),
        disconnectDatabase: disconnectDb,
      }),
    ).rejects.toThrow(/database health check failed/i);
    expect(disconnectDb).toHaveBeenCalledTimes(1);

    const failingDocker: DockerSandboxClient = {
      ping: vi.fn(() => Promise.reject(new Error('Cannot connect to Docker daemon'))),
      ensureImageAvailable: vi.fn(),
      createContainer: vi.fn(),
      startContainer: vi.fn(),
      putArchive: vi.fn(),
      execCommand: vi.fn(),
      getArchive: vi.fn(),
      killContainer: vi.fn(),
      removeContainer: vi.fn(),
      listManagedContainers: vi.fn(() => Promise.resolve([])),
    };
    await expect(
      startWorkerRunner({
        rawEnv: PROD_VALID_SANDBOX_AND_S3_ENV,
        connectDatabase: connectDb,
        checkDatabase: vi.fn(() => Promise.resolve(true)),
        disconnectDatabase: disconnectDb,
        dockerClient: failingDocker,
      }),
    ).rejects.toThrow(/Cannot connect to Docker daemon/i);
    expect(disconnectDb).toHaveBeenCalledTimes(2);
  });

  it('drains active execution before closing Redis/Prisma on SIGTERM/SIGINT and deduplicates repeated signals', async () => {
    const events: string[] = [];
    let releaseClaimedWork!: () => void;
    let signalWorkStarted!: () => void;
    const workStartedPromise = new Promise<void>((resolve) => {
      signalWorkStarted = resolve;
    });
    const activeWorkGate = new Promise<void>((resolve) => {
      releaseClaimedWork = resolve;
    });

    const controlledExecutor: DeploymentExecutor = {
      async execute(context) {
        events.push('execute:started');
        signalWorkStarted();
        await activeWorkGate;
        events.push(`execute:finished:aborted=${String(context.abortSignal.aborted)}`);
        return {
          outcome: 'SUCCEEDED',
          summary: 'Finished gracefully during shutdown',
        };
      },
    };

    const claimNextMock = vi.fn().mockImplementationOnce(() =>
      Promise.resolve({
        deployment: {
          id: '11111111-1111-4111-8111-111111111111',
          projectId: '22222222-2222-4222-8222-222222222222',
          attemptCount: 1,
          maxAttempts: 3,
          environmentId: '33333333-3333-4333-8333-333333333333',
          environmentType: 'PRODUCTION',
          environmentName: 'Production',
          environmentSlug: 'production',
          githubInstallationId: 1n,
          githubRepositoryId: 2n,
          repositoryOwner: 'acme',
          repositoryName: 'web',
          repositoryFullName: 'acme/web',
          repositoryHtmlUrl: 'https://github.com/acme/web',
          repositoryIsPrivate: true,
          gitRef: 'main',
          commitSha: 'a'.repeat(40),
          framework: 'VITE',
          runtime: 'NODEJS',
          runtimeVersion: '20',
          packageManager: 'NPM',
          installCommand: 'npm ci',
          buildCommand: 'npm run build',
          startCommand: null,
          rootDirectory: '.',
          outputDirectory: 'dist',
          buildMetadata: {},
          environmentConfigOverrides: {},
        },
        leaseToken: 'lease-tok-1',
      }),
    );

    const mockWorkerRepo = {
      reclaimExpiredLeasesSafely: vi.fn(() => Promise.resolve([])),
      claimNextDeploymentSafely: claimNextMock,
      markRunningSafely: vi.fn().mockImplementation(({ deploymentId }: { deploymentId: string }) =>
        Promise.resolve({
          ok: true,
          deployment: {
            id: deploymentId,
            projectId: '22222222-2222-4222-8222-222222222222',
            attemptCount: 1,
            maxAttempts: 3,
            environmentId: '33333333-3333-4333-8333-333333333333',
            environmentType: 'PRODUCTION',
            environmentName: 'Production',
            environmentSlug: 'production',
            githubInstallationId: 1n,
            githubRepositoryId: 2n,
            repositoryOwner: 'acme',
            repositoryName: 'web',
            repositoryFullName: 'acme/web',
            repositoryHtmlUrl: 'https://github.com/acme/web',
            repositoryIsPrivate: true,
            gitRef: 'main',
            commitSha: 'a'.repeat(40),
            framework: 'VITE',
            runtime: 'NODEJS',
            runtimeVersion: '20',
            packageManager: 'NPM',
            installCommand: 'npm ci',
            buildCommand: 'npm run build',
            startCommand: null,
            rootDirectory: '.',
            outputDirectory: 'dist',
            buildMetadata: {},
            environmentConfigOverrides: {},
          },
        }),
      ),
      renewLeaseSafely: vi.fn(() =>
        Promise.resolve({
          renewed: true,
          status: 'RUNNING' as const,
          cancelRequested: false,
          leaseExpiresAt: new Date(Date.now() + 60_000),
        }),
      ),
      completeWithLeaseSafely: vi.fn().mockImplementation(() => {
        events.push('repo:completed');
        return Promise.resolve({
          applied: true,
          deployment: {
            id: '11111111-1111-4111-8111-111111111111',
            projectId: '22222222-2222-4222-8222-222222222222',
            status: 'SUCCEEDED',
            attemptCount: 1,
          },
        });
      }),
    };

    const subscriberQuitMock = vi.fn<() => Promise<'OK'>>().mockImplementation(() => {
      events.push('redis:subscriber:quit');
      return Promise.resolve('OK');
    });
    const subscriber = createMockRedisSubscriber({
      status: 'wait',
      connect: vi.fn<() => Promise<void>>().mockImplementation(() => {
        (subscriber as { status: string }).status = 'ready';
        return Promise.resolve();
      }),
      quit: subscriberQuitMock,
    });
    const disconnectDb = vi.fn().mockImplementation(() => {
      events.push('prisma:disconnect');
      return Promise.resolve();
    });
    const exitSpy = vi.fn((code: number) => {
      events.push(`process:exit:${code}`);
    });
    const signals = createFakeSignalRegistrar();

    const runner = await startWorkerRunner({
      rawEnv: {
        ...BASE_TEST_ENV,
        REDIS_URL: 'redis://localhost:6380',
        WORKER_POLL_INTERVAL_MS: '500',
        WORKER_LEASE_DURATION_MS: '10000',
        WORKER_HEARTBEAT_INTERVAL_MS: '1000',
      },
      connectDatabase: vi.fn(() => Promise.resolve()),
      checkDatabase: vi.fn(() => Promise.resolve(true)),
      disconnectDatabase: disconnectDb,
      createRedisSubscriber: () => subscriber,
      verifyDockerOnStartup: false,
      executor: controlledExecutor,
      createWorker: (opts) =>
        createDeploymentWorker({
          ...opts,
          workerId: 'drain-worker-1',
          workerRepository: mockWorkerRepo as never,
          variableResolver: () => Promise.resolve([]),
        }),
      signalRegistrar: signals,
      exit: exitSpy,
    });

    await workStartedPromise;

    // 1. Trigger first OS signal while active execution is running
    signals.emit('SIGTERM');
    await Promise.resolve();
    await Promise.resolve();

    // 2. Both SIGINT and SIGTERM listeners MUST remain registered throughout the entire drain
    expect(signals.listenerCount('SIGINT')).toBe(1);
    expect(signals.listenerCount('SIGTERM')).toBe(1);

    // 3. Repeated SIGTERM + SIGINT signals during active drain reuse the exact same shutdownPromise
    signals.emit('SIGTERM');
    signals.emit('SIGINT');
    const secondPromise = runner.shutdown('SIGTERM');
    const thirdPromise = runner.shutdown('SIGINT');
    expect(secondPromise).toBe(thirdPromise);

    // 4. Neither Redis nor Prisma close prematurely, and active execution is NOT aborted
    expect(events).toEqual(['execute:started']);
    expect(disconnectDb).not.toHaveBeenCalled();
    expect(subscriberQuitMock).not.toHaveBeenCalled();

    // 5. Resolve active execution and await drain completion
    releaseClaimedWork();
    await runner.waitForShutdown();

    // Exact shutdown ordering preserved, dependencies closed once, listeners removed only after completion
    expect(events).toEqual([
      'execute:started',
      'execute:finished:aborted=false',
      'repo:completed',
      'redis:subscriber:quit',
      'prisma:disconnect',
      'process:exit:0',
    ]);
    expect(claimNextMock).toHaveBeenCalledTimes(1);
    expect(subscriberQuitMock).toHaveBeenCalledTimes(1);
    expect(disconnectDb).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
  });

  it('cleans up signal listeners, connected subscriber, and Prisma without swallowing errors if worker.start() throws synchronously', async () => {
    const signals = createFakeSignalRegistrar();
    const exitSpy = vi.fn();
    const subscriberQuitMock = vi.fn<() => Promise<'OK'>>(() => Promise.resolve('OK'));
    const subscriber = createMockRedisSubscriber({
      status: 'wait',
      connect: vi.fn<() => Promise<void>>(() => {
        (subscriber as { status: string }).status = 'ready';
        return Promise.resolve();
      }),
      quit: subscriberQuitMock,
    });
    const disconnectDb = vi.fn(() => Promise.reject(new Error('DB disconnect secondary failure')));
    const startError = new Error('Synchronous worker.start failure');

    await expect(
      startWorkerRunner({
        rawEnv: {
          ...BASE_TEST_ENV,
          REDIS_URL: 'redis://localhost:6380',
        },
        connectDatabase: vi.fn(() => Promise.resolve()),
        checkDatabase: vi.fn(() => Promise.resolve(true)),
        disconnectDatabase: disconnectDb,
        createRedisSubscriber: () => subscriber,
        verifyDockerOnStartup: false,
        executor: { execute: () => Promise.resolve({ outcome: 'FAILED', failureCode: 'X', failureMessage: 'X', retryable: false }) },
        createWorker: () => ({
          workerId: 'sync-start-fail-worker',
          leaseDurationMs: 60_000,
          heartbeatIntervalMs: 15_000,
          pollIntervalMs: 2_000,
          isRunning: () => false,
          start: () => {
            throw startError;
          },
          stop: vi.fn(() => Promise.resolve()),
          notifyWakeup: vi.fn(),
          runOnce: vi.fn(() => Promise.resolve({ processed: false, deploymentId: null })),
        }),
        signalRegistrar: signals,
        exit: exitSpy,
      }),
    ).rejects.toBe(startError);

    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    expect(subscriberQuitMock).toHaveBeenCalledTimes(1);
    expect(disconnectDb).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('closes non-ready subscriber via disconnect() without awaiting quit(), preserves shared Redis client owned elsewhere, and exits with 1 on cleanup failure', async () => {
    const sharedDisconnectSpy = vi.spyOn(redisRepo, 'disconnectRedis');
    const sharedClientQuit = vi.fn<() => Promise<'OK'>>(() => Promise.resolve('OK'));
    const sharedOwnedClient = createMockRedisSubscriber({ status: 'ready', quit: sharedClientQuit });
    expect(sharedOwnedClient.status).toBe('ready');

    const workerQuitMock = vi.fn<() => Promise<'OK'>>(() => Promise.resolve('OK'));
    const workerDisconnectMock = vi.fn();
    const workerSub = createMockRedisSubscriber({
      status: 'wait',
      connect: vi.fn<() => Promise<void>>(() => {
        (workerSub as { status: string }).status = 'reconnecting';
        return Promise.resolve();
      }),
      quit: workerQuitMock,
      disconnect: workerDisconnectMock,
    });

    const signals = createFakeSignalRegistrar();
    const exitSpy = vi.fn();
    const disconnectDbMock = vi.fn(() => Promise.resolve());
    const runner = await startWorkerRunner({
      rawEnv: {
        ...BASE_TEST_ENV,
        REDIS_URL: 'redis://localhost:6380',
      },
      connectDatabase: vi.fn(() => Promise.resolve()),
      checkDatabase: vi.fn(() => Promise.resolve(true)),
      disconnectDatabase: disconnectDbMock,
      createRedisSubscriber: () => workerSub,
      verifyDockerOnStartup: false,
      executor: { execute: () => Promise.resolve({ outcome: 'FAILED', failureCode: 'X', failureMessage: 'X', retryable: false }) },
      createWorker: () => ({
        workerId: 'failing-cleanup-worker',
        leaseDurationMs: 60_000,
        heartbeatIntervalMs: 15_000,
        pollIntervalMs: 2_000,
        isRunning: () => true,
        start: vi.fn(),
        stop: vi.fn(() => Promise.reject(new Error('stop failed'))),
        notifyWakeup: vi.fn(),
        runOnce: vi.fn(() => Promise.resolve({ processed: false, deploymentId: null })),
      }),
      signalRegistrar: signals,
      exit: exitSpy,
    });

    signals.emit('SIGINT');
    await runner.waitForShutdown();

    // Non-ready worker subscriber disconnects synchronously without calling quit()
    expect(workerDisconnectMock).toHaveBeenCalledTimes(1);
    expect(workerQuitMock).not.toHaveBeenCalled();

    // Shared Redis client owned by another component is never disconnected by worker shutdown
    expect(sharedDisconnectSpy).not.toHaveBeenCalled();
    expect(sharedClientQuit).not.toHaveBeenCalled();
    sharedDisconnectSpy.mockRestore();

    // Remaining cleanup (Prisma disconnect + signal listener detach) still executes and exit code is 1
    expect(disconnectDbMock).toHaveBeenCalledTimes(1);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('handles SIGINT cleanly when idle without closing dependencies twice', async () => {
    const signals = createFakeSignalRegistrar();
    const exitSpy = vi.fn();
    const disconnectDb = vi.fn(() => Promise.resolve());
    const stopSpy = vi.fn(() => Promise.resolve());

    const runner = await startWorkerRunner({
      rawEnv: BASE_TEST_ENV,
      connectDatabase: vi.fn(() => Promise.resolve()),
      checkDatabase: vi.fn(() => Promise.resolve(true)),
      disconnectDatabase: disconnectDb,
      verifyDockerOnStartup: false,
      executor: { execute: () => Promise.resolve({ outcome: 'FAILED', failureCode: 'X', failureMessage: 'X', retryable: false }) },
      createWorker: () => ({
        workerId: 'idle-sigint-worker',
        leaseDurationMs: 60_000,
        heartbeatIntervalMs: 15_000,
        pollIntervalMs: 2_000,
        isRunning: () => true,
        start: vi.fn(),
        stop: stopSpy,
        notifyWakeup: vi.fn(),
        runOnce: vi.fn(() => Promise.resolve({ processed: false, deploymentId: null })),
      }),
      signalRegistrar: signals,
      exit: exitSpy,
    });

    signals.emit('SIGINT');
    await runner.waitForShutdown();

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(disconnectDb).toHaveBeenCalledTimes(1);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});
