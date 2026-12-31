import { Router, Response } from 'express';
import { requireAuth, AuthenticatedRequest } from '../core/auth.js';
import { predictionsDb, shouldStartBulkReconcileRun } from '../core/predictionsDb.js';
import { isSqliteEnabled } from '../core/sqliteClient.js';
import { syncJobService } from '../services/syncJobService.js';

const router = Router();
router.use(requireAuth);

/**
 * POST /api/reconcile-now
 * Starts one bulk "Reconcile now" run in the background and returns
 * immediately (HTTP 202) with the run state — the run itself is NOT
 * awaited inside the request, so a Free-tier server never holds a
 * long HTTP connection open while hundreds of matches reconcile.
 * - 200 + alreadyRunning when a bulk run is already in progress.
 * - 409 when SQLite is off, or when a Full Sync job is running (its own
 *   steps reconcile too, so a second run would double the work).
 * Scraping OFF does not block the run: it reconciles from local tables
 * only and reports remoteSkipped: true.
 */
router.post('/', (req: AuthenticatedRequest, res: Response) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  if (!isSqliteEnabled()) {
    return res.status(409).json({
      success: false,
      sqliteBlocked: true,
      error: 'SQLite database is switched off.',
    });
  }
  const existing = predictionsDb.getBulkReconcileStatus();
  const guard = shouldStartBulkReconcileRun({
    existingRunStatus: existing?.status ?? null,
    syncJobActive: syncJobService.getActiveJob() !== null,
  });
  if (!guard.start) {
    if (guard.reason === 'already-running') {
      return res.status(200).json({ success: true, alreadyRunning: true, run: existing });
    }
    return res.status(409).json({
      success: false,
      syncJobRunning: true,
      error: 'A sync job is running. Wait for it to finish, then reconcile.',
    });
  }
  const run = predictionsDb.startBulkReconciliation();
  if (run.status === 'failed') {
    return res.status(500).json({ success: false, run, error: run.error || 'Failed to start reconciliation.' });
  }
  return res.status(202).json({ success: true, run });
});

/**
 * GET /api/reconcile-now/status
 * Current (or last finished) bulk reconcile run, or { run: null }.
 * The History view polls this while a run is in progress.
 */
router.get('/status', (req: AuthenticatedRequest, res: Response) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  const run = predictionsDb.getBulkReconcileStatus();
  return res.json({ success: true, run: run || null });
});

export const reconcileRouter = router;
