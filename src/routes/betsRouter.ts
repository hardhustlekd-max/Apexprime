import { Router, Response } from 'express';
import { PUBLIC_ACCESS_MODE, PUBLIC_WORKSPACE_USER } from '../core/accessConfig.js';
import { AuthenticatedRequest, requireAuth } from '../core/auth.js';
import { db } from '../core/db.js';
import { getSqliteGateState, isSqliteEnabled, registerDbMutationListener } from '../core/sqliteClient.js';
import { isScrapingEnabled } from '../core/scrapingGate.js';
import { cleanFixtureId } from '../core/types.js';
import { fixturesWorkerService } from '../services/fixturesWorkerService.js';
import { flashscoreScraperService } from '../services/flashscoreScraperService.js';
import { runtimeConstraints } from '../core/runtimeProfile.js';

const router = Router();
router.use(requireAuth);

// Cooldown map so direct dc_1_<id> Flashscore probes aren't spammed on every poll
const directProbeCooldown = new Map<string, number>();
const DIRECT_PROBE_TTL_MS = 20_000;

// In-flight evaluation coalescing and short debounce cache to prevent concurrent scraper storms
let inFlightBetsEvaluation: Promise<{ count: number; bets: any[] }> | null = null;
let lastEvaluatedBetsResponse: { count: number; bets: any[] } | null = null;
let lastEvaluatedBetsTime = 0;
const BETS_CACHE_TTL_MS = 5000;

export function invalidateBetsEvaluationCache(): void {
  lastEvaluatedBetsResponse = null;
  lastEvaluatedBetsTime = 0;
}

registerDbMutationListener((domain) => {
  if (domain === 'bets' || domain === 'all') {
    invalidateBetsEvaluationCache();
  }
});

const isTerminalMatchStatus = (st?: string): boolean =>
  st === 'FINISHED' || st === 'CANCELLED' || st === 'POSTPONED';

const legNeedsSync = (s: {
  status?: string;
  matchStatus?: string;
  score?: { home?: number; away?: number };
}): boolean =>
  (s.status || 'PENDING') === 'PENDING' ||
  !s.score ||
  typeof s.score.home !== 'number' ||
  typeof s.score.away !== 'number' ||
  !isTerminalMatchStatus(s.matchStatus);

