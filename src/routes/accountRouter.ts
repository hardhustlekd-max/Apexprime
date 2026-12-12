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
    res.status(500).json({
      success: false,
      error: err?.message || 'Failed to inspect account bootstrap status',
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

    const issued = createOrReplaceEmailVerificationCode(rawEmail);
    console.log(`[AuthVerification] Issued email verification code for ${issued.email}: ${issued.code}`);
    return res.json({
      success: true,
      email: issued.email,
      expiresAt: issued.expiresAt,
      expiresInMinutes: 15,
      message: 'Verification code issued. Enter your 6-digit code to verify your email.',
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'Failed to issue verification code',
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
    return res.status(500).json({
      success: false,
      error: err?.message || 'Failed to verify email code',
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
    res.status(500).json({
      success: false,
      error: err?.message || 'Failed to load user preferences',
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
    res.status(500).json({
      success: false,
      error: err?.message || 'Failed to save user preferences',
    });
  }
});
