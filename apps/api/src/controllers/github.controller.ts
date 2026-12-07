import {
  type ApiSuccessResponse,
  type GitHubInstallationDTO,
  type GitHubInstallInitiationDTO,
  type GitHubStatusDTO,
  type GitHubVerifiedConnectionDTO,
  type GitHubWebhookAckDTO,
  type ListInstallationRepositoriesQuery,
  type PaginatedGitHubRepositoriesResponse,
  githubNumericIdStringSchema,
} from '@shipit/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import {
  type GitHubCallbackInput,
  type GitHubInstallationService,
  GitHubNotConfiguredError,
  type GitHubRepositoryDiscoveryProvider,
  type GitHubWebhookService,
  GitHubWebhookHeaderError,
  GitHubWebhookSignatureError,
} from '../integrations/github/index.js';
import { AppError, BadRequestError, UnauthorizedError } from '../utils/errors.js';

const DISALLOWED_PARAMS = [
  'redirect',
  'redirect_to',
  'redirect_uri',
  'redirectUrl',
  'next',
  'return_to',
  'returnTo',
  'callback_url',
  'userId',
  'user_id',
] as const;

const strictEmptyObjectSchema = z.object({}).strict();

const callbackDeniedQuerySchema = z.object({
  error: z.string().trim().min(1).max(100),
  state: z.string().trim().min(1).max(512).optional(),
});

const callbackAuthorizedQuerySchema = z.object({
  code: z.string().trim().min(1, 'Authorization code is required').max(512),
  state: z.string().trim().min(32, 'Invalid OAuth state').max(512),
  installation_id: githubNumericIdStringSchema.transform((value) => BigInt(value)),
  setup_action: z.string().trim().min(1).max(64).optional(),
});

function assertNoDisallowedParams(req: Request): void {
  const queryRecord = req.query as Record<string, unknown>;
  for (const key of DISALLOWED_PARAMS) {
    if (Object.prototype.hasOwnProperty.call(queryRecord, key)) {
      throw new BadRequestError(
        `Query parameter '${key}' is not permitted on this endpoint`,
        'INVALID_REDIRECT_PARAMETER',
      );
    }
  }
}

function getAuthUserId(req: Request): string {
  if (!req.auth) {
    throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
  }
  return req.auth.userId;
}

function prefersHtmlRedirect(req: Request): boolean {
  const accept = req.header('accept') ?? '';
  return accept.includes('text/html') && !accept.includes('application/json');
}

function buildFrontendSettingsUrl(params: Record<string, string>): string {
  const baseOrigin = env.corsOrigins[0];
  if (!baseOrigin) {
    throw new Error('Primary frontend origin is not configured');
  }

  const target = new URL('/settings', baseOrigin);
  for (const [key, value] of Object.entries(params)) {
    target.searchParams.set(key, value);
  }
  return target.toString();
}

function parseGitHubInstallationParam(req: Request): bigint {
  const rawInstallationId = req.params.installationId;
  if (!rawInstallationId) {
    throw new BadRequestError('GitHub installation ID is required', 'VALIDATION_ERROR');
  }
  return BigInt(rawInstallationId);
}

function getSingleWebhookHeader(
  req: Request,
  headerName: string,
  onDuplicate: () => Error,
): string | undefined {
  const target = headerName.toLowerCase();
  let matchedValue: string | undefined;
  let matchCount = 0;

  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    const rawName = req.rawHeaders[i];
    if (rawName && rawName.toLowerCase() === target) {
      matchCount += 1;
      matchedValue = req.rawHeaders[i + 1];
    }
  }

  if (matchCount > 1) {
    throw onDuplicate();
  }

  return matchedValue ?? req.header(headerName);
}

