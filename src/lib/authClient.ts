import { useCallback, useSyncExternalStore } from 'react';
import { createAuthClient } from 'better-auth/client';
import { adminClient } from 'better-auth/client/plugins';
import { ACCOUNT_MANAGEMENT_ENABLED } from '../core/accessConfig.js';

export interface ClientAuthUser {
  id: string;
  name: string;
  email: string;
  role?: string | null;
  banned?: boolean | null;
  banReason?: string | null;
  emailVerified?: boolean;
  createdAt?: Date | string;
}

export interface ClientAuthSession {
  id: string;
  userId: string;
  token: string;
  expiresAt: Date | string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface ClientAuthSessionData {
  user: ClientAuthUser;
  session: ClientAuthSession;
}

interface SessionAtomSnapshot {
  data: ClientAuthSessionData | null;
  error: unknown;
  isPending: boolean;
  isRefetching: boolean;
  refetch: () => Promise<void>;
}

// In-memory Bearer token cache (never stored in localStorage/sessionStorage)
// Works alongside HttpOnly Partitioned cookies for maximum preview iframe compatibility.
let inMemoryAuthToken: string | null = null;

export function getInMemoryAuthToken(): string | null {
  return inMemoryAuthToken;
}

export function setInMemoryAuthToken(token: string | null): void {
  inMemoryAuthToken = token && token.trim() ? token.trim() : null;
}

export function clearInMemoryAuthToken(): void {
  inMemoryAuthToken = null;
}

export function buildClientAuthHeaders(extra?: HeadersInit): Record<string, string> {
  const headers: Record<string, string> = {};
  if (extra) {
    if (extra instanceof Headers) {
      extra.forEach((v, k) => {
        headers[k] = v;
      });
    } else if (Array.isArray(extra)) {
      extra.forEach(([k, v]) => {
        headers[k] = v;
      });
    } else {
      Object.assign(headers, extra);
    }
  }
  if (inMemoryAuthToken && !headers['Authorization'] && !headers['authorization']) {
    headers['Authorization'] = `Bearer ${inMemoryAuthToken}`;
  }
  return headers;
}

const resolvedBaseURL =
  typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin
    : 'http://localhost:3000';

export const authClient = createAuthClient({
  baseURL: resolvedBaseURL,
  basePath: '/api/auth',
  plugins: [adminClient()],
  fetchOptions: {
    credentials: 'include',
    auth: {
      type: 'Bearer',
      token: () => inMemoryAuthToken ?? undefined,
    },
    onResponse(context) {
      try {
        const tokenHeader = context.response.headers.get('set-auth-token');
        if (tokenHeader && tokenHeader.trim()) {
          setInMemoryAuthToken(tokenHeader);
        }
        if (context.response.status === 401) {
          clearInMemoryAuthToken();
        }
      } catch {}
    },
  },
});

const sessionAtom = authClient.$store.atoms.session as unknown as {
  get: () => SessionAtomSnapshot;
  listen: (listener: (value: SessionAtomSnapshot) => void) => () => void;
};

const disabledSessionSnapshot: SessionAtomSnapshot = {
  data: null,
  error: null,
  isPending: false,
  isRefetching: false,
  refetch: async () => {},
};
const noopSubscribe = () => () => {};
const getDisabledSnapshot = () => disabledSessionSnapshot;

export function useAuthSession(): {
  data: ClientAuthSessionData | null;
  isPending: boolean;
  refetch: () => Promise<void>;
} {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      ACCOUNT_MANAGEMENT_ENABLED ? sessionAtom.listen(() => onStoreChange()) : noopSubscribe(),
    []
  );
  const getSnapshot = useCallback(
    () => (ACCOUNT_MANAGEMENT_ENABLED ? sessionAtom.get() : getDisabledSnapshot()),
    []
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  return {
    data: snapshot?.data ?? null,
    isPending: ACCOUNT_MANAGEMENT_ENABLED ? Boolean(snapshot?.isPending) : false,
    refetch: snapshot?.refetch ?? (async () => {}),
  };
}

export async function listActiveSessions(): Promise<{
  data: ClientAuthSession[] | null;
  error: { message?: string } | null;
}> {
  const fn = authClient.listSessions as unknown as () => Promise<{
    data: ClientAuthSession[] | null;
    error: { message?: string } | null;
  }>;
  return fn();
}

export async function revokeOtherActiveSessions(): Promise<{
  data: unknown;
  error: { message?: string } | null;
}> {
  const fn = authClient.revokeOtherSessions as unknown as () => Promise<{
    data: unknown;
    error: { message?: string } | null;
  }>;
  return fn();
}

export async function signOutCleanly(): Promise<void> {
  try {
    await authClient.signOut({});
  } finally {
    clearInMemoryAuthToken();
  }
}
