import crypto from 'crypto';
import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { admin, bearer } from 'better-auth/plugins';
import { getMigrations } from 'better-auth/db/migration';
import { fromNodeHeaders } from 'better-auth/node';
import type { NextFunction, Request, Response } from 'express';
import {
  ACCOUNT_MANAGEMENT_ENABLED,
  PUBLIC_ACCESS_MODE,
  PUBLIC_WORKSPACE_USER,
} from './accessConfig.js';
import {
  authDb,
  consumeEmailVerificationCode,
  deleteUserPreferences,
  isEmailVerifiedForRegistration,
  promoteUserToAdminIfBootstrap,
} from './authDb.js';
import { isSqliteEnabled, getSqliteDb } from './sqliteClient.js';

function resolveAuthSecret(): string {
  const envSecret = process.env.BETTER_AUTH_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) {
    return envSecret;
  }
  return crypto.randomBytes(32).toString('hex');
}

const RESOLVED_AUTH_SECRET = resolveAuthSecret();

function parseHostFromUrl(urlStr?: string): string | null {
  if (!urlStr) return null;
  try {
    return new URL(urlStr).host;
  } catch {
    return null;
  }
}

const extraAllowedHosts = [
  parseHostFromUrl(process.env.BETTER_AUTH_URL),
  parseHostFromUrl(process.env.APP_URL),
  parseHostFromUrl(process.env.PUBLIC_URL),
  process.env.RAILWAY_PUBLIC_DOMAIN,
].filter((h): h is string => Boolean(h && h.trim()));

export const auth = betterAuth({
  appName: 'Apex predictions',
  secret: RESOLVED_AUTH_SECRET,
  basePath: '/api/auth',
  baseURL: {
    allowedHosts: [
      'localhost:*',
      '127.0.0.1:*',
      '0.0.0.0:*',
      '*.run.app',
      '*.up.railway.app',
      '*.railway.app',
      ...extraAllowedHosts,
    ],
    fallback: process.env.BETTER_AUTH_URL || 'http://localhost:3000',
    protocol: 'auto',
  },
  database: authDb,
  telemetry: {
    enabled: false,
  },
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 128,
    autoSignIn: true,
  },
  user: {
    deleteUser: {
      enabled: true,
      beforeDelete: async (user) => {
        deleteUserPreferences(user.id);
        if (isSqliteEnabled()) {
          try {
            const db = getSqliteDb();
            const nowMs = Date.now();
            db.prepare('UPDATE bets SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL').run(
              nowMs,
              nowMs,
              user.id
            );
          } catch (err: any) {
            console.warn('[Auth] Non-fatal cleanup of user bets during account deletion:', err?.message);
          }
        }
      },
    },
  },
  session: {
    expiresIn: 60 * 60 * 24 * 14, // 14 days
    updateAge: 60 * 60 * 24, // refresh daily
    cookieCache: {
      enabled: false,
    },
  },
  trustedOrigins: async (request) => {
    const origins = new Set<string>([
      'http://localhost:3000',
      'http://127.0.0.1:3000',
    ]);
    for (const envUrl of [process.env.BETTER_AUTH_URL, process.env.APP_URL, process.env.PUBLIC_URL]) {
      if (envUrl) {
        try {
          origins.add(new URL(envUrl).origin);
        } catch {}
      }
    }
    if (process.env.RAILWAY_PUBLIC_DOMAIN) {
      origins.add(`https://${process.env.RAILWAY_PUBLIC_DOMAIN}`);
    }
    if (request) {
      const originHeader = request.headers.get('origin');
      const hostHeader = request.headers.get('x-forwarded-host') || request.headers.get('host');
      const protoHeader = request.headers.get('x-forwarded-proto') === 'http' ? 'http' : 'https';
      const isAllowedHost = (h: string): boolean => {
        const bare = h.split(':')[0].toLowerCase().trim();
        if (!bare) return false;
        if (bare === 'localhost' || bare === '127.0.0.1' || bare === '0.0.0.0') return true;
        if (bare.endsWith('.run.app') || bare.endsWith('.up.railway.app') || bare.endsWith('.railway.app')) return true;
        return extraAllowedHosts.some((allowed) => allowed.toLowerCase() === h.toLowerCase() || allowed.split(':')[0].toLowerCase() === bare);
      };
      if (hostHeader && isAllowedHost(hostHeader)) {
        origins.add(`${protoHeader}://${hostHeader}`);
        if (originHeader) {
          try {
            const parsedOrigin = new URL(originHeader);
            if (parsedOrigin.host.toLowerCase() === hostHeader.toLowerCase()) {
              origins.add(parsedOrigin.origin);
            }
          } catch {}
        }
      }
    }
    return Array.from(origins);
  },
  advanced: {
    trustedProxyHeaders: true,
    defaultCookieAttributes: {
      httpOnly: true,
      path: '/',
      secure: true,
      sameSite: 'none',
      partitioned: true,
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user, ctx) => {
          const requestPath = String((ctx as any)?.path || '');
          const isSignUpRequest = requestPath.includes('sign-up');
          if (isSignUpRequest && !user.emailVerified) {
            if (!isEmailVerifiedForRegistration(user.email)) {
              throw new APIError('BAD_REQUEST', {
                message: 'Verify your email with the 6-digit verification code before creating your account.',
              });
            }
            return {
              data: {
                ...user,
                emailVerified: true,
              },
            };
          }
          return { data: user };
        },
        after: async (user) => {
          consumeEmailVerificationCode(user.email);
          const promoted = promoteUserToAdminIfBootstrap(user.id);
          if (promoted && isSqliteEnabled()) {
            try {
              const db = getSqliteDb();
              db.prepare('UPDATE bets SET user_id = ? WHERE user_id IS NULL OR user_id = ?').run(user.id, '');
            } catch (err: any) {
              console.warn('[Auth] Legacy bets claim notice:', err?.message);
            }
          }
        },
      },
    },
  },
  plugins: [
    admin({
      defaultRole: 'user',
      adminRoles: ['admin'],
    }),
    bearer(),
  ],
});