export function createGitHubController(
  installationService: GitHubInstallationService,
  webhookService?: GitHubWebhookService,
  repositoryDiscoveryService?: GitHubRepositoryDiscoveryProvider,
) {
  return {
    getStatus: (req: Request, res: Response): void => {
      const status = installationService.getStatus();
      const payload: ApiSuccessResponse<GitHubStatusDTO> = {
        data: status,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    initiateInstallRedirect: async (req: Request, res: Response): Promise<void> => {
      assertNoDisallowedParams(req);
      const userId = getAuthUserId(req);
      const result = await installationService.initiateInstallation(userId);
      res.redirect(302, result.redirectUrl);
    },

    initiateInstallJson: async (req: Request, res: Response): Promise<void> => {
      assertNoDisallowedParams(req);
      const bodyResult = strictEmptyObjectSchema.safeParse(req.body ?? {});
      if (!bodyResult.success) {
        throw new BadRequestError(
          'Request body parameters are not accepted on installation initiation',
          'VALIDATION_ERROR',
        );
      }

      const userId = getAuthUserId(req);
      const result = await installationService.initiateInstallation(userId);

      const payload: ApiSuccessResponse<GitHubInstallInitiationDTO> = {
        data: result,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    handleCallback: async (req: Request, res: Response): Promise<void> => {
      const isHtmlClient = prefersHtmlRedirect(req);

      try {
        assertNoDisallowedParams(req);

        const queryRecord = req.query as Record<string, unknown>;
        let callbackInput: GitHubCallbackInput;

        if (typeof queryRecord.error === 'string' && queryRecord.error.trim().length > 0) {
          const denied = callbackDeniedQuerySchema.parse(queryRecord);
          callbackInput = {
            outcome: 'denied',
            error: denied.error,
            state: denied.state,
          };
        } else {
          const authorized = callbackAuthorizedQuerySchema.parse(queryRecord);
          callbackInput = {
            outcome: 'authorized',
            code: authorized.code,
            state: authorized.state,
            installationId: authorized.installation_id,
            setupAction: authorized.setup_action,
          };
        }

        const verified = await installationService.handleOAuthCallback(callbackInput);

        if (isHtmlClient) {
          const redirectTarget = buildFrontendSettingsUrl({
            github: 'connected',
            installation_id: String(verified.installation.id),
            github_login: verified.githubUser.login,
            account_login: verified.installation.accountLogin,
          });
          res.redirect(302, redirectTarget);
          return;
        }

        const payload: ApiSuccessResponse<GitHubVerifiedConnectionDTO> = {
          data: verified,
          requestId: req.requestId,
        };
        res.status(200).json(payload);
      } catch (error) {
        if (isHtmlClient) {
          const errorCode =
            error instanceof AppError
              ? error.code
              : error instanceof z.ZodError
                ? 'VALIDATION_ERROR'
                : 'GITHUB_CALLBACK_FAILED';

          const redirectTarget = buildFrontendSettingsUrl({
            github: 'error',
            code: errorCode,
          });
          res.redirect(302, redirectTarget);
          return;
        }

        throw error;
      }
    },

    listInstallations: async (req: Request, res: Response): Promise<void> => {
      const userId = getAuthUserId(req);
      const installations = await installationService.listInstallationsForUser(userId);

      const payload: ApiSuccessResponse<GitHubInstallationDTO[]> = {
        data: installations,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    getInstallation: async (req: Request, res: Response): Promise<void> => {
      const userId = getAuthUserId(req);
      const installationId = parseGitHubInstallationParam(req);
      const installation = await installationService.getInstallationForUser(
        userId,
        installationId,
      );

      const payload: ApiSuccessResponse<GitHubInstallationDTO> = {
        data: installation,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    disconnectInstallation: async (req: Request, res: Response): Promise<void> => {
      const userId = getAuthUserId(req);
      const installationId = parseGitHubInstallationParam(req);
      const installation = await installationService.disconnectInstallationForUser(
        userId,
        installationId,
      );

      const payload: ApiSuccessResponse<GitHubInstallationDTO> = {
        data: installation,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    handleWebhook: async (req: Request, res: Response): Promise<void> => {
      if (!webhookService) {
        throw new GitHubNotConfiguredError('GitHub webhook service is not configured');
      }

      const signature256 = getSingleWebhookHeader(
        req,
        'x-hub-signature-256',
        () => new GitHubWebhookSignatureError(),
      );
      const event = getSingleWebhookHeader(
        req,
        'x-github-event',
        () => new GitHubWebhookHeaderError('Duplicate X-GitHub-Event header is not permitted'),
      );
      const deliveryId = getSingleWebhookHeader(
        req,
        'x-github-delivery',
        () => new GitHubWebhookHeaderError('Duplicate X-GitHub-Delivery header is not permitted'),
      );

      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const ack = await webhookService.handleWebhook({
        rawBody,
        signature256,
        event,
        deliveryId,
      });

      const payload: ApiSuccessResponse<GitHubWebhookAckDTO> = {
        data: ack,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    listInstallationRepositories: async (req: Request, res: Response): Promise<void> => {
      if (!repositoryDiscoveryService) {
        throw new GitHubNotConfiguredError(
          'GitHub repository discovery service is not configured',
        );
      }

      const userId = getAuthUserId(req);
      const installationId = parseGitHubInstallationParam(req);
      const query = req.query as unknown as ListInstallationRepositoriesQuery;

      const result = await repositoryDiscoveryService.listInstallationRepositories(
        userId,
        installationId,
        query,
      );

      const payload: ApiSuccessResponse<PaginatedGitHubRepositoriesResponse> = {
        data: result,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },
  };
}
