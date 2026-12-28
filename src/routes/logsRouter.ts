import { Router } from 'express';
import { requireAdmin, requireAuth } from '../core/auth.js';
import { db } from '../core/db.js';
import { readPersistedLoggingGate } from '../core/sqliteClient.js';
import { DEFAULT_ENGINE_SETTINGS } from '../core/types.js';
import { loggerService, LogCategory, LogLevel } from '../services/loggerService.js';

export const logsRouter = Router();

// GET /api/logs
logsRouter.get('/', requireAdmin, (req, res) => {
  try {
    const category = req.query.category as LogCategory | undefined;
    const level = req.query.level as LogLevel | undefined;
    const search = req.query.search as string | undefined;
    const limit = parseInt((req.query.limit as string) || '200', 10);

    const loggingGate = readPersistedLoggingGate();
    const logs = loggerService.getLogs({ category, level, search, limit });
    res.json({
      success: true,
      count: logs.length,
      logs,
      autoLoggingDisabled: loggerService.isAutoLoggingDisabled(),
      envForced: loggingGate.envForced,
    });
  } catch (err: any) {
    console.error('[LogsRouter] Failed to fetch logs:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch logs' });
  }
});

// POST /api/logs
logsRouter.post('/', requireAuth, (req, res) => {
  try {
    if (loggerService.isAutoLoggingDisabled()) {
      return res.json({ success: true, disabled: true, ignored: true });
    }

    const { level, category, source, message, details } = req.body;
    if (!message || !source) {
      return res.status(400).json({ success: false, error: 'Message and source are required' });
    }

    const combined = `${String(message)} ${JSON.stringify(details || '')}`.toLowerCase();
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

    const entry = loggerService.addLog({
      level: level || 'INFO',
      category: category || 'ENGINE',
      source,
      message,
      details,
    });

    res.json({ success: true, entry });
  } catch (err: any) {
    console.error('[LogsRouter] Failed to record log:', err);
    res.status(500).json({ success: false, error: 'Failed to record log' });
  }
});

// POST /api/logs/toggle-auto-logging
logsRouter.post('/toggle-auto-logging', requireAdmin, (req, res) => {
  try {
    if (req.body?.disabled !== undefined && typeof req.body.disabled !== 'boolean') {
      return res.status(400).json({ success: false, error: 'disabled must be a boolean' });
    }

    const loggingGate = readPersistedLoggingGate();
    const disabled =
      typeof req.body?.disabled === 'boolean'
        ? req.body.disabled
        : !loggerService.isAutoLoggingDisabled();

    if (!disabled && loggingGate.envForced) {
      return res.status(409).json({
        success: false,
        envForced: true,
        autoLoggingDisabled: true,
        error: 'Auto logging is locked off by DISABLE_AUTO_LOGGING environment variable or CLI flag.',
      });
    }

    const current = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
    const nextSettings = { ...current, disableAutoLogging: disabled };
    db.saveSettings(nextSettings);

    res.json({
      success: true,
      autoLoggingDisabled: loggerService.isAutoLoggingDisabled(),
      envForced: loggingGate.envForced,
      settings: nextSettings,
      message: disabled
        ? 'Auto terminal logging disabled (blocked completely)'
        : 'Auto terminal logging enabled',
    });
  } catch (err: any) {
    console.error('[LogsRouter] Failed to toggle auto logging:', err);
    res.status(500).json({ success: false, error: 'Failed to toggle auto logging' });
  }
});

// POST /api/logs/clear
logsRouter.post('/clear', requireAdmin, (_req, res) => {
  try {
    loggerService.clearLogs();
    res.json({
      success: true,
      autoLoggingDisabled: loggerService.isAutoLoggingDisabled(),
      message: 'Logs cleared successfully',
    });
  } catch (err: any) {
    console.error('[LogsRouter] Failed to clear logs:', err);
    res.status(500).json({ success: false, error: 'Failed to clear logs' });
  }
});
