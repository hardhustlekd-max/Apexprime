import { Router } from 'express';
import { requireAdmin, requireAuth } from '../core/auth.js';
import { loggerService, LogCategory } from '../services/loggerService.js';

export const errorsRouter = Router();

const ALLOWED_CATEGORIES = new Set<LogCategory>([
  'DATA_FETCH',
  'PREDICTION',
  'SCRAPER',
  'ENGINE',
  'DATABASE',
]);

// GET /api/errors — returns recorded application errors for the error popup modal
errorsRouter.get('/', requireAdmin, (req, res) => {
  try {
    const rawLimit = parseInt((req.query.limit as string) || '50', 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50;
    const errors = loggerService.getErrors(limit);
    res.json({
      success: true,
      count: errors.length,
      errors,
    });
  } catch (err: any) {
    console.error('[ErrorsRouter] Failed to fetch errors:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch errors' });
  }
});

// POST /api/errors — records a client/runtime error for the error popup modal
errorsRouter.post('/', requireAuth, (req, res) => {
  try {
    const { category, source, message, details } = req.body || {};
    if (!message || typeof message !== 'string' || !source || typeof source !== 'string') {
      return res.status(400).json({ success: false, error: 'Message and source are required' });
    }

    const combined = `${message} ${JSON.stringify(details || '')}`.toLowerCase();
    if (
      combined.includes('/@vite/client') ||
      combined.includes('websocket closed without opened') ||
      combined.includes('failed to connect to websocket') ||
      combined.includes('application failed to respond') ||
      combined.includes('data fetch http 502') ||
      combined.includes('data fetch http 503') ||
      combined.includes('data fetch http 504')
    ) {
      return res.json({ success: true, ignored: true });
    }

    const safeCategory: LogCategory =
      typeof category === 'string' && ALLOWED_CATEGORIES.has(category as LogCategory)
        ? (category as LogCategory)
        : 'ENGINE';

    const entry = loggerService.addLog({
      level: 'ERROR',
      category: safeCategory,
      source: source.slice(0, 100),
      message: message.slice(0, 1000),
      details,
    });

    res.json({ success: true, entry });
  } catch (err: any) {
    console.error('[ErrorsRouter] Failed to record error:', err);
    res.status(500).json({ success: false, error: 'Failed to record error' });
  }
});

// POST /api/errors/clear — clears all recorded errors
errorsRouter.post('/clear', requireAdmin, (_req, res) => {
  try {
    loggerService.clearErrors();
    res.json({
      success: true,
      message: 'Errors cleared successfully',
    });
  } catch (err: any) {
    console.error('[ErrorsRouter] Failed to clear errors:', err);
    res.status(500).json({ success: false, error: 'Failed to clear errors' });
  }
});
