import { Router } from 'express';
import { ACCOUNT_MANAGEMENT_ENABLED } from '../core/accessConfig.js';
import { AuthenticatedRequest, ensureAuthSchemaReady, requireAuth } from '../core/auth.js';
import {
  countUsers,
  createOrReplaceEmailVerificationCode,
  getUserPreferences,
  hasAnyAdminUser,
  saveUserPreferences,
  userEmailExists,
  verifyEmailVerificationCode,
} from '../core/authDb.js';
import { FavoriteLeagueEntry } from '../core/types.js';

export const accountRouter = Router();

const verificationRateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(key: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  if (verificationRateBuckets.size > 2000) {
    for (const [k, v] of verificationRateBuckets) {
      if (now >= v.resetAt) verificationRateBuckets.delete(k);
    }
  }
  const existing = verificationRateBuckets.get(key);
  if (!existing || now >= existing.resetAt) {
    verificationRateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (existing.count >= maxRequests) {
    return false;
  }
  existing.count += 1;
  return true;
}

accountRouter.get('/bootstrap-status', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  if (!ACCOUNT_MANAGEMENT_ENABLED) {
    return res.json({
      success: true,
      accountManagementDisabled: true,
      needsAdminBootstrap: false,
      totalUsers: 0,
    });
  }
  try {
    await ensureAuthSchemaReady();
    const hasAdmin = hasAnyAdminUser();
    const totalUsers = countUsers();
    res.json({
      success: true,
      needsAdminBootstrap: !hasAdmin,
      totalUsers,
    });
  } catch (err: any) {
    console.error('[AccountRouter] bootstrap-status failed:', err?.message || err);
    res.status(500).json({
      success: false,
      error: 'Failed to inspect account bootstrap status',
    });
  }
});

accountRouter.post('/verification/request', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  if (!ACCOUNT_MANAGEMENT_ENABLED) {
    return res.status(403).json({
      success: false,
      accountManagementDisabled: true,
      error: 'Account management is currently disabled.',
    });
  }
  try {
    await ensureAuthSchemaReady();
    const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!rawEmail || !rawEmail.includes('@')) {
      return res.status(400).json({
        success: false,
        error: 'Enter a valid email address.',
      });
    }
    if (userEmailExists(rawEmail)) {
      return res.status(409).json({
        success: false,
        error: 'An account with this email already exists.',
      });
    }

    if (!checkRateLimit(`req:${req.ip || 'unknown'}:${rawEmail}`, 5, 15 * 60 * 1000)) {
      return res.status(429).json({
        success: false,
        error: 'Too many verification requests. Please wait before trying again.',
      });
    }

    const issued = createOrReplaceEmailVerificationCode(rawEmail);
    return res.json({
      success: true,
      email: issued.email,
      expiresAt: issued.expiresAt,
      expiresInMinutes: 15,
      message: 'Verification code issued. Enter your 6-digit code to verify your email.',
    });
  } catch (err: any) {
    console.error('[AccountRouter] verification/request failed:', err?.message || err);
    return res.status(500).json({
      success: false,
      error: 'Failed to issue verification code',
    });
  }
});

accountRouter.post('/verification/verify', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  if (!ACCOUNT_MANAGEMENT_ENABLED) {
    return res.status(403).json({
      success: false,
      accountManagementDisabled: true,
      verified: false,
      error: 'Account management is currently disabled.',
    });
  }
  try {
    await ensureAuthSchemaReady();
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!checkRateLimit(`ver:${req.ip || 'unknown'}:${email}`, 8, 15 * 60 * 1000)) {
      return res.status(429).json({
        success: false,
        verified: false,
        error: 'Too many verification attempts. Please wait before trying again.',
      });
    }
    const result = verifyEmailVerificationCode(email, code);
    if (!result.valid) {
      return res.status(400).json({
        success: false,
        verified: false,
        error: result.reason || 'Invalid verification code.',
      });
    }
    return res.json({
      success: true,
      verified: true,
      email: result.email,
    });
  } catch (err: any) {
    console.error('[AccountRouter] verification/verify failed:', err?.message || err);
    return res.status(500).json({
      success: false,
      error: 'Failed to verify email code',
    });
  }
});

accountRouter.get('/preferences', requireAuth, (req: AuthenticatedRequest, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const prefs = getUserPreferences(req.authUser!.id);
    res.json({
      success: true,
      preferences: prefs,
    });
  } catch (err: any) {
    console.error('[AccountRouter] get preferences failed:', err?.message || err);
    res.status(500).json({
      success: false,
      error: 'Failed to load user preferences',
    });
  }
});

accountRouter.put('/preferences', requireAuth, (req: AuthenticatedRequest, res) => {
  try {
    const body = req.body || {};
    const colorTheme = typeof body.colorTheme === 'string' ? body.colorTheme.trim() : undefined;
    const favoriteLeagues = Array.isArray(body.favoriteLeagues)
      ? (body.favoriteLeagues as FavoriteLeagueEntry[])
      : undefined;

    const saved = saveUserPreferences(req.authUser!.id, {
      colorTheme,
      favoriteLeagues,
    });

    res.json({
      success: true,
      preferences: saved,
    });
  } catch (err: any) {
    console.error('[AccountRouter] put preferences failed:', err?.message || err);
    res.status(500).json({
      success: false,
      error: 'Failed to save user preferences',
    });
  }
});