let migrationsPromise: Promise<void> | null = null;

export async function ensureAuthSchemaReady(): Promise<void> {
  if (!migrationsPromise) {
    migrationsPromise = (async () => {
      const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(auth.options);
      if (toBeCreated.length > 0 || toBeAdded.length > 0) {
        await runMigrations();
        console.log(
          `[AuthDB] Applied Better Auth migrations (created=${toBeCreated.length}, altered=${toBeAdded.length}).`
        );
      }
    })().catch((err) => {
      migrationsPromise = null;
      throw err;
    });
  }
  return migrationsPromise;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  image?: string | null;
  role?: string | null;
  banned?: boolean | null;
  banReason?: string | null;
  banExpires?: Date | string | null;
  emailVerified?: boolean;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export interface AuthSessionData {
  user: AuthUser;
  session: {
    id: string;
    userId: string;
    token: string;
    expiresAt: Date | string;
    ipAddress?: string | null;
    userAgent?: string | null;
  };
}

export interface AuthenticatedRequest extends Request {
  authUser?: AuthUser;
  authSession?: AuthSessionData['session'];
}

export async function getOptionalSession(req: Request): Promise<AuthSessionData | null> {
  if (PUBLIC_ACCESS_MODE || !ACCOUNT_MANAGEMENT_ENABLED) {
    return null;
  }
  try {
    await ensureAuthSchemaReady();
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });
    if (!session || !session.user) return null;
    return session as AuthSessionData;
  } catch {
    return null;
  }
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (PUBLIC_ACCESS_MODE || !ACCOUNT_MANAGEMENT_ENABLED) {
    req.authUser = { ...PUBLIC_WORKSPACE_USER };
    req.authSession = undefined;
    next();
    return;
  }
  try {
    const sessionData = await getOptionalSession(req);
    if (!sessionData || !sessionData.user) {
      res.status(401).json({
        success: false,
        authRequired: true,
        error: 'Authentication required. Please sign in to access predictions and account features.',
      });
      return;
    }

    if (sessionData.user.banned) {
      res.status(403).json({
        success: false,
        banned: true,
        error: sessionData.user.banReason
          ? `Account suspended: ${sessionData.user.banReason}`
          : 'This account has been suspended.',
      });
      return;
    }

    req.authUser = sessionData.user;
    req.authSession = sessionData.session;
    next();
  } catch (err: any) {
    res.status(401).json({
      success: false,
      authRequired: true,
      error: err?.message || 'Unable to verify authentication session.',
    });
  }
}

export async function requireAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (PUBLIC_ACCESS_MODE || !ACCOUNT_MANAGEMENT_ENABLED) {
    req.authUser = { ...PUBLIC_WORKSPACE_USER };
    req.authSession = undefined;
    next();
    return;
  }
  await requireAuth(req, res, () => {
    const role = String(req.authUser?.role || 'user').toLowerCase();
    if (role !== 'admin') {
      res.status(403).json({
        success: false,
        adminRequired: true,
        error: 'Administrator privileges are required for this action.',
      });
      return;
    }
    next();
  });
}
