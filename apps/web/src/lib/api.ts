import type { ApiErrorResponse, ApiSuccessResponse } from '@shipit/shared';

const API_BASE_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? '/api/v1';

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: ApiErrorResponse['error']['details'];

  constructor(
    message: string,
    status: number,
    code: string,
    details?: ApiErrorResponse['error']['details'],
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  accessToken?: string;
}

async function throwApiErrorFromResponse(response: Response): Promise<never> {
  const isJson = response.headers.get('content-type')?.includes('application/json');
  const parsed: unknown = isJson ? await response.json().catch(() => null) : null;
  const errorPayload = parsed as ApiErrorResponse | null;
  throw new ApiClientError(
    errorPayload?.error?.message ?? `Request failed with status ${response.status}`,
    response.status,
    errorPayload?.error?.code ?? 'REQUEST_FAILED',
    errorPayload?.error?.details,
  );
}

function parseSafeAttachmentFilename(contentDisposition: string | null): string {
  if (!contentDisposition) {
    return 'shipit-artifact.tar.gz';
  }
  const match = /filename="?([A-Za-z0-9._-]+)"?/i.exec(contentDisposition);
  return match?.[1] ?? 'shipit-artifact.tar.gz';
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { body, accessToken, headers, ...rest } = options;

  const requestHeaders = new Headers(headers);
  if (body !== undefined && !requestHeaders.has('Content-Type')) {
    requestHeaders.set('Content-Type', 'application/json');
  }
  if (accessToken) {
    requestHeaders.set('Authorization', `Bearer ${accessToken}`);
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...rest,
    credentials: 'include',
    headers: requestHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) {
    await throwApiErrorFromResponse(response);
  }

  const isJson = response.headers.get('content-type')?.includes('application/json');
  const parsed: unknown = isJson ? await response.json() : null;
  const successPayload = parsed as ApiSuccessResponse<T>;
  return successPayload.data;
}

export interface DownloadedBlobResult {
  blob: Blob;
  filename: string;
  contentType: string;
}

export async function apiDownloadBlob(
  path: string,
  options: { accessToken?: string } = {},
): Promise<DownloadedBlobResult> {
  const requestHeaders = new Headers();
  if (options.accessToken) {
    requestHeaders.set('Authorization', `Bearer ${options.accessToken}`);
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: 'GET',
    credentials: 'include',
    headers: requestHeaders,
  });

  if (!response.ok) {
    await throwApiErrorFromResponse(response);
  }

  const blob = await response.blob();
  return {
    blob,
    filename: parseSafeAttachmentFilename(response.headers.get('content-disposition')),
    contentType: response.headers.get('content-type') ?? 'application/gzip',
  };
}