const parseLegTimestampSec = (sel: {
  timestamp?: number;
  matchDate?: string;
  kickOffTime?: string;
}): number | null => {
  if (sel.timestamp && Number.isFinite(sel.timestamp) && sel.timestamp > 0) {
    return sel.timestamp > 1e12 ? Math.floor(sel.timestamp / 1000) : Math.floor(sel.timestamp);
  }
  if (sel.matchDate && sel.kickOffTime && /^\d{2}:\d{2}$/.test(sel.kickOffTime.trim())) {
    const ms = Date.parse(`${sel.matchDate.slice(0, 10)}T${sel.kickOffTime.trim()}:00Z`);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return null;
};

async function evaluateAndSyncBets(forceLive: boolean): Promise<{ count: number; bets: any[] }> {
  const currentBets = db.getAllBets();
  const legsNeedingSync = currentBets.flatMap((b) =>
    (b.selections || []).filter(legNeedsSync)
  );

  const scoreOverrides: Array<{
    fixtureId: string;
    homeScore?: number;
    awayScore?: number;
    minute?: number;
    status?: string;
    homeTeam?: string;
    awayTeam?: string;
    matchDate?: string;
  }> = [];

  if (legsNeedingSync.length > 0 && isScrapingEnabled()) {
    let liveScores: Array<{
      fixtureId: string;
      homeScore: number;
      awayScore: number;
      minute?: number;
      status?: string;
      homeTeam?: string;
      awayTeam?: string;
    }> = [];
    try {
      const liveData = await fixturesWorkerService.getCachedLiveScores(forceLive);
      liveScores = liveData.scores || [];
    } catch {
      liveScores = [];
    }

    for (const ls of liveScores) {
      scoreOverrides.push({
        fixtureId: ls.fixtureId,
        homeScore: ls.homeScore,
        awayScore: ls.awayScore,
        minute: ls.minute,
        status: ls.status,
        homeTeam: ls.homeTeam,
        awayTeam: ls.awayTeam,
      });
    }

    // First run evaluation with DB tables + live feed so already-finished / in-play legs update immediately
    try {
      db.evaluateBets(scoreOverrides);
    } catch (err: any) {
      console.warn('[BetsRouter] Non-fatal evaluateBets notice:', err?.message);
    }

    // Probe any legs STILL missing final results/scores (max 4 candidates per evaluation pass to avoid proxy stalls)
    const refreshedBets = db.getAllBets();
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const liveIds = new Set(liveScores.map((s) => cleanFixtureId(s.fixtureId)));

    const legByFixture = new Map<string, (typeof legsNeedingSync)[number]>();
    for (const b of refreshedBets) {
      for (const sel of b.selections || []) {
        if (!legNeedsSync(sel)) continue;
        const cid = cleanFixtureId(sel.fixtureId);
        if (!cid || liveIds.has(cid)) continue;
        const tsSec = parseLegTimestampSec(sel);
        if (tsSec && tsSec > nowSec + 300) continue;
        const lastProbed = directProbeCooldown.get(cid) || 0;
        if (nowMs - lastProbed < DIRECT_PROBE_TTL_MS) continue;
        if (!legByFixture.has(sel.fixtureId)) {
          legByFixture.set(sel.fixtureId, sel);
        }
      }
    }

    if (directProbeCooldown.size > 200) {
      for (const [k, ts] of directProbeCooldown) {
        if (nowMs - ts >= DIRECT_PROBE_TTL_MS) {
          directProbeCooldown.delete(k);
        }
      }
    }

    const candidateLegs = Array.from(legByFixture.values()).slice(0, runtimeConstraints.isLowMemoryMode ? 2 : 4);

    if (candidateLegs.length > 0) {
      const statusUpdates: Array<{
        id: string;
        status: string;
        kickOffTime?: string;
        score?: { home: number; away: number };
      }> = [];
      const scrapedToPersist: any[] = [];

      // Probe sequentially/boundedly with strict timeout per request
      const probeLeg = async (sel: (typeof candidateLegs)[number]) => {
          const fid = sel.fixtureId;
          const cid = cleanFixtureId(fid);
          directProbeCooldown.set(cid, nowMs);
          try {
            const probePromise = flashscoreScraperService.fetchMatchStatusAndScore(fid);
            const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000));
            const probe = await Promise.race([probePromise, timeoutPromise]);
            if (!probe) return;
            if (
              probe.status === 'FINISHED' ||
              probe.status === 'LIVE' ||
              probe.status === 'CANCELLED' ||
              probe.status === 'POSTPONED'
            ) {
              const hasScore =
                probe.homeScore !== undefined && probe.awayScore !== undefined;
              statusUpdates.push({
                id: fid.startsWith('fs_') || fid.startsWith('mb_') ? fid : `fs_${cid}`,
                status: probe.status,
                kickOffTime:
                  probe.status === 'FINISHED'
                    ? 'FT'
                    : probe.status === 'CANCELLED' || probe.status === 'POSTPONED'
                    ? probe.status
                    : probe.minute
                    ? `${probe.minute}'`
                    : undefined,
                score: hasScore
                  ? { home: probe.homeScore!, away: probe.awayScore! }
                  : undefined,
              });

              scoreOverrides.push({
                fixtureId: fid,
                homeScore: probe.homeScore,
                awayScore: probe.awayScore,
                minute: probe.minute,
                status: probe.status,
                homeTeam: sel.homeTeam,
                awayTeam: sel.awayTeam,
                matchDate: sel.matchDate,
              });

              scrapedToPersist.push({
                matchId: cid,
                status: probe.status,
                date: `${sel.matchDate || new Date().toISOString().slice(0, 10)} ${sel.kickOffTime || '00:00'}`,
                leagueName: sel.leagueName || 'League',
                home: { name: sel.homeTeam },
                away: { name: sel.awayTeam },
                result: {
                  home: probe.homeScore !== undefined ? String(probe.homeScore) : undefined,
                  away: probe.awayScore !== undefined ? String(probe.awayScore) : undefined,
                },
              });
            }
          } catch {
            // Non-fatal probe failure
          }
      };

      const maxProbeConcurrency = runtimeConstraints.isLowMemoryMode ? 1 : 2;
      for (let i = 0; i < candidateLegs.length; i += maxProbeConcurrency) {
        await Promise.all(candidateLegs.slice(i, i + maxProbeConcurrency).map(probeLeg));
      }

      try {
        if (statusUpdates.length > 0) {
          db.updateUpcomingFixtureStatuses(statusUpdates);
        }
        if (scrapedToPersist.length > 0) {
          db.saveFlashscoreScrapedMatches(scrapedToPersist);
        }
      } catch (err: any) {
        console.warn('[BetsRouter] Non-fatal fixture status update notice:', err?.message);
      }
    }
  }

  try {
    db.evaluateBets(scoreOverrides);
  } catch (err: any) {
    console.warn('[BetsRouter] Non-fatal final evaluateBets notice:', err?.message);
  }

  const bets = db.getAllBets();
  return { count: bets.length, bets };
}

