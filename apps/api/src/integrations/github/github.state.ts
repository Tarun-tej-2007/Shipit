import crypto from 'node:crypto';
import type { Redis } from 'ioredis';
import { GitHubConfigurationError } from './github.errors.js';

export const DEFAULT_OAUTH_STATE_TTL_SECONDS = 10 * 60; // 10 minutes
const STATE_KEY_PREFIX = 'shipit:github:oauth:state:';
const STATE_MIN_LENGTH = 32;

export interface GitHubOAuthStatePayload {
  readonly userId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface CreatedGitHubOAuthState {
  readonly state: string;
  readonly expiresAt: Date;
}

export interface GitHubOAuthStateStore {
  createState(userId: string, ttlSeconds?: number): Promise<CreatedGitHubOAuthState>;
  consumeState(rawState: string): Promise<GitHubOAuthStatePayload | null>;
}

function hashStateToken(rawState: string): string {
  return crypto.createHash('sha256').update(rawState).digest('hex');
}

function isValidStateTokenFormat(rawState: string): boolean {
  return rawState.length >= STATE_MIN_LENGTH && /^[A-Za-z0-9_-]+$/.test(rawState);
}

function parseStatePayload(rawJson: string | null): GitHubOAuthStatePayload | null {
  if (!rawJson) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as { userId?: unknown }).userId !== 'string' ||
      typeof (parsed as { createdAt?: unknown }).createdAt !== 'number' ||
      typeof (parsed as { expiresAt?: unknown }).expiresAt !== 'number'
    ) {
      return null;
    }

    const payload = parsed as GitHubOAuthStatePayload;
    if (payload.expiresAt <= Date.now()) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

export class RedisOAuthStateStore implements GitHubOAuthStateStore {
  private readonly redis: Redis;
  private readonly defaultTtlSeconds: number;

  constructor(redis: Redis, defaultTtlSeconds = DEFAULT_OAUTH_STATE_TTL_SECONDS) {
    this.redis = redis;
    this.defaultTtlSeconds = defaultTtlSeconds;
  }

  public async createState(
    userId: string,
    ttlSeconds = this.defaultTtlSeconds,
  ): Promise<CreatedGitHubOAuthState> {
    const rawState = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    const expiresAtMs = now + ttlSeconds * 1000;

    const payload: GitHubOAuthStatePayload = {
      userId,
      createdAt: now,
      expiresAt: expiresAtMs,
    };

    const redisKey = `${STATE_KEY_PREFIX}${hashStateToken(rawState)}`;
    if (this.redis.status === 'wait') {
      await this.redis.connect();
    }

    await this.redis.set(redisKey, JSON.stringify(payload), 'EX', ttlSeconds);

    return {
      state: rawState,
      expiresAt: new Date(expiresAtMs),
    };
  }

  public async consumeState(rawState: string): Promise<GitHubOAuthStatePayload | null> {
    if (!isValidStateTokenFormat(rawState)) {
      return null;
    }

    const redisKey = `${STATE_KEY_PREFIX}${hashStateToken(rawState)}`;
    if (this.redis.status === 'wait') {
      await this.redis.connect();
    }

    // Atomic GETDEL prevents concurrent requests from consuming the same state more than once
    const rawJson = await this.redis.getdel(redisKey);
    return parseStatePayload(rawJson);
  }
}

/**
 * Process-local state store intended strictly for non-production local development
 * (when Redis is not configured) and isolated unit tests.
 */
export class InMemoryOAuthStateStore implements GitHubOAuthStateStore {
  private readonly store = new Map<string, GitHubOAuthStatePayload>();
  private readonly defaultTtlSeconds: number;

  constructor(
    isProduction: boolean,
    defaultTtlSeconds = DEFAULT_OAUTH_STATE_TTL_SECONDS,
  ) {
    if (isProduction) {
      throw new GitHubConfigurationError(
        'In-memory OAuth state storage is forbidden in production; configure REDIS_URL',
      );
    }
    this.defaultTtlSeconds = defaultTtlSeconds;
  }

  public createState(
    userId: string,
    ttlSeconds = this.defaultTtlSeconds,
  ): Promise<CreatedGitHubOAuthState> {
    this.pruneExpired();

    const rawState = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    const expiresAtMs = now + ttlSeconds * 1000;

    this.store.set(hashStateToken(rawState), {
      userId,
      createdAt: now,
      expiresAt: expiresAtMs,
    });

    return Promise.resolve({
      state: rawState,
      expiresAt: new Date(expiresAtMs),
    });
  }

  public consumeState(rawState: string): Promise<GitHubOAuthStatePayload | null> {
    if (!isValidStateTokenFormat(rawState)) {
      return Promise.resolve(null);
    }

    const hashed = hashStateToken(rawState);
    const payload = this.store.get(hashed);
    this.store.delete(hashed);

    if (!payload || payload.expiresAt <= Date.now()) {
      return Promise.resolve(null);
    }

    return Promise.resolve(payload);
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.store.entries()) {
      if (entry.expiresAt <= now) {
        this.store.delete(key);
      }
    }
  }
}
