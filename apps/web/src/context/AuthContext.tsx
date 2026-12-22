import type { AuthResponse, MessageResponse, RefreshResponse, UserDTO } from '@shipit/shared';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ApiClientError,
  apiDownloadBlob,
  apiRequest,
  type DownloadedBlobResult,
} from '../lib/api';
import { queryClient } from '../lib/queryClient';

interface AuthContextValue {
  user: UserDTO | null;
  accessToken: string | null;
  isInitializing: boolean;
  setAuthSession: (auth: AuthResponse) => void;
  logout: () => Promise<void>;
  authedRequest: <T>(
    path: string,
    options?: Omit<RequestInit, 'body'> & { body?: unknown },
  ) => Promise<T>;
  authedDownload: (path: string) => Promise<DownloadedBlobResult>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserDTO | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [isInitializing, setIsInitializing] = useState(true);

  const tokenRef = useRef<string | null>(null);
  const refreshPromiseRef = useRef<Promise<string | null> | null>(null);

  const applyToken = useCallback((token: string | null) => {
    tokenRef.current = token;
    setAccessToken(token);
  }, []);

  const refreshAccessToken = useCallback(async (): Promise<string | null> => {
    if (refreshPromiseRef.current) {
      return refreshPromiseRef.current;
    }

    const promise = (async () => {
      try {
        const refreshed = await apiRequest<RefreshResponse>('/auth/refresh', {
          method: 'POST',
        });
        applyToken(refreshed.accessToken);
        return refreshed.accessToken;
      } catch {
        applyToken(null);
        setUser(null);
        return null;
      } finally {
        refreshPromiseRef.current = null;
      }
    })();

    refreshPromiseRef.current = promise;
    return promise;
  }, [applyToken]);

  useEffect(() => {
    let cancelled = false;

    async function bootstrapSession() {
      try {
        const token = await refreshAccessToken();
        if (!token || cancelled) {
          return;
        }
        const profile = await apiRequest<UserDTO>('/auth/me', {
          accessToken: token,
        });
        if (!cancelled) {
          setUser(profile);
        }
      } catch {
        if (!cancelled) {
          applyToken(null);
          setUser(null);
        }
      } finally {
        if (!cancelled) {
          setIsInitializing(false);
        }
      }
    }

    void bootstrapSession();

    return () => {
      cancelled = true;
    };
  }, [applyToken, refreshAccessToken]);

  const setAuthSession = useCallback(
    (auth: AuthResponse) => {
      applyToken(auth.accessToken);
      setUser(auth.user);
      setIsInitializing(false);
    },
    [applyToken],
  );

  const logout = useCallback(async () => {
    try {
      await apiRequest<MessageResponse>('/auth/logout', { method: 'POST' });
    } finally {
      applyToken(null);
      setUser(null);
      queryClient.clear();
    }
  }, [applyToken]);

  const executeWithAuthRetry = useCallback(
    async <T,>(run: (token: string) => Promise<T>): Promise<T> => {
      let currentToken = tokenRef.current;
      if (!currentToken) {
        currentToken = await refreshAccessToken();
      }
      if (!currentToken) {
        throw new ApiClientError('Authentication required', 401, 'UNAUTHORIZED');
      }

      try {
        return await run(currentToken);
      } catch (error) {
        if (error instanceof ApiClientError && error.status === 401) {
          const nextToken = await refreshAccessToken();
          if (nextToken) {
            return run(nextToken);
          }
        }
        throw error;
      }
    },
    [refreshAccessToken],
  );

  const authedRequest = useCallback(
    async <T,>(
      path: string,
      options: Omit<RequestInit, 'body'> & { body?: unknown } = {},
    ): Promise<T> =>
      executeWithAuthRetry((token) =>
        apiRequest<T>(path, {
          ...options,
          accessToken: token,
        }),
      ),
    [executeWithAuthRetry],
  );

  const authedDownload = useCallback(
    (path: string): Promise<DownloadedBlobResult> =>
      executeWithAuthRetry((token) => apiDownloadBlob(path, { accessToken: token })),
    [executeWithAuthRetry],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      accessToken,
      isInitializing,
      setAuthSession,
      logout,
      authedRequest,
      authedDownload,
    }),
    [user, accessToken, isInitializing, setAuthSession, logout, authedRequest, authedDownload],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
