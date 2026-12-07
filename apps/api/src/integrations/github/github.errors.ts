import { AppError } from '../../utils/errors.js';

const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_TOKEN_PATTERN = /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
const GITHUB_TOKEN_PATTERN = /\b(?:gho|ghp|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}\b/g;

export function redactGitHubSecrets(input: string, secrets: readonly string[] = []): string {
  let sanitized = input
    .replace(PEM_PRIVATE_KEY_PATTERN, '[REDACTED_PRIVATE_KEY]')
    .replace(BEARER_TOKEN_PATTERN, 'Bearer [REDACTED]')
    .replace(GITHUB_TOKEN_PATTERN, '[REDACTED_GITHUB_TOKEN]');

  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }

  return sanitized;
}

export class GitHubIntegrationError extends AppError {
  constructor(message: string, statusCode: number, code: string) {
    super(redactGitHubSecrets(message), statusCode, code);
  }
}

export class GitHubConfigurationError extends GitHubIntegrationError {
  constructor(message = 'GitHub App configuration is invalid') {
    super(message, 500, 'GITHUB_CONFIGURATION_ERROR');
  }
}

export class GitHubNotConfiguredError extends GitHubIntegrationError {
  constructor(
    message = 'GitHub App integration is not configured in this environment',
  ) {
    super(message, 503, 'GITHUB_NOT_CONFIGURED');
  }
}

export class GitHubAuthenticationError extends GitHubIntegrationError {
  constructor(message = 'GitHub App authentication failed') {
    super(message, 502, 'GITHUB_AUTH_ERROR');
  }
}

export class GitHubOAuthStateError extends GitHubIntegrationError {
  constructor(
    message = 'GitHub OAuth state is missing, invalid, expired, or has already been used',
    code = 'INVALID_OR_EXPIRED_OAUTH_STATE',
  ) {
    super(message, 400, code);
  }
}

export class GitHubOAuthDeniedError extends GitHubIntegrationError {
  constructor(message = 'GitHub authorization was denied or cancelled') {
    super(message, 400, 'GITHUB_OAUTH_DENIED');
  }
}

export class GitHubOAuthExchangeError extends GitHubIntegrationError {
  constructor(
    message = 'Failed to exchange GitHub authorization code',
    secretsToRedact: readonly string[] = [],
  ) {
    super(redactGitHubSecrets(message, secretsToRedact), 502, 'GITHUB_OAUTH_EXCHANGE_FAILED');
  }
}

export class GitHubInstallationOwnershipError extends GitHubIntegrationError {
  constructor(
    message = 'Authenticated GitHub user does not own or have access to the specified installation',
    code = 'GITHUB_INSTALLATION_NOT_OWNED',
  ) {
    super(message, 403, code);
  }
}

export class GitHubInstallationConflictError extends GitHubIntegrationError {
  constructor(
    message = 'This GitHub installation is already connected to another ShipIt account',
    code = 'GITHUB_INSTALLATION_OWNERSHIP_CONFLICT',
  ) {
    super(message, 409, code);
  }
}

export class GitHubInstallationPersistenceError extends GitHubIntegrationError {
  constructor(
    message = 'Failed to persist verified GitHub installation',
    code = 'GITHUB_INSTALLATION_PERSISTENCE_FAILED',
  ) {
    super(message, 500, code);
  }
}

export class GitHubInstallationNotFoundError extends GitHubIntegrationError {
  constructor(
    message = 'GitHub installation not found',
    code = 'GITHUB_INSTALLATION_NOT_FOUND',
  ) {
    super(message, 404, code);
  }
}

export class GitHubInstallationUninstalledError extends GitHubIntegrationError {
  constructor(
    message = 'GitHub installation has already been uninstalled and cannot be locally disconnected',
    code = 'GITHUB_INSTALLATION_UNINSTALLED',
  ) {
    super(message, 409, code);
  }
}

export class GitHubWebhookSignatureError extends GitHubIntegrationError {
  constructor(
    message = 'Invalid GitHub webhook signature',
    code = 'INVALID_WEBHOOK_SIGNATURE',
  ) {
    super(message, 401, code);
  }
}

export class GitHubWebhookHeaderError extends GitHubIntegrationError {
  constructor(
    message = 'Missing or invalid GitHub webhook headers',
    code = 'INVALID_WEBHOOK_HEADERS',
  ) {
    super(message, 400, code);
  }
}

export class GitHubWebhookPayloadError extends GitHubIntegrationError {
  constructor(
    message = 'Malformed or invalid GitHub webhook payload',
    code = 'INVALID_WEBHOOK_PAYLOAD',
  ) {
    super(message, 400, code);
  }
}

export class GitHubWebhookAppMismatchError extends GitHubIntegrationError {
  constructor(
    message = 'GitHub webhook event does not belong to the configured ShipIt GitHub App',
    code = 'GITHUB_WEBHOOK_APP_MISMATCH',
  ) {
    super(message, 403, code);
  }
}

export class GitHubApiError extends GitHubIntegrationError {
  public readonly upstreamStatus: number;

  constructor(
    message: string,
    upstreamStatus: number,
    statusCode = 502,
    secretsToRedact: readonly string[] = [],
  ) {
    super(redactGitHubSecrets(message, secretsToRedact), statusCode, 'GITHUB_API_ERROR');
    this.upstreamStatus = upstreamStatus;
  }
}
