import { Router } from 'express';
import {
  AuthenticatedRequest,
  ensureAuthSchemaReady,
  registerAccountWithUniversalCode,
  requireAuth,
  resetAccountPasswordWithUniversalCode,
  UNIVERSAL_EMAIL_VERIFICATION_CODE,
} from '../core/auth.js';
import {
  countUsers,
  findUserByEmailCaseInsensitive,
  getUserPreferences,
  hasAnyAdminUser,
  saveUserPreferences,
  upsertVerificationCodeForIdentifier,
} from '../core/authDb.js';
import { FavoriteLeagueEntry } from '../core/types.js';

export const accountRouter = Router();

accountRouter.post('/request-verification', async (req, res) => {
  try {
    await ensureAuthSchemaReady();
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!email || !email.includes('@')) {
      res.status(400).json({ success: false, error: 'Enter a valid email address.' });
      return;
    }

    const existing = findUserByEmailCaseInsensitive(email);
    if (existing) {
      res.status(409).json({ success: false, error: 'An account with this email already exists.' });
      return;
    }

    upsertVerificationCodeForIdentifier(
      `verify-email:${email}`,
      UNIVERSAL_EMAIL_VERIFICATION_CODE
    );

    res.json({
      success: true,
      message: 'Verification code issued. Enter the code sent to your email below.',
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err?.message || 'Failed to issue verification code.',
    });
  }
});

accountRouter.post('/register', async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    const email = typeof req.body?.email === 'string' ? req.body.email : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const code = typeof req.body?.code === 'string' ? req.body.code : '';

    const result = await registerAccountWithUniversalCode({
      name,
      email,
      password,
      code,
      headers: req.headers,
    });

    if (result.ok === false) {
      res.status(result.status).json({
        success: false,
        error: result.error,
      });
      return;
    }

    if (result.setCookies.length > 0) {
      res.setHeader('Set-Cookie', result.setCookies);
    }

    res.json({
      success: true,
      user: result.user,
      token: result.token,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err?.message || 'Unable to create account.',
    });
  }
});

accountRouter.post('/request-reset', async (req, res) => {
  try {
    await ensureAuthSchemaReady();
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!email || !email.includes('@')) {
      res.status(400).json({ success: false, error: 'Enter a valid email address.' });
      return;
    }

    const user = findUserByEmailCaseInsensitive(email);
    if (user) {
      upsertVerificationCodeForIdentifier(
        `reset-code:${user.email.toLowerCase()}`,
        UNIVERSAL_EMAIL_VERIFICATION_CODE
      );
    }

    res.json({
      success: true,
      message: 'If an account matches that email, a verification code has been issued.',
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err?.message || 'Failed to issue verification code.',
    });
  }
});

accountRouter.post('/reset-password', async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email : '';
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

    const result = await resetAccountPasswordWithUniversalCode({
      email,
      code,
      newPassword,
    });

    if (result.ok === false) {
      res.status(result.status).json({
        success: false,
        error: result.error,
      });
      return;
    }

    res.json({
      success: true,
      message: 'Password has been reset. You can now sign in with your new password.',
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err?.message || 'Failed to reset password.',
    });
  }
});

accountRouter.get('/bootstrap-status', async (_req, res) => {
  try {
    await ensureAuthSchemaReady();
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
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
