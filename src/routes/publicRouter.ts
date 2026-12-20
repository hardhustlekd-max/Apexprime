import { Router } from 'express';
import { getPublicPerformanceSummary } from '../services/publicMetricsService.js';

export const publicRouter = Router();

publicRouter.get('/performance-summary', async (_req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    const summary = await getPublicPerformanceSummary();
    res.json({
      success: true,
      summary,
    });
  } catch (err: any) {
    console.error('[PublicRouter] Failed to load public performance metrics:', err);
    res.status(500).json({
      success: false,
      error: 'Failed to load public performance metrics',
    });
  }
});
