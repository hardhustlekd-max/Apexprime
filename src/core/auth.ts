import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { betterAuth } from 'better-auth';
import { admin, bearer } from 'better-auth/plugins';
import { getMigrations } from 'better-auth/db/migration';
import { fromNodeHeaders } from 'better-auth/node';
import type { NextFunction, Request, Response } from 'express';
import {
  authDb,
  checkpointAuthDb,
  deleteUserPreferences,
  findUserByEmailCaseInsensitive,
  promoteUserToAdminIfBootstrap,
  upsertVerificationCodeForIdentifier,
} from './authDb.js';
import { ensurePersistentDataDirExists, PERSISTENT_DATA_DIR } from './dataDir.js';
import { isSqliteEnabled, getSqliteDb } from './sqliteClient.js';

export const UNIVERSAL_EMAIL_VERIFICATION_CODE = '654321';

function resolveAuthSecret(): string {
  const envSecret = process.env.BETTER_AUTH_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) {
    return envSecret;
  }

  const dataDir = ensurePersistentDataDirExists() || PERSISTENT_DATA_DIR;
  const secretFile = path.join(dataDir, '.better-auth-secret');
  try {
    if (fs.existsSync(secretFile)) {
      const saved = fs.readFileSync(secretFile, 'utf8').trim();
      if (saved.length >= 32) {
        return saved;
      }
    }
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretFile, generated, { mode: 0o600 });
    return generated;
  } catch {
    return crypto.randomBytes(32).toString('hex');
  }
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
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 128,
    autoSignIn: true,
    sendResetPassword: async ({ user }) => {
      if (user?.email) {
        upsertVerificationCodeForIdentifier(
          `reset-code:${user.email.toLowerCase()}`,
          UNIVERSAL_EMAIL_VERIFICATION_CODE
        );
      }
    },
    sendVerificationEmail: async ({ user }) => {
      if (user?.email) {
        upsertVerificationCodeForIdentifier(
          `verify-email:${user.email.toLowerCase()}`,
          UNIVERSAL_EMAIL_VERIFICATION_CODE
        );
      }
    },
  },
  user: {
    deleteUser: {
      enabled: true,
      beforeDelete: async (user) => {
        deleteUserPreferences(user.id);
        if (isSqliteEnabled()) {
          try {
            const db = getSqliteDb();
            db.prepare('DELETE FROM bets WHERE user_id = ?').run(user.id);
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
      const protoHeader = request.headers.get('x-forwarded-proto') || 'https';
      if (hostHeader) {
        origins.add(`${protoHeader}://${hostHeader}`);
        origins.add(`https://${hostHeader}`);
        origins.add(`http://${hostHeader}`);
      }
      if (originHeader && hostHeader) {
        try {
          const parsedOrigin = new URL(originHeader);
          if (parsedOrigin.host === hostHeader) {
            origins.add(parsedOrigin.origin);
          }
        } catch {}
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
        after: async (user) => {
          const promoted = promoteUserToAdminIfBootstrap(user.id);
          if (promoted && isSqliteEnabled()) {
            try {
              const db = getSqliteDb();
              db.prepare('UPDATE bets SET user_id = ? WHERE user_id IS NULL OR user_id = ?').run(user.id, '');
            } catch (err: any) {
              console.warn('[Auth] Legacy bets claim notice:', err?.message);
            }
          }
          checkpointAuthDb();
        },
      },
      delete: {
        after: async () => {
          checkpointAuthDb();
        },
      },
    },
    account: {
      create: {
        after: async () => {
          checkpointAuthDb();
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

export async function resetAccountPasswordWithUniversalCode(params: {
  email: string;
  code: string;
  newPassword: string;
}): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  await ensureAuthSchemaReady();

  const cleanEmail = params.email.trim().toLowerCase();
  const cleanCode = params.code.trim();
  const newPassword = params.newPassword;

  if (!cleanEmail || !cleanEmail.includes('@')) {
    return { ok: false, status: 400, error: 'Enter a valid email address.' };
  }
  if (cleanCode !== UNIVERSAL_EMAIL_VERIFICATION_CODE) {
    return { ok: false, status: 400, error: 'Invalid verification code.' };
  }
  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    return { ok: false, status: 400, error: 'Password must be at least 8 characters.' };
  }
  if (newPassword.length > 128) {
    return { ok: false, status: 400, error: 'Password must not exceed 128 characters.' };
  }

  const ctx = await auth.$context;
  const found = await ctx.internalAdapter.findUserByEmail(cleanEmail);
  const fallbackUser = found?.user ?? findUserByEmailCaseInsensitive(cleanEmail);

  if (!fallbackUser?.id) {
    return { ok: false, status: 404, error: 'No account found with that email address.' };
  }

  const hashedPassword = await ctx.password.hash(newPassword);
  const credentialAccount = await ctx.internalAdapter.findCredentialAccount(fallbackUser.id);

  if (credentialAccount) {
    await ctx.internalAdapter.updatePassword(fallbackUser.id, hashedPassword);
  } else {
    await ctx.internalAdapter.createAccount({
      userId: fallbackUser.id,
      accountId: fallbackUser.id,
      providerId: 'credential',
      password: hashedPassword,
    });
  }

  const now = new Date().toISOString();
  authDb
    .prepare('UPDATE "user" SET emailVerified = 1, updatedAt = ? WHERE id = ?')
    .run(now, fallbackUser.id);
  authDb
    .prepare('DELETE FROM verification WHERE identifier = ?')
    .run(`reset-code:${cleanEmail}`);

  await ctx.internalAdapter.deleteUserSessions(fallbackUser.id);
  checkpointAuthDb();

  return { ok: true };
}

export async function registerAccountWithUniversalCode(params: {
  name: string;
  email: string;
  password: string;
  code: string;
  headers?: Request['headers'];
}): Promise<
  | {
      ok: true;
      user: AuthUser;
      token: string | null;
      setCookies: string[];
    }
  | { ok: false; status: number; error: string }
> {
  await ensureAuthSchemaReady();

  const cleanName = params.name.trim();
  const cleanEmail = params.email.trim().toLowerCase();
  const cleanCode = params.code.trim();
  const password = params.password;

  if (cleanName.length < 2) {
    return { ok: false, status: 400, error: 'Enter your name (at least 2 characters).' };
  }
  if (!cleanEmail || !cleanEmail.includes('@')) {
    return { ok: false, status: 400, error: 'Enter a valid email address.' };
  }
  if (cleanCode !== UNIVERSAL_EMAIL_VERIFICATION_CODE) {
    return { ok: false, status: 400, error: 'Invalid verification code.' };
  }
  if (typeof password !== 'string' || password.length < 8) {
    return { ok: false, status: 400, error: 'Password must be at least 8 characters.' };
  }
  if (password.length > 128) {
    return { ok: false, status: 400, error: 'Password must not exceed 128 characters.' };
  }

  const existing = findUserByEmailCaseInsensitive(cleanEmail);
  if (existing?.id) {
    return { ok: false, status: 409, error: 'An account with this email already exists.' };
  }

  const authResponse = await auth.api.signUpEmail({
    body: {
      name: cleanName,
      email: cleanEmail,
      password,
    },
    headers: params.headers ? fromNodeHeaders(params.headers) : undefined,
    asResponse: true,
  });

  const payload = (await authResponse.json().catch(() => ({}))) as {
    user?: AuthUser;
    token?: string | null;
    message?: string;
    error?: string;
  };

  if (!authResponse.ok || !payload?.user?.id) {
    return {
      ok: false,
      status: authResponse.status || 400,
      error: payload?.message || payload?.error || 'Unable to create account.',
    };
  }

  const now = new Date().toISOString();
  authDb
    .prepare('UPDATE "user" SET emailVerified = 1, updatedAt = ? WHERE id = ?')
    .run(now, payload.user.id);
  authDb
    .prepare('DELETE FROM verification WHERE identifier = ?')
    .run(`verify-email:${cleanEmail}`);
  checkpointAuthDb();

  const persistedUser = authDb
    .prepare('SELECT id, email, name, image, role, banned, emailVerified, createdAt, updatedAt FROM "user" WHERE id = ?')
    .get(payload.user.id) as (Omit<AuthUser, 'emailVerified'> & { emailVerified?: number | boolean }) | undefined;

  const headersWithGetSetCookie = authResponse.headers as Headers & {
    getSetCookie?: () => string[];
  };
  const setCookies =
    typeof headersWithGetSetCookie.getSetCookie === 'function'
      ? headersWithGetSetCookie.getSetCookie()
      : [];

  return {
    ok: true,
    user: persistedUser
      ? {
          ...persistedUser,
          emailVerified: Boolean(persistedUser.emailVerified),
        }
      : {
          ...payload.user,
          emailVerified: true,
        },
    token: payload.token ?? null,
    setCookies,
  };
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
