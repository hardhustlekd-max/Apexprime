import { Fixture, HistoricalMatch } from '../core/types.js';
import { normalizeDateStr } from '../core/dateUtils.js';

export const FLASHSCORE_FEED_BASE = 'https://www.flashscore.com/x/feed';
export const FLASHSCORE_NINJA_BASE = 'https://2.flashscore.ninja/2/x/feed';
export const CYRILLIC_REGEX = /[\u0400-\u04FF]/;
export const FSIGN_HEADER = 'SW9D1eZo';
export const STATIC_IMAGE_BASE = 'https://static.flashscore.com/res/image/data/';

export function isPredominantlyCyrillicFeed(text?: string | null): boolean {
  if (!text || !CYRILLIC_REGEX.test(text)) return false;
  const zaMatch = text.match(/ZA÷([^¬]+)/);
  if (zaMatch && CYRILLIC_REGEX.test(zaMatch[1])) return true;
  const zyMatch = text.match(/ZY÷([^¬]+)/);
  if (zyMatch && CYRILLIC_REGEX.test(zyMatch[1])) return true;

  const matches = text.match(/[\u0400-\u04FF]/g);
  return (matches ? matches.length : 0) > 30;
}

export function extractShotsFromStatsArray(
  statistics?: Array<{ category?: string; homeValue?: any; awayValue?: any }>
): { hs?: number; asShots?: number; hst?: number; ast?: number } {
  let hs: number | undefined;
  let asShots: number | undefined;
  let hst: number | undefined;
  let ast: number | undefined;
  if (!Array.isArray(statistics) || statistics.length === 0) {
    return {};
  }
  for (const st of statistics) {
    const cat = String(st?.category || '').toLowerCase();
    const hRaw = String(st?.homeValue ?? '').trim();
    const aRaw = String(st?.awayValue ?? '').trim();
    if (!cat) continue;
    if (cat.includes('shots on goal') || cat.includes('shots on target')) {
      const pH = parseInt(hRaw, 10);
      const pA = parseInt(aRaw, 10);
      if (Number.isFinite(pH)) hst = pH;
      if (Number.isFinite(pA)) ast = pA;
    } else if (cat.includes('goal attempts') || cat === 'shots' || cat.includes('total shots')) {
      if (hRaw.includes('-') && aRaw.includes('-')) {
        const [hTot, hOn] = hRaw.split('-').map((x) => parseInt(x, 10));
        const [aTot, aOn] = aRaw.split('-').map((x) => parseInt(x, 10));
        if (Number.isFinite(hTot)) hs = hTot;
        if (Number.isFinite(aTot)) asShots = aTot;
        if (Number.isFinite(hOn) && hst === undefined) hst = hOn;
        if (Number.isFinite(aOn) && ast === undefined) ast = aOn;
      } else {
        const pH = parseInt(hRaw, 10);
        const pA = parseInt(aRaw, 10);
        if (Number.isFinite(pH)) hs = pH;
        if (Number.isFinite(pA)) asShots = pA;
      }
    }
  }
  return { hs, asShots, hst, ast };
}

export function parseMatchStatisticsFeedText(rawText: string): {
  statistics: Array<{ category: string; homeValue: string; awayValue: string }>;
  hs?: number;
  asShots?: number;
  hst?: number;
  ast?: number;
} {
  if (!rawText || typeof rawText !== 'string') {
    return { statistics: [] };
  }
  const sections = rawText.split('~');
  const statistics: Array<{ category: string; homeValue: string; awayValue: string }> = [];
  const seenCategories = new Set<string>();
  let currentPeriod: 'MATCH' | 'OTHER' | null = null;

  for (const sec of sections) {
    if (!sec) continue;
    const pairs = sec.split('¬');
    let seVal = '';
    let category = '';
    let homeValue = '';
    let awayValue = '';

    for (const p of pairs) {
      const idx = p.indexOf('÷');
      if (idx <= 0) continue;
      const k = p.slice(0, idx);
      const v = p.slice(idx + 1).trim();
      if (k === 'SE') seVal = v;
      else if (k === 'SG') category = v;
      else if (k === 'SH') homeValue = v;
      else if (k === 'SI') awayValue = v;
    }

    if (seVal) {
      const seLow = seVal.toLowerCase();
      if (seLow === 'match' || seLow === 'full time') {
        currentPeriod = 'MATCH';
      } else {
        currentPeriod = 'OTHER';
      }
    }

    if (currentPeriod === 'OTHER') continue;
    if (category && (homeValue !== '' || awayValue !== '')) {
      const catKey = category.toLowerCase();
      if (!seenCategories.has(catKey)) {
        seenCategories.add(catKey);
        statistics.push({ category, homeValue, awayValue });
      }
    }
  }

  const shots = extractShotsFromStatsArray(statistics);
  return { statistics, ...shots };
}

