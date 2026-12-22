import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

export class DockerEngineError extends Error {
  public readonly statusCode: number | null;
  public readonly code: 'DOCKER_UNAVAILABLE' | 'DOCKER_IMAGE_MISSING' | 'DOCKER_API_ERROR' | 'DOCKER_TIMEOUT';

  constructor(
    code: 'DOCKER_UNAVAILABLE' | 'DOCKER_IMAGE_MISSING' | 'DOCKER_API_ERROR' | 'DOCKER_TIMEOUT',
    message: string,
    statusCode: number | null = null,
  ) {
    super(message);
    this.name = 'DockerEngineError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface DockerVolumeMountSpec {
  readonly Type: 'volume';
  readonly Target: string;
  readonly ReadOnly: boolean;
  readonly VolumeOptions: {
    readonly DriverConfig: {
      readonly Name: 'local';
      readonly Options: {
        readonly type: 'tmpfs';
        readonly device: 'tmpfs';
        readonly o: string;
      };
    };
  };
}

export interface DockerContainerCreateSpec {
  readonly Image: string;
  readonly User: string;
  readonly Env: ReadonlyArray<string>;
  readonly WorkingDir: string;
  readonly Entrypoint: ReadonlyArray<string>;
  readonly Cmd: ReadonlyArray<string>;
  readonly NetworkDisabled: boolean;
  readonly Labels: Readonly<Record<string, string>>;
  readonly HostConfig: {
    readonly Privileged: boolean;
    readonly CapDrop: ReadonlyArray<string>;
    readonly SecurityOpt: ReadonlyArray<string>;
    readonly ReadonlyRootfs: boolean;
    readonly NetworkMode: string;
    readonly PidMode: string;
    readonly IpcMode: string;
    readonly Devices: ReadonlyArray<unknown>;
    readonly Binds: ReadonlyArray<string>;
    readonly Mounts: ReadonlyArray<DockerVolumeMountSpec>;
    readonly Tmpfs: Readonly<Record<string, string>>;
    readonly NanoCpus: number;
    readonly Memory: number;
    readonly MemorySwap: number;
    readonly PidsLimit: number;
    readonly AutoRemove: boolean;
  };
}

export interface DockerExecOptions {
  readonly cmd: ReadonlyArray<string>;
  readonly workingDir: string;
  readonly env: ReadonlyArray<string>;
  readonly maxLogBytes: number;
  readonly abortSignal?: AbortSignal;
}

export interface DockerExecResult {
  readonly exitCode: number;
  readonly logs: string;
  readonly truncated: boolean;
}

export interface ManagedDockerContainerSummary {
  readonly id: string;
  readonly managed: boolean;
  readonly deploymentId: string | null;
  readonly workerId: string | null;
  readonly attemptCount: number | null;
  readonly state: string;
}

export interface DockerCallOptions {
  readonly abortSignal?: AbortSignal;
}

export interface DockerSandboxClient {
  ping(options?: DockerCallOptions): Promise<void>;
  ensureImageAvailable(image: string, options?: DockerCallOptions): Promise<void>;
  createContainer(
    spec: DockerContainerCreateSpec,
    options?: DockerCallOptions,
  ): Promise<{ id: string }>;
  startContainer(containerId: string, options?: DockerCallOptions): Promise<void>;
  putArchive(
    containerId: string,
    targetDir: string,
    tarBuffer: Buffer,
    options?: DockerCallOptions,
  ): Promise<void>;
  execCommand(containerId: string, options: DockerExecOptions): Promise<DockerExecResult>;
  getArchive(
    containerId: string,
    sourcePath: string,
    maxBytes: number,
    options?: DockerCallOptions,
  ): Promise<Buffer>;
  killContainer(containerId: string, signal?: string): Promise<void>;
  removeContainer(containerId: string, force?: boolean): Promise<void>;
  listManagedContainers(): Promise<ReadonlyArray<ManagedDockerContainerSummary>>;
}

export interface HttpDockerSandboxClientOptions {
  readonly dockerHost: string;
  readonly tlsVerify?: boolean;
  readonly certPath?: string | null;
  readonly apiVersion?: string;
  readonly requestTimeoutMs?: number;
}

interface DockerTransportTarget {
  readonly transport: typeof http | typeof https;
  readonly baseRequestOptions: http.RequestOptions & https.RequestOptions;
}

function loadRequiredTlsFile(filePath: string, label: string): Buffer {
  if (!fs.existsSync(filePath)) {
    throw new DockerEngineError(
      'DOCKER_API_ERROR',
      `Required Docker TLS ${label} file does not exist in configured certificate directory`,
    );
  }
  try {
    return fs.readFileSync(filePath);
  } catch {
    throw new DockerEngineError(
      'DOCKER_API_ERROR',
      `Failed to read required Docker TLS ${label} file`,
    );
  }
}

function buildTransportTarget(options: HttpDockerSandboxClientOptions): DockerTransportTarget {
  const endpoint = options.dockerHost.trim();
  if (endpoint.startsWith('unix:///')) {
    return {
      transport: http,
      baseRequestOptions: {
        socketPath: endpoint.slice('unix://'.length),
      },
    };
  }
  if (endpoint.startsWith('npipe:////./pipe/')) {
    return {
      transport: http,
      baseRequestOptions: {
        socketPath: `\\\\.\\pipe\\${endpoint.slice('npipe:////./pipe/'.length)}`,
      },
    };
  }

  const normalizedUrl = endpoint.startsWith('tcp://')
    ? `http://${endpoint.slice('tcp://'.length)}`
    : endpoint;
  const parsed = new URL(normalizedUrl);
  const useTls = options.tlsVerify === true || parsed.protocol === 'https:';
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : useTls ? 2376 : 2375;

  if (useTls) {
    if (options.tlsVerify && !options.certPath) {
      throw new DockerEngineError(
        'DOCKER_API_ERROR',
        'Docker TLS verification is enabled without a certificate directory',
      );
    }

    let tlsOptions: https.RequestOptions = {
      hostname: parsed.hostname,
      port,
      rejectUnauthorized: true,
    };
    if (options.certPath) {
      tlsOptions = {
        ...tlsOptions,
        ca: loadRequiredTlsFile(path.join(options.certPath, 'ca.pem'), 'CA'),
        cert: loadRequiredTlsFile(path.join(options.certPath, 'cert.pem'), 'client cert'),
        key: loadRequiredTlsFile(path.join(options.certPath, 'key.pem'), 'client key'),
      };
    }
    return {
      transport: https,
      baseRequestOptions: tlsOptions,
    };
  }

  return {
    transport: http,
    baseRequestOptions: {
      hostname: parsed.hostname,
      port,
    },
  };
}

function parseDockerJson<T>(body: Buffer, operation: string): T {
  try {
    return JSON.parse(body.toString('utf8')) as T;
  } catch {
    throw new DockerEngineError(
      'DOCKER_API_ERROR',
      `Docker Engine returned malformed JSON for ${operation}`,
    );
  }
}

/**
 * Demultiplexes Docker's standard non-TTY multiplexed frame stream (`[type,0,0,0,u32_size,payload...]`).
 * Enforces an upper byte bound without crashing on partial frame boundaries across TCP chunks.
 */
export function demuxDockerStreamChunked(
  rawFrames: Buffer,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const outChunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;
  let offset = 0;

  while (offset + 8 <= rawFrames.length) {
    const payloadSize = rawFrames.readUInt32BE(offset + 4);
    offset += 8;
    const end = Math.min(rawFrames.length, offset + payloadSize);
    const slice = rawFrames.subarray(offset, end);
    offset = end;

    if (totalBytes < maxBytes) {
      const remaining = maxBytes - totalBytes;
      if (slice.length > remaining) {
        outChunks.push(slice.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
      } else {
        outChunks.push(slice);
        totalBytes += slice.length;
      }
    } else {
      truncated = true;
    }
  }

  // Fallback for raw unframed stream payloads
  if (outChunks.length === 0 && rawFrames.length > 0 && offset === 0) {
    const slice = rawFrames.length > maxBytes ? rawFrames.subarray(0, maxBytes) : rawFrames;
    return {
      text: slice.toString('utf8'),
      truncated: rawFrames.length > maxBytes,
    };
  }

  return {
    text: Buffer.concat(outChunks).toString('utf8'),
    truncated,
  };
}

export class HttpDockerSandboxClient implements DockerSandboxClient {
  private readonly target: DockerTransportTarget;
  private readonly apiVersion: string;
  private readonly requestTimeoutMs: number;

  constructor(options: HttpDockerSandboxClientOptions) {
    this.target = buildTransportTarget(options);
    this.apiVersion = options.apiVersion ?? 'v1.43';
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  private requestRaw(options: {
    readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    readonly path: string;
    readonly body?: Buffer | string;
    readonly contentType?: string;
    readonly maxResponseBytes?: number;
    readonly timeoutMs?: number;
    readonly abortSignal?: AbortSignal;
  }): Promise<{ statusCode: number; body: Buffer; truncated: boolean }> {
    const fullPath = options.path.startsWith('/_ping')
      ? options.path
      : `/${this.apiVersion}${options.path}`;

    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = {};
      if (options.contentType) {
        headers['Content-Type'] = options.contentType;
      }
      if (options.body !== undefined) {
        headers['Content-Length'] = Buffer.isBuffer(options.body)
          ? options.body.length
          : Buffer.byteLength(options.body, 'utf8');
      }

      const effectiveTimeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
      const deadlineSignal = AbortSignal.timeout(effectiveTimeoutMs);
      const combinedSignal = options.abortSignal
        ? AbortSignal.any([options.abortSignal, deadlineSignal])
        : deadlineSignal;

      const req = this.target.transport.request(
        {
          ...this.target.baseRequestOptions,
          method: options.method,
          path: fullPath,
          headers,
          timeout: effectiveTimeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          let truncated = false;
          const cap = options.maxResponseBytes ?? 8 * 1024 * 1024;

          res.on('data', (chunk: Buffer) => {
            if (total < cap) {
              const remaining = cap - total;
              if (chunk.length > remaining) {
                chunks.push(chunk.subarray(0, remaining));
                total += remaining;
                truncated = true;
              } else {
                chunks.push(chunk);
                total += chunk.length;
              }
            } else {
              truncated = true;
            }
          });

          res.on('end', () => {
            resolve({
              statusCode: res.statusCode ?? 500,
              body: Buffer.concat(chunks),
              truncated,
            });
          });

          res.on('error', () => {
            reject(
              new DockerEngineError('DOCKER_API_ERROR', 'Docker Engine response stream failed'),
            );
          });
        },
      );

      const onAbort = () => {
        const isDeadline = deadlineSignal.aborted && !options.abortSignal?.aborted;
        req.destroy(
          new DockerEngineError(
            'DOCKER_TIMEOUT',
            isDeadline ? 'Docker Engine request deadline exceeded' : 'Docker operation aborted',
          ),
        );
      };
      if (combinedSignal.aborted) {
        onAbort();
        return;
      }
      combinedSignal.addEventListener('abort', onAbort, { once: true });

      req.on('timeout', () => {
        req.destroy(new DockerEngineError('DOCKER_TIMEOUT', 'Docker Engine request timed out'));
      });

      req.on('error', (err) => {
        if (err instanceof DockerEngineError) {
          reject(err);
          return;
        }
        reject(new DockerEngineError('DOCKER_UNAVAILABLE', 'Docker Engine daemon is unavailable'));
      });

      req.on('close', () => {
        combinedSignal.removeEventListener('abort', onAbort);
      });

      if (options.body !== undefined) {
        req.write(options.body);
      }
      req.end();
    });
  }

  public async ping(options: DockerCallOptions = {}): Promise<void> {
    const res = await this.requestRaw({
      method: 'GET',
      path: '/_ping',
      timeoutMs: 5_000,
      abortSignal: options.abortSignal,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new DockerEngineError(
        'DOCKER_UNAVAILABLE',
        `Docker daemon ping failed (status ${res.statusCode})`,
        res.statusCode,
      );
    }
  }

  public async ensureImageAvailable(image: string, options: DockerCallOptions = {}): Promise<void> {
    const res = await this.requestRaw({
      method: 'GET',
      path: `/images/${encodeURIComponent(image)}/json`,
      timeoutMs: 10_000,
      abortSignal: options.abortSignal,
    });
    if (res.statusCode === 404) {
      throw new DockerEngineError(
        'DOCKER_IMAGE_MISSING',
        'Configured pinned sandbox build image is not available on Docker host',
        404,
      );
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new DockerEngineError(
        'DOCKER_API_ERROR',
        `Failed to inspect sandbox build image (status ${res.statusCode})`,
        res.statusCode,
      );
    }
  }

  public async createContainer(
    spec: DockerContainerCreateSpec,
    options: DockerCallOptions = {},
  ): Promise<{ id: string }> {
    const res = await this.requestRaw({
      method: 'POST',
      path: '/containers/create',
      contentType: 'application/json',
      body: JSON.stringify(spec),
      abortSignal: options.abortSignal,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new DockerEngineError(
        'DOCKER_API_ERROR',
        `Failed to create disposable build container (status ${res.statusCode})`,
        res.statusCode,
      );
    }
    const parsed = parseDockerJson<{ Id?: unknown }>(res.body, 'container create');
    if (typeof parsed.Id !== 'string' || parsed.Id.length === 0) {
      throw new DockerEngineError('DOCKER_API_ERROR', 'Docker create response omitted container ID');
    }
    return { id: parsed.Id };
  }

  public async startContainer(
    containerId: string,
    options: DockerCallOptions = {},
  ): Promise<void> {
    const res = await this.requestRaw({
      method: 'POST',
      path: `/containers/${encodeURIComponent(containerId)}/start`,
      abortSignal: options.abortSignal,
    });
    if (res.statusCode !== 204 && res.statusCode !== 304 && (res.statusCode < 200 || res.statusCode >= 300)) {
      throw new DockerEngineError(
        'DOCKER_API_ERROR',
        `Failed to start disposable build container (status ${res.statusCode})`,
        res.statusCode,
      );
    }
  }

  public async putArchive(
    containerId: string,
    targetDir: string,
    tarBuffer: Buffer,
    options: DockerCallOptions = {},
  ): Promise<void> {
    const encodedPath = encodeURIComponent(targetDir);
    const res = await this.requestRaw({
      method: 'PUT',
      path: `/containers/${encodeURIComponent(containerId)}/archive?path=${encodedPath}&noOverwriteDirNonDir=true`,
      contentType: 'application/x-tar',
      body: tarBuffer,
      timeoutMs: 60_000,
      abortSignal: options.abortSignal,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new DockerEngineError(
        'DOCKER_API_ERROR',
        `Failed copying source archive into build container (status ${res.statusCode})`,
        res.statusCode,
      );
    }
  }

  public async execCommand(
    containerId: string,
    options: DockerExecOptions,
  ): Promise<DockerExecResult> {
    const createRes = await this.requestRaw({
      method: 'POST',
      path: `/containers/${encodeURIComponent(containerId)}/exec`,
      contentType: 'application/json',
      body: JSON.stringify({
        AttachStdout: true,
        AttachStderr: true,
        AttachStdin: false,
        Tty: false,
        WorkingDir: options.workingDir,
        Env: options.env,
        Cmd: options.cmd,
      }),
      abortSignal: options.abortSignal,
    });

    if (createRes.statusCode < 200 || createRes.statusCode >= 300) {
      throw new DockerEngineError(
        'DOCKER_API_ERROR',
        `Failed to prepare sandbox execution command (status ${createRes.statusCode})`,
        createRes.statusCode,
      );
    }

    const created = parseDockerJson<{ Id?: unknown }>(createRes.body, 'exec create');
    if (typeof created.Id !== 'string' || created.Id.length === 0) {
      throw new DockerEngineError('DOCKER_API_ERROR', 'Docker exec create omitted exec ID');
    }

    const startRes = await this.requestRaw({
      method: 'POST',
      path: `/exec/${encodeURIComponent(created.Id)}/start`,
      contentType: 'application/json',
      body: JSON.stringify({ Detach: false, Tty: false }),
      // Allow extra header framing overhead before exact demux truncation
      maxResponseBytes: options.maxLogBytes * 2 + 65_536,
      timeoutMs: 1_860_000,
      abortSignal: options.abortSignal,
    });

    if (startRes.statusCode < 200 || startRes.statusCode >= 300) {
      throw new DockerEngineError(
        'DOCKER_API_ERROR',
        `Sandbox execution stream failed (status ${startRes.statusCode})`,
        startRes.statusCode,
      );
    }

    const inspectRes = await this.requestRaw({
      method: 'GET',
      path: `/exec/${encodeURIComponent(created.Id)}/json`,
      abortSignal: options.abortSignal,
    });
    if (inspectRes.statusCode < 200 || inspectRes.statusCode >= 300) {
      throw new DockerEngineError(
        'DOCKER_API_ERROR',
        `Failed to inspect sandbox exit status (status ${inspectRes.statusCode})`,
        inspectRes.statusCode,
      );
    }

    const inspect = parseDockerJson<{ ExitCode?: unknown }>(inspectRes.body, 'exec inspect');
    const exitCode = typeof inspect.ExitCode === 'number' ? inspect.ExitCode : 1;
    const demuxed = demuxDockerStreamChunked(startRes.body, options.maxLogBytes);

    return {
      exitCode,
      logs: demuxed.text,
      truncated: demuxed.truncated || startRes.truncated,
    };
  }

  public async getArchive(
    containerId: string,
    sourcePath: string,
    maxBytes: number,
    options: DockerCallOptions = {},
  ): Promise<Buffer> {
    const res = await this.requestRaw({
      method: 'GET',
      path: `/containers/${encodeURIComponent(containerId)}/archive?path=${encodeURIComponent(sourcePath)}`,
      maxResponseBytes: maxBytes,
      timeoutMs: 60_000,
      abortSignal: options.abortSignal,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new DockerEngineError(
        'DOCKER_API_ERROR',
        `Failed reading build output directory from container (status ${res.statusCode})`,
        res.statusCode,
      );
    }
    if (res.truncated) {
      throw new DockerEngineError(
        'DOCKER_API_ERROR',
        'Container build output stream exceeded maximum allowed bytes',
        413,
      );
    }
    return res.body;
  }

  public async killContainer(containerId: string, signal = 'SIGKILL'): Promise<void> {
    const res = await this.requestRaw({
      method: 'POST',
      path: `/containers/${encodeURIComponent(containerId)}/kill?signal=${encodeURIComponent(signal)}`,
      timeoutMs: 5_000,
    });
    // 404 or 409 means container already exited/removed
    if (
      res.statusCode !== 404 &&
      res.statusCode !== 409 &&
      (res.statusCode < 200 || res.statusCode >= 300)
    ) {
      throw new DockerEngineError(
        'DOCKER_API_ERROR',
        `Failed stopping container (status ${res.statusCode})`,
        res.statusCode,
      );
    }
  }

  public async removeContainer(containerId: string, force = true): Promise<void> {
    const res = await this.requestRaw({
      method: 'DELETE',
      path: `/containers/${encodeURIComponent(containerId)}?force=${force ? 'true' : 'false'}&v=true`,
      timeoutMs: 10_000,
    });
    if (res.statusCode !== 404 && (res.statusCode < 200 || res.statusCode >= 300)) {
      throw new DockerEngineError(
        'DOCKER_API_ERROR',
        `Failed removing disposable container (status ${res.statusCode})`,
        res.statusCode,
      );
    }
  }

  public async listManagedContainers(): Promise<ReadonlyArray<ManagedDockerContainerSummary>> {
    const filters = encodeURIComponent(JSON.stringify({ label: ['shipit.managed=true'] }));
    const res = await this.requestRaw({
      method: 'GET',
      path: `/containers/json?all=true&filters=${filters}`,
      timeoutMs: 10_000,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      return [];
    }
    const items = parseDockerJson<unknown>(res.body, 'container list');
    if (!Array.isArray(items)) {
      return [];
    }
    return items
      .filter(
        (item): item is { Id: string; State?: unknown; Labels?: Record<string, unknown> } =>
          typeof item === 'object' &&
          item !== null &&
          typeof (item as { Id?: unknown }).Id === 'string',
      )
      .map((item) => {
        const rawAttempt = item.Labels?.['shipit.attempt_count'];
        const attemptCount =
          typeof rawAttempt === 'string' && /^[1-9][0-9]*$/.test(rawAttempt)
            ? Number.parseInt(rawAttempt, 10)
            : null;
        return {
          id: item.Id,
          managed: item.Labels?.['shipit.managed'] === 'true',
          deploymentId:
            typeof item.Labels?.['shipit.deployment_id'] === 'string'
              ? item.Labels['shipit.deployment_id']
              : null,
          workerId:
            typeof item.Labels?.['shipit.worker_id'] === 'string'
              ? item.Labels['shipit.worker_id']
              : null,
          attemptCount,
          state: typeof item.State === 'string' ? item.State : 'unknown',
        };
      });
  }
}
