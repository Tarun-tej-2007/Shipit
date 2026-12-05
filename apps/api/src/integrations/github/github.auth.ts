import jwt from 'jsonwebtoken';
import { GitHubAuthenticationError, GitHubNotConfiguredError } from './github.errors.js';
import type {
  GitHubAppAuthProvider,
  GitHubAppConfig,
  GitHubAppJwt,
  GitHubAppMetadata,
} from './github.types.js';

const CLOCK_SKEW_SECONDS = 60;
const APP_JWT_TTL_SECONDS = 9 * 60; // 9 minutes (GitHub allows up to 10 minutes)

export class GitHubAppAuthService implements GitHubAppAuthProvider {
  readonly #config: GitHubAppConfig | null;

  constructor(config: GitHubAppConfig | null) {
    this.#config = config;
  }

  public isConfigured(): boolean {
    return this.#config !== null;
  }

  public getAppMetadata(): GitHubAppMetadata {
    if (!this.#config) {
      throw new GitHubNotConfiguredError();
    }

    return {
      appId: this.#config.appId,
      appName: this.#config.appName,
      clientId: this.#config.clientId,
      callbackUrl: this.#config.callbackUrl,
    };
  }

  public createAppJwt(now = new Date()): GitHubAppJwt {
    if (!this.#config) {
      throw new GitHubNotConfiguredError();
    }

    const nowSeconds = Math.floor(now.getTime() / 1000);
    const iat = nowSeconds - CLOCK_SKEW_SECONDS;
    const exp = nowSeconds + APP_JWT_TTL_SECONDS;

    try {
      const token = jwt.sign(
        {
          iat,
          exp,
          iss: String(this.#config.appId),
        },
        this.#config.privateKey,
        {
          algorithm: 'RS256',
          noTimestamp: true,
        },
      );

      return {
        token,
        issuedAt: new Date(iat * 1000),
        expiresAt: new Date(exp * 1000),
      };
    } catch {
      throw new GitHubAuthenticationError(
        'Failed to sign GitHub App JWT with configured private key',
      );
    }
  }

  public toJSON(): { configured: boolean; appName: string | null } {
    return {
      configured: this.#config !== null,
      appName: this.#config?.appName ?? null,
    };
  }
}
