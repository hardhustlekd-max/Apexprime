import { auditSettledPredictions } from '../core/backtestEngine.js';
import { db } from '../core/db.js';
import { isSimulationLeague } from '../core/leagueMapper.js';
import { evaluateMarketOutcome } from '../core/marketEvaluator.js';
import { predictionsDb } from '../core/predictionsDb.js';
import { isSqliteEnabled, getSqliteDb } from '../core/sqliteClient.js';
import {
  getPublicPerformanceSnapshot,
  savePublicPerformanceSnapshot,
} from '../core/authDb.js';
import {
  MarketKey,
  PublicMarketAccuracy,
  PublicPerformanceSummary,
  PublicSettledVerdict,
} from '../core/types.js';
import { fixturesWorkerService } from './fixturesWorkerService.js';

let cachedSummary: PublicPerformanceSummary | null = null;
let cachedAtMs = 0;
const PUBLIC_CACHE_TTL_MS = 60_000;

const MARKET_LABELS: Record<string, string> = {
  OVER_15: 'Over 1.5 Goals',
  OVER_25: 'Over 2.5 Goals',
  BTTS_YES: 'Both Teams to Score',
  DOUBLE_CHANCE_1X: 'Double Chance 1X',
  DOUBLE_CHANCE_X2: 'Double Chance X2',
};

function round1(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10) / 10;
}

