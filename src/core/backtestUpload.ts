export interface CompactedBacktestPayload {
  exportedAt?: string;
  importedFileName?: string;
  predictions: Record<string, any>[];
  sourceTotalInFile: number;
  sourceTruncatedCount: number;
  sourceDuplicatesRemovedCount: number;
}

export interface BacktestUploadBundle {
  payload: CompactedBacktestPayload;
  serializedBytes: number;
  strippedH2H: boolean;
  trimmedToFit: boolean;
}

const DEFAULT_MAX_KEEP = 1500;
const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB — safe under low-mem Express (24 MB) and Cloud Run HTTP/1 (32 MiB)

const utf8Encoder = new TextEncoder();

function measureUtf8Bytes(str: string): number {
  return utf8Encoder.encode(str).length;
}

function normalizeDatePrefix(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = trimmed.match(/^(\d{2})[./-](\d{2})[./-](\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  return trimmed.slice(0, 10);
}

function cleanFixtureIdLite(raw: string): string {
  return raw.replace(/^(mb_|fs_hist_|fs_|hist_)/i, '').trim().toLowerCase();
}

function toFiniteNumber(val: unknown): number | undefined {
  if (val === null || val === undefined || val === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function pickMelbetOdds(item: any): Record<string, any> | undefined {
  const candidate =
    (item?.marketOdds?.provider === 'MELBET' && item.marketOdds) ||
    (item?.prediction?.marketOdds?.provider === 'MELBET' && item.prediction.marketOdds) ||
    (item?.full_fixture_json?.marketOdds?.provider === 'MELBET' && item.full_fixture_json.marketOdds) ||
    (item?.fullFixture?.marketOdds?.provider === 'MELBET' && item.fullFixture.marketOdds) ||
    null;

  if (!candidate || typeof candidate !== 'object') return undefined;

  const slimOdds: Record<string, any> = { provider: 'MELBET' };
  for (const key of [
    'homeOdds',
    'drawOdds',
    'awayOdds',
    'over15Odds',
    'under15Odds',
    'over25Odds',
    'under25Odds',
    'over35Odds',
    'under35Odds',
    'bttsYesOdds',
    'bttsNoOdds',
    'dc1XOdds',
    'dcX2Odds',
    'dc12Odds',
    'dnbHomeOdds',
    'dnbAwayOdds',
    'fetchedAt',
    'updatedAt',
    'matchedEventId',
    'source',
    'bookmaker',
  ]) {
    const val = candidate[key];
    if (val !== undefined && val !== null && val !== '') {
      slimOdds[key] = val;
    }
  }
  return slimOdds;
}

function pickCompactH2H(item: any): Record<string, any> | undefined {
  const cand = item?.measurements?.h2h || item?.prediction?.measurements?.h2h || item?.h2h;
  if (!cand || typeof cand !== 'object') return undefined;

  const recentH2H = Array.isArray(cand.recentH2H) ? cand.recentH2H : [];
  const homeRecentMatches = Array.isArray(cand.homeRecentMatches) ? cand.homeRecentMatches : [];
  const awayRecentMatches = Array.isArray(cand.awayRecentMatches) ? cand.awayRecentMatches : [];

  if (recentH2H.length === 0 && homeRecentMatches.length === 0 && awayRecentMatches.length === 0) {
    return undefined;
  }

  return cand;
}

export function extractRawPredictionsList(
  payload: unknown
): { list: any[]; exportedAt?: string; fileLabel?: string } | null {
  if (Array.isArray(payload)) {
    return { list: payload };
  }
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, any>;
    const exportedAt = typeof obj.exportedAt === 'string' ? obj.exportedAt : undefined;
    const fileLabel = typeof obj.importedFileName === 'string' ? obj.importedFileName : undefined;
    if (Array.isArray(obj.predictions)) {
      return { list: obj.predictions, exportedAt, fileLabel };
    }
    if (Array.isArray(obj.fixtures)) {
      return { list: obj.fixtures, exportedAt, fileLabel };
    }
    if (Array.isArray(obj.evaluated)) {
      return { list: obj.evaluated, exportedAt, fileLabel };
    }
  }
  return null;
}

export function slimBacktestItem(item: any, includeH2H = true): Record<string, any> {
  const out: Record<string, any> = {};

  const fixtureId = String(item.fixtureId || item.id || '').trim();
  if (fixtureId) out.fixtureId = fixtureId;

  const homeTeam = String(item.homeTeam || item.home_team || '').trim();
  const awayTeam = String(item.awayTeam || item.away_team || '').trim();
  out.homeTeam = homeTeam;
  out.awayTeam = awayTeam;

  const league = item.league !== undefined && item.league !== null ? String(item.league) : undefined;
  const leagueName = item.leagueName || item.league_name;
  if (league) out.league = league;
  if (leagueName) out.leagueName = String(leagueName);
  if (typeof item.leagueUrl === 'string' && item.leagueUrl) out.leagueUrl = item.leagueUrl;
  if (typeof item.stage === 'string' && item.stage) out.stage = item.stage;

  const matchDate = item.matchDate || item.match_date;
  if (matchDate) out.matchDate = String(matchDate);
  const kickOffTime = item.kickOffTime || item.kick_off_time;
  if (kickOffTime) out.kickOffTime = String(kickOffTime);
  if (item.status) out.status = String(item.status);

  const predictedAt = item.predictedAt || item.predicted_at || item.timestamp;
  if (predictedAt !== undefined && predictedAt !== null && predictedAt !== '') {
    out.predictedAt = predictedAt;
  }

  const homeScore = toFiniteNumber(item.actualScore?.home ?? item.score?.home ?? item.homeScore ?? item.home_score);
  const awayScore = toFiniteNumber(item.actualScore?.away ?? item.score?.away ?? item.awayScore ?? item.away_score);
  if (homeScore !== undefined && awayScore !== undefined) {
    out.homeScore = homeScore;
    out.awayScore = awayScore;
  }

  const numFields: Array<[string, unknown]> = [
    ['homeXG', item.homeXG ?? item.home_xg ?? item.prediction?.homeXG],
    ['awayXG', item.awayXG ?? item.away_xg ?? item.prediction?.awayXG],
    ['homeWinProb', item.homeWinProb ?? item.home_win_prob ?? item.prediction?.homeWinProb],
    ['drawProb', item.drawProb ?? item.draw_prob ?? item.prediction?.drawProb],
    ['awayWinProb', item.awayWinProb ?? item.away_win_prob ?? item.prediction?.awayWinProb],
    ['over15Prob', item.over15Prob ?? item.over15_prob ?? item.prediction?.over15Prob],
    ['over25Prob', item.over25Prob ?? item.over25_prob ?? item.prediction?.over25Prob],
    ['over35Prob', item.over35Prob ?? item.over35_prob ?? item.prediction?.over35Prob],
    ['bttsProb', item.bttsProb ?? item.btts_prob ?? item.prediction?.bttsProb],
    ['tipProb', item.tipProb ?? item.tip_prob],
  ];
  for (const [key, raw] of numFields) {
    const val = toFiniteNumber(raw);
    if (val !== undefined) out[key] = val;
  }

  const tipKey = item.tipKey || item.tip_key || item.predictedTip;
  if (tipKey) out.tipKey = String(tipKey);
  const tipName = item.tipName || item.tip_name;
  if (tipName) out.tipName = String(tipName);

  const marketOdds = pickMelbetOdds(item);
  if (marketOdds) {
    out.marketOdds = marketOdds;
  }

  if (includeH2H) {
    const h2h = pickCompactH2H(item);
    if (h2h) {
      out.measurements = { h2h };
    }
  }

  return out;
}

interface IndexedCandidate {
  slim: Record<string, any>;
  normDate: string;
  cleanId: string;
  exactKey: string;
  hasScore: boolean;
  hasMelbetOdds: boolean;
  isMbPrefix: boolean;
  predictedAtMs: number;
}

function isRicherCandidate(existing: IndexedCandidate, next: IndexedCandidate): boolean {
  if (next.hasScore !== existing.hasScore) return next.hasScore;
  if (next.hasMelbetOdds !== existing.hasMelbetOdds) return next.hasMelbetOdds;
  if (next.isMbPrefix !== existing.isMbPrefix) return next.isMbPrefix;
  return next.predictedAtMs > existing.predictedAtMs;
}

/**
 * Strips unused heavy blobs from a prediction history export JSON so multi-decade / 50MB+
 * exports shrink to a few MB while preserving every field used by runBacktestComparison.
 */
export function compactBacktestExportPayload(
  rawPayload: unknown,
  options?: { maxKeep?: number; includeH2H?: boolean }
): CompactedBacktestPayload | null {
  const extracted = extractRawPredictionsList(rawPayload);
  if (!extracted || extracted.list.length === 0) return null;

  const maxKeep = Math.max(50, Math.floor(options?.maxKeep ?? DEFAULT_MAX_KEEP));
  const includeH2H = options?.includeH2H !== false;

  const byId = new Map<string, IndexedCandidate>();
  const byExact = new Map<string, IndexedCandidate>();
  const deduped: IndexedCandidate[] = [];
  let sourceTotalInFile = 0;
  let sourceDuplicatesRemovedCount = 0;

  for (const item of extracted.list) {
    if (!item || typeof item !== 'object') continue;
    const homeTeam = String(item.homeTeam || item.home_team || '').trim();
    const awayTeam = String(item.awayTeam || item.away_team || '').trim();
    if (!homeTeam || !awayTeam) continue;
    sourceTotalInFile++;

    const fixtureId = String(item.fixtureId || item.id || '').trim();
    const cleanId = cleanFixtureIdLite(fixtureId);
    const normDate = normalizeDatePrefix(item.matchDate || item.match_date || '');
    const leagueKey = String(item.leagueName || item.league_name || item.league || '').trim().toLowerCase();
    const exactKey = `${normDate}|${leagueKey}|${homeTeam.toLowerCase()}|${awayTeam.toLowerCase()}`;

    const hScore = toFiniteNumber(item.actualScore?.home ?? item.score?.home ?? item.homeScore ?? item.home_score);
    const aScore = toFiniteNumber(item.actualScore?.away ?? item.score?.away ?? item.awayScore ?? item.away_score);
    const hasScore = hScore !== undefined && aScore !== undefined;
    const hasMelbetOdds = Boolean(
      item?.marketOdds?.provider === 'MELBET' ||
        item?.prediction?.marketOdds?.provider === 'MELBET' ||
        item?.full_fixture_json?.marketOdds?.provider === 'MELBET' ||
        item?.fullFixture?.marketOdds?.provider === 'MELBET'
    );
    const isMbPrefix = fixtureId.startsWith('mb_');
    const predictedAtMs = parseTimestampMs(item.predictedAt || item.predicted_at || item.timestamp);

    const existing = (cleanId && byId.get(cleanId)) || byExact.get(exactKey);
    if (existing) {
      sourceDuplicatesRemovedCount++;
      const nextMeta: IndexedCandidate = {
        slim: existing.slim,
        normDate,
        cleanId,
        exactKey,
        hasScore,
        hasMelbetOdds,
        isMbPrefix,
        predictedAtMs,
      };
      if (isRicherCandidate(existing, nextMeta)) {
        const replacementSlim = slimBacktestItem(item, includeH2H);
        existing.slim = replacementSlim;
        existing.normDate = normDate;
        existing.hasScore = hasScore;
        existing.hasMelbetOdds = hasMelbetOdds;
        existing.isMbPrefix = isMbPrefix;
        existing.predictedAtMs = predictedAtMs;
        if (cleanId) byId.set(cleanId, existing);
        byExact.set(exactKey, existing);
      }
      continue;
    }

    const cand: IndexedCandidate = {
      slim: slimBacktestItem(item, includeH2H),
      normDate,
      cleanId,
      exactKey,
      hasScore,
      hasMelbetOdds,
      isMbPrefix,
      predictedAtMs,
    };
    deduped.push(cand);
    if (cleanId) byId.set(cleanId, cand);
    byExact.set(exactKey, cand);
  }

  deduped.sort((a, b) => b.normDate.localeCompare(a.normDate));
  const kept = deduped.slice(0, maxKeep);
  const sourceTruncatedCount = Math.max(0, deduped.length - kept.length);

  return {
    exportedAt: extracted.exportedAt,
    importedFileName: extracted.fileLabel,
    predictions: kept.map((k) => k.slim),
    sourceTotalInFile,
    sourceTruncatedCount,
    sourceDuplicatesRemovedCount,
  };
}

/**
 * Selects a slice guaranteed to stay within maxBytes so uploads never trigger HTTP 413
 * behind Express low-memory caps or Cloud Run's 32 MiB proxy limit.
 */
export function buildBacktestUploadPayload(
  compacted: CompactedBacktestPayload,
  maxMatches: number,
  maxBytes = DEFAULT_MAX_UPLOAD_BYTES
): BacktestUploadBundle {
  const safeMax = Math.max(10, Math.min(500, Math.floor(maxMatches)));
  const initialCount = Math.min(compacted.predictions.length, Math.max(safeMax * 2, safeMax + 150));

  const makePayload = (slice: Record<string, any>[]): CompactedBacktestPayload => ({
    exportedAt: compacted.exportedAt,
    importedFileName: compacted.importedFileName,
    predictions: slice,
    sourceTotalInFile: compacted.sourceTotalInFile,
    sourceTruncatedCount: compacted.sourceTruncatedCount + Math.max(0, compacted.predictions.length - slice.length),
    sourceDuplicatesRemovedCount: compacted.sourceDuplicatesRemovedCount,
  });

  let slice = compacted.predictions.slice(0, initialCount);
  let candidate = makePayload(slice);
  let bytes = measureUtf8Bytes(JSON.stringify(candidate));
  let strippedH2H = false;
  let trimmedToFit = false;

  // Step 1: trim headroom down to exact requested match limit
  if (bytes > maxBytes && slice.length > safeMax) {
    slice = compacted.predictions.slice(0, safeMax);
    candidate = makePayload(slice);
    bytes = measureUtf8Bytes(JSON.stringify(candidate));
    trimmedToFit = true;
  }

  // Step 2: drop embedded H2H arrays only if still oversized (server can load cached H2H from DB)
  if (bytes > maxBytes) {
    slice = slice.map((item) => {
      if (!item.measurements) return item;
      const { measurements: _m, ...rest } = item;
      return rest;
    });
    candidate = makePayload(slice);
    bytes = measureUtf8Bytes(JSON.stringify(candidate));
    strippedH2H = true;
  }

  // Step 3: hard safety shrink if individual records are somehow still huge
  while (bytes > maxBytes && slice.length > 10) {
    const nextLen = Math.max(10, Math.floor(slice.length * 0.7));
    slice = slice.slice(0, nextLen);
    candidate = makePayload(slice);
    bytes = measureUtf8Bytes(JSON.stringify(candidate));
    trimmedToFit = true;
  }

  return {
    payload: candidate,
    serializedBytes: bytes,
    strippedH2H,
    trimmedToFit,
  };
}
