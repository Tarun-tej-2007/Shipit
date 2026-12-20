import crypto from 'node:crypto';
import { env, type SecretEncryptionKeyRing } from '../config/env.js';
import { AppError } from './errors.js';

const ENVELOPE_VERSION = 'v1';
const IV_BYTE_LENGTH = 12;
const AUTH_TAG_BYTE_LENGTH = 16;

export interface EnvironmentVariableEncryptionContext {
  readonly kind?: 'env-var';
  readonly projectId: string;
  readonly environmentId: string;
  readonly key: string;
}

export interface DeploymentVariableEncryptionContext {
  readonly kind: 'deployment-env-var';
  readonly projectId: string;
  readonly deploymentId: string;
  readonly key: string;
}

export type SecretEncryptionContext =
  | EnvironmentVariableEncryptionContext
  | DeploymentVariableEncryptionContext;

export interface EncryptedSecretPayload {
  readonly encryptedValue: string;
  readonly encryptionKeyId: string;
}

export class SecretEncryptionNotConfiguredError extends AppError {
  constructor(
    message = 'Environment variable encryption is not configured in this environment',
  ) {
    super(message, 503, 'SECRET_ENCRYPTION_NOT_CONFIGURED');
  }
}

export class SecretEncryptionKeyUnavailableError extends AppError {
  constructor(
    message = 'Configured encryption key ring cannot decrypt the requested variable',
  ) {
    super(message, 500, 'SECRET_ENCRYPTION_KEY_UNAVAILABLE');
  }
}

export class SecretDecryptionFailedError extends AppError {
  constructor(
    message = 'Failed to verify or decrypt environment variable value',
  ) {
    super(message, 500, 'SECRET_DECRYPTION_FAILED');
  }
}

export interface SecretEncryptionProvider {
  isConfigured(): boolean;
  getActiveKeyId(): string;
  encrypt(plaintext: string, context: SecretEncryptionContext): EncryptedSecretPayload;
  decrypt(
    payload: EncryptedSecretPayload,
    context: SecretEncryptionContext,
  ): string;
  needsReencryption(encryptionKeyId: string): boolean;
}

function buildAadBuffer(context: SecretEncryptionContext): Buffer {
  if (context.kind === 'deployment-env-var') {
    return Buffer.from(
      `shipit:deployment-env-var:${ENVELOPE_VERSION}:${context.projectId}:${context.deploymentId}:${context.key}`,
      'utf8',
    );
  }

  return Buffer.from(
    `shipit:env-var:${ENVELOPE_VERSION}:${context.projectId}:${context.environmentId}:${context.key}`,
    'utf8',
  );
}

/**
 * Provides AES-256-GCM authenticated encryption at rest with context-bound AAD and
 * multi-key rotation compatibility. Fails closed whenever key configuration is absent.
 */
export class SecretEncryptionService implements SecretEncryptionProvider {
  readonly #configured: boolean;
  readonly #activeKeyId: string | null;
  readonly #keys: ReadonlyMap<string, Buffer>;

  constructor(keyRing: SecretEncryptionKeyRing) {
    this.#configured = keyRing.configured && keyRing.activeKeyId !== null;
    this.#activeKeyId = keyRing.activeKeyId;
    const copiedKeys = new Map<string, Buffer>();
    for (const [keyId, keyMaterial] of keyRing.keys.entries()) {
      copiedKeys.set(keyId, Buffer.from(keyMaterial));
    }
    this.#keys = copiedKeys;
  }

  public isConfigured(): boolean {
    return this.#configured && this.#activeKeyId !== null && this.#keys.has(this.#activeKeyId);
  }

  public getActiveKeyId(): string {
    if (!this.isConfigured() || !this.#activeKeyId) {
      throw new SecretEncryptionNotConfiguredError();
    }
    return this.#activeKeyId;
  }

  public encrypt(plaintext: string, context: SecretEncryptionContext): EncryptedSecretPayload {
    const activeKeyId = this.getActiveKeyId();
    const keyMaterial = this.#keys.get(activeKeyId);
    if (!keyMaterial || keyMaterial.length !== 32) {
      throw new SecretEncryptionNotConfiguredError();
    }

    const iv = crypto.randomBytes(IV_BYTE_LENGTH);
    const cipher = crypto.createCipheriv('aes-256-gcm', keyMaterial, iv);
    cipher.setAAD(buildAadBuffer(context));

    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const encryptedValue = [
      ENVELOPE_VERSION,
      iv.toString('base64url'),
      authTag.toString('base64url'),
      ciphertext.toString('base64url'),
    ].join(':');

    return {
      encryptedValue,
      encryptionKeyId: activeKeyId,
    };
  }

  public decrypt(payload: EncryptedSecretPayload, context: SecretEncryptionContext): string {
    if (!this.isConfigured()) {
      throw new SecretEncryptionNotConfiguredError();
    }

    const keyMaterial = this.#keys.get(payload.encryptionKeyId);
    if (!keyMaterial || keyMaterial.length !== 32) {
      throw new SecretEncryptionKeyUnavailableError();
    }

    const parts = payload.encryptedValue.split(':');
    if (parts.length !== 4 || parts[0] !== ENVELOPE_VERSION) {
      throw new SecretDecryptionFailedError();
    }

    const [, ivPart, tagPart, cipherPart] = parts;
    if (!ivPart || !tagPart || cipherPart === undefined) {
      throw new SecretDecryptionFailedError();
    }

    const iv = Buffer.from(ivPart, 'base64url');
    const authTag = Buffer.from(tagPart, 'base64url');
    const ciphertext = Buffer.from(cipherPart, 'base64url');

    if (iv.length !== IV_BYTE_LENGTH || authTag.length !== AUTH_TAG_BYTE_LENGTH) {
      throw new SecretDecryptionFailedError();
    }

    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', keyMaterial, iv);
      decipher.setAuthTag(authTag);
      decipher.setAAD(buildAadBuffer(context));
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return decrypted.toString('utf8');
    } catch {
      throw new SecretDecryptionFailedError();
    }
  }

  public needsReencryption(encryptionKeyId: string): boolean {
    const activeKeyId = this.getActiveKeyId();
    return encryptionKeyId !== activeKeyId;
  }

  public toJSON(): { configured: boolean; activeKeyId: string | null; availableKeyIds: string[] } {
    return {
      configured: this.isConfigured(),
      activeKeyId: this.#activeKeyId,
      availableKeyIds: Array.from(this.#keys.keys()),
    };
  }
}

export function createSecretEncryptionService(
  keyRing: SecretEncryptionKeyRing = env.secretEncryption,
): SecretEncryptionProvider {
  return new SecretEncryptionService(keyRing);
}

export const secretEncryptionService = createSecretEncryptionService();