export function convertHistoricalMatchToFixture(m: HistoricalMatch): Fixture {
  const homeScore = m.fthg ?? 0;
  const awayScore = m.ftag ?? 0;

  const stats: Array<{ category: string; homeValue?: any; awayValue?: any }> = [];
  if (m.hs !== undefined && m.asShots !== undefined) {
    stats.push({ category: 'Goal Attempts', homeValue: m.hs, awayValue: m.asShots });
  }
  if (m.hst !== undefined && m.ast !== undefined) {
    stats.push({ category: 'Shots on Goal', homeValue: m.hst, awayValue: m.ast });
  }
  stats.push({ category: 'Goals', homeValue: homeScore, awayValue: awayScore });

  const info = [
    { category: 'Match Date', value: normalizeDateStr(m.matchDate) },
    { category: 'Competition', value: m.leagueName || m.div || 'League' },
    { category: 'Status', value: 'Full Time' },
    { category: 'Result', value: `${homeScore} - ${awayScore}` },
  ];

  return {
    id: m.id ? (m.id.startsWith('hist_') || m.id.startsWith('fs_hist_') ? m.id : `fs_hist_${m.id}`) : `fs_hist_${Math.random()}`,
    providerId: 'FLASHSCORE',
    league: m.div || 'FLASHSCORE',
    leagueName: m.leagueName || m.div || 'FLASHSCORE',
    matchDate: normalizeDateStr(m.matchDate),
    kickOffTime: 'FT',
    homeTeam: m.homeTeam,
    awayTeam: m.awayTeam,
    status: 'FINISHED' as const,
    score: { home: homeScore, away: awayScore },
    statistics: stats,
    information: info,
    prediction: undefined,
  };
}

export type CircuitState = 'CLOSED' | 'HALF_OPEN' | 'OPEN';

export class ScraperCircuitBreaker {
  private failureCount = 0;
  private successCount = 0;
  private lastFailureTime = 0;
  private state: CircuitState = 'CLOSED';
  private failureThreshold = 12;
  private resetTimeoutMs = 15000;

  public async execute<T>(fn: () => Promise<T>): Promise<T> {
    const now = Date.now();

    if (this.state === 'OPEN') {
      if (now - this.lastFailureTime > this.resetTimeoutMs) {
        this.state = 'HALF_OPEN';
        this.successCount = 0;
      } else {
        throw new Error('Circuit Breaker OPEN - backing off upstream scraper feed requests');
      }
    }

    try {
      const res = await fn();
      this.onSuccess();
      return res;
    } catch (err) {
      this.onFailure();
      throw err;
    }
  }

  private onSuccess() {
    this.failureCount = 0;
    if (this.state === 'HALF_OPEN') {
      this.successCount++;
      if (this.successCount >= 2) {
        this.state = 'CLOSED';
      }
    }
  }

  private onFailure() {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    if (this.failureCount >= this.failureThreshold) {
      this.state = 'OPEN';
    }
  }

  public getStatus(): { state: CircuitState; failureCount: number } {
    return { state: this.state, failureCount: this.failureCount };
  }
}

export const scraperCircuitBreaker = new ScraperCircuitBreaker();