export async function getPublicPerformanceSummary(): Promise<PublicPerformanceSummary> {
  const now = Date.now();
  if (cachedSummary && now - cachedAtMs < PUBLIC_CACHE_TTL_MS) {
    return cachedSummary;
  }

  if (!isSqliteEnabled()) {
    const persisted = getPublicPerformanceSnapshot();
    if (persisted) {
      return {
        ...persisted,
        sourceState: 'SNAPSHOT',
      };
    }
    return {
      updatedAt: new Date().toISOString(),
      sourceState: 'EMPTY',
      totalEvaluated: 0,
      wonCount: 0,
      lostCount: 0,
      voidCount: 0,
      winPct: 0,
      lossPct: 0,
      oneX2AccuracyPct: 0,
      oneX2Evaluated: 0,
      featuredTips: {
        settledLegs: 0,
        wonLegs: 0,
        lostLegs: 0,
        hitRatePct: 0,
        avgOdds: 0,
        flatRoiPct: 0,
      },
      coverage: {
        historicalMatches: 0,
        leaguesCovered: 0,
        calibratedLeagues: 0,
      },
      markets: [],
      recentVerdicts: [],
    };
  }

  try {
    await db.init().catch(() => {});
    await predictionsDb.init().catch(() => {});

    // 1. Real settled prediction audit across recent finished matches (prioritize actionable non-SKIP picks)
    const audit = auditSettledPredictions({ limit: 400 });
    const gated = audit.tipPerformance.gatedTipPerformance;
    const hasActionable = (gated?.actionableCount || 0) > 0;
    const nonSkipItems = (audit.tipPerformance.byConvictionTier || []).filter((t) => t.tier !== 'SKIP');
    const nonSkipWon = nonSkipItems.reduce((s, t) => s + t.won, 0);
    const nonSkipCount = nonSkipItems.reduce((s, t) => s + t.count, 0);
    const useNonSkipDenominator = nonSkipCount > 0;

    const wonCount = hasActionable
      ? gated.actionableWon
      : useNonSkipDenominator
      ? nonSkipWon
      : audit.tipPerformance.overallWon || 0;
    const decidedTotal = hasActionable
      ? gated.actionableCount
      : useNonSkipDenominator
      ? nonSkipCount
      : (audit.tipPerformance.overallWon || 0) + (audit.tipPerformance.overallLost || 0);
    const lostCount = Math.max(0, decidedTotal - wonCount);
    const voidCount = audit.tipPerformance.overallVoid || 0;
    const winPct = decidedTotal > 0 ? round1((wonCount / decidedTotal) * 100) : 0;
    const lossPct = decidedTotal > 0 ? round1(100 - winPct) : 0;

    // 2. Market accuracy breakdown
    const markets: PublicMarketAccuracy[] = [];
    if (audit.oneX2.evaluated > 0) {
      const oneX2WinPct = round1(audit.oneX2.hitRate * 100);
      const oneX2Won = Math.round(audit.oneX2.evaluated * audit.oneX2.hitRate);
      markets.push({
        key: '1X2',
        label: 'Match Result (1X2)',
        evaluated: audit.oneX2.evaluated,
        won: oneX2Won,
        lost: Math.max(0, audit.oneX2.evaluated - oneX2Won),
        winPct: oneX2WinPct,
      });
    }
    for (const bm of audit.binaryMarkets) {
      if (!MARKET_LABELS[bm.marketKey] || bm.count <= 0) continue;
      const pct = round1(bm.hitRateAt50 * 100);
      markets.push({
        key: bm.marketKey,
        label: MARKET_LABELS[bm.marketKey],
        evaluated: bm.count,
        won: Math.round(bm.count * bm.hitRateAt50),
        lost: Math.max(0, bm.count - Math.round(bm.count * bm.hitRateAt50)),
        winPct: pct,
      });
    }

    // 3. Featured tips track record (settled legs only; never upcoming picks)
    let featuredTips = {
      settledLegs: 0,
      wonLegs: 0,
      lostLegs: 0,
      hitRatePct: 0,
      avgOdds: 0,
      flatRoiPct: 0,
    };
    try {
      const evalRes = await fixturesWorkerService.getFeaturedTipsEvaluation(false);
      const parsed = JSON.parse(evalRes.jsonPayload);
      const s = parsed?.summary;
      if (s && Number(s.settledLegs || 0) > 0) {
        featuredTips = {
          settledLegs: Number(s.settledLegs || 0),
          wonLegs: Number(s.wonLegs || 0),
          lostLegs: Number(s.lostLegs || 0),
          hitRatePct: round1(Number(s.legHitRate || 0) * 100),
          avgOdds: round1(Number(s.avgLegOdds || 0)),
          flatRoiPct: round1(Number(s.legFlatRoiPct || 0)),
        };
      }
    } catch {}

    // 4. Historical footprint & calibrated leagues
    let historicalMatches = 0;
    let leaguesCovered = 0;
    let calibratedLeagues = 0;
    try {
      const sqlite = getSqliteDb();
      const histRow = sqlite.prepare('SELECT COUNT(*) AS cnt FROM historical_matches').get() as { cnt?: number };
      const lgRow = sqlite.prepare('SELECT COUNT(DISTINCT div) AS cnt FROM historical_matches').get() as { cnt?: number };
      const calRow = sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM league_volatility WHERE is_fallback = 0')
        .get() as { cnt?: number };
      historicalMatches = Number(histRow?.cnt || 0);
      leaguesCovered = Number(lgRow?.cnt || 0);
      calibratedLeagues = Number(calRow?.cnt || 0);
    } catch {}

    // 5. Recent settled verdicts (strictly finished historical matches only)
    const recentVerdicts: PublicSettledVerdict[] = [];
    try {
      const historical = predictionsDb.getHistoricalPredictions({ limit: 40 });
      for (const f of historical) {
        if (recentVerdicts.length >= 6) break;
        if (
          f.status !== 'FINISHED' ||
          !f.score ||
          typeof f.score.home !== 'number' ||
          typeof f.score.away !== 'number' ||
          isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)
        ) {
          continue;
        }
        const tier = f.mostLikelyOutcome?.convictionTier || f.prediction?.mostLikelyOutcome?.convictionTier;
        if (tier === 'SKIP') continue;
        const pickKey =
          f.authoritativePick?.key ||
          f.highestPick?.key ||
          f.prediction?.mostLikelyOutcome?.marketKey;
        const pickLabel =
          f.authoritativePick?.label ||
          f.highestPick?.label ||
          f.prediction?.mostLikelyOutcome?.selection ||
          pickKey;
        if (!pickKey || !pickLabel) continue;
        const outcome = evaluateMarketOutcome(pickKey as MarketKey, f.score.home, f.score.away);
        if (outcome !== 'WON' && outcome !== 'LOST') continue;
        recentVerdicts.push({
          id: f.id,
          matchDate: f.matchDate,
          leagueName: f.leagueName || f.league,
          homeTeam: f.homeTeam,
          awayTeam: f.awayTeam,
          score: { home: f.score.home, away: f.score.away },
          pickLabel,
          outcome,
        });
      }
    } catch {}

    const summary: PublicPerformanceSummary = {
      updatedAt: new Date().toISOString(),
      sourceState: 'LIVE',
      totalEvaluated: decidedTotal,
      wonCount,
      lostCount,
      voidCount,
      winPct,
      lossPct,
      oneX2AccuracyPct: round1((audit.oneX2.hitRate || 0) * 100),
      oneX2Evaluated: audit.oneX2.evaluated || 0,
      featuredTips,
      coverage: {
        historicalMatches,
        leaguesCovered,
        calibratedLeagues,
      },
      markets,
      recentVerdicts,
    };

    cachedSummary = summary;
    cachedAtMs = Date.now();
    if (decidedTotal > 0 || historicalMatches > 0) {
      savePublicPerformanceSnapshot(summary);
    }
    return summary;
  } catch (err: any) {
    console.warn('[PublicMetrics] Notice computing public performance summary:', err?.message);
    const persisted = getPublicPerformanceSnapshot();
    if (persisted) {
      return { ...persisted, sourceState: 'SNAPSHOT' };
    }
    return {
      updatedAt: new Date().toISOString(),
      sourceState: 'EMPTY',
      totalEvaluated: 0,
      wonCount: 0,
      lostCount: 0,
      voidCount: 0,
      winPct: 0,
      lossPct: 0,
      oneX2AccuracyPct: 0,
      oneX2Evaluated: 0,
      featuredTips: {
        settledLegs: 0,
        wonLegs: 0,
        lostLegs: 0,
        hitRatePct: 0,
        avgOdds: 0,
        flatRoiPct: 0,
      },
      coverage: {
        historicalMatches: 0,
        leaguesCovered: 0,
        calibratedLeagues: 0,
      },
      markets: [],
      recentVerdicts: [],
    };
  }
}

export function invalidatePublicPerformanceCache(): void {
  cachedSummary = null;
  cachedAtMs = 0;
}