router.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const isPublicMode = PUBLIC_ACCESS_MODE || !req.authSession;
  const userId = req.authUser?.id || PUBLIC_WORKSPACE_USER.id;
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (!isSqliteEnabled()) {
      return res.json({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        count: 0,
        bets: [],
      });
    }

    const forceLive = req.query.live === '1' || req.query.force === '1';
    const now = Date.now();

    // Fast path: Return cached evaluation filtered to the current user (or all in public mode)
    if (!forceLive && lastEvaluatedBetsResponse && (now - lastEvaluatedBetsTime < BETS_CACHE_TTL_MS)) {
      const visibleBets = isPublicMode
        ? lastEvaluatedBetsResponse.bets
        : lastEvaluatedBetsResponse.bets.filter((b) => b.userId === userId);
      return res.json({
        success: true,
        cached: true,
        count: visibleBets.length,
        bets: visibleBets,
      });
    }

    // Coalesce concurrent requests into a single in-flight evaluation
    if (inFlightBetsEvaluation) {
      const coalesced = await inFlightBetsEvaluation;
      const visibleBets = isPublicMode
        ? coalesced.bets
        : coalesced.bets.filter((b) => b.userId === userId);
      return res.json({
        success: true,
        coalesced: true,
        count: visibleBets.length,
        bets: visibleBets,
      });
    }

    // Start evaluation and share promise with a strict 10s safety timeout to prevent reverse proxy 502/504 stalls
    const evalPromise = Promise.race([
      evaluateAndSyncBets(forceLive),
      new Promise<{ count: number; bets: any[] }>((resolve) =>
        setTimeout(() => {
          const fallbackBets = isSqliteEnabled() ? db.getAllBets() : [];
          resolve({ count: fallbackBets.length, bets: fallbackBets });
        }, 10_000)
      ),
    ]);

    inFlightBetsEvaluation = evalPromise
      .then((result) => {
        lastEvaluatedBetsResponse = result;
        lastEvaluatedBetsTime = Date.now();
        return result;
      })
      .finally(() => {
        inFlightBetsEvaluation = null;
      });

    const result = await inFlightBetsEvaluation;
    const visibleBets = isPublicMode
      ? result.bets
      : result.bets.filter((b) => b.userId === userId);
    return res.json({
      success: true,
      count: visibleBets.length,
      bets: visibleBets,
    });
  } catch (err: any) {
    console.error('[BetsRouter] Error in bets get handler:', err);
    // Graceful fallback to existing bets rather than throwing 500
    try {
      const fallbackBets = isSqliteEnabled() ? db.getAllBets(isPublicMode ? undefined : userId) : [];
      return res.json({
        success: true,
        degraded: true,
        count: fallbackBets.length,
        bets: fallbackBets,
      });
    } catch {
      return res.status(500).json({ success: false, error: 'Failed to fetch bets' });
    }
  }
});

router.post('/', (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!isSqliteEnabled()) {
      return res.status(409).json({
        success: false,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        error: 'SQLite database is switched off. Enable SQLite DB manually before placing bets.',
      });
    }
    const bet = req.body;
    if (
      !bet ||
      typeof bet.id !== 'string' ||
      bet.id.trim().length === 0 ||
      bet.id.length > 128 ||
      !Array.isArray(bet.selections) ||
      bet.selections.length === 0 ||
      bet.selections.length > 40
    ) {
      return res.status(400).json({ success: false, error: 'Invalid bet object format' });
    }
    if (
      bet.stake !== undefined &&
      (typeof bet.stake !== 'number' || !Number.isFinite(bet.stake) || bet.stake < 0 || bet.stake > 1_000_000)
    ) {
      return res.status(400).json({ success: false, error: 'Invalid bet stake value' });
    }
    if (
      bet.totalOdds !== undefined &&
      (typeof bet.totalOdds !== 'number' || !Number.isFinite(bet.totalOdds) || bet.totalOdds < 1 || bet.totalOdds > 100_000)
    ) {
      return res.status(400).json({ success: false, error: 'Invalid total odds value' });
    }
    const allowedStatuses = new Set(['PENDING', 'WON', 'LOST', 'VOID', 'PARTIAL']);
    if (bet.status !== undefined && (typeof bet.status !== 'string' || !allowedStatuses.has(bet.status))) {
      return res.status(400).json({ success: false, error: 'Invalid bet status' });
    }
    db.saveBet({
      ...bet,
      id: bet.id.trim(),
      userId: req.authUser?.id || PUBLIC_WORKSPACE_USER.id,
    });
    db.evaluateBets();

    // Invalidate evaluation cache
    lastEvaluatedBetsResponse = null;
    lastEvaluatedBetsTime = 0;

    res.json({ success: true, message: 'Bet saved successfully' });
  } catch (err: any) {
    console.error('[BetsRouter] Failed to save bet:', err?.message || err);
    res.status(500).json({ success: false, error: 'Failed to save bet' });
  }
});

router.delete('/:id', (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!isSqliteEnabled()) {
      return res.status(409).json({
        success: false,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        error: 'SQLite database is switched off. Enable SQLite DB manually before deleting bets.',
      });
    }
    const { id } = req.params;
    const isPublicMode = PUBLIC_ACCESS_MODE || !req.authSession;
    const deleted = db.deleteBet(id, isPublicMode ? undefined : req.authUser!.id);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Bet slip not found' });
    }

    // Invalidate evaluation cache
    lastEvaluatedBetsResponse = null;
    lastEvaluatedBetsTime = 0;

    res.json({ success: true, message: 'Bet deleted successfully' });
  } catch (err: any) {
    console.error('[BetsRouter] Failed to delete bet:', err?.message || err);
    res.status(500).json({ success: false, error: 'Failed to delete bet' });
  }
});

export const betsRouter = router;
