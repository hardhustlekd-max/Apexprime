import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  GitCompare,
  MinusCircle,
  Play,
  Search,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import {
  BacktestComparisonReport,
  BacktestComparisonWinner,
  BacktestMatchComparisonItem,
  BacktestMatchVerdict,
} from '../../core/types.js';
import {
  buildBacktestUploadPayload,
  CompactedBacktestPayload,
  compactBacktestExportPayload,
} from '../../core/backtestUpload.js';
import {
  DEFAULT_ENGINE_PROFILE_ID,
  ENGINE_PROFILE_LIST,
  EngineProfileId,
} from '../../core/engineProfiles.js';
import { EngineService } from '../../services/engineService.js';
import {
  Button,
  EmptyState,
  Input,
  LoadingState,
  PaginationBar,
  SectionHeader,
  Select,
  StatTile,
  TeamName,
} from '../ui/index.js';

interface BacktestComparisonSectionProps {
  isLoadDataEnabled?: boolean;
  isLoadDataBlocked?: boolean;
  onShowToast?: (message: string, type?: 'success' | 'danger' | 'info') => void;
}

type MatchFilterMode =
  | 'ALL'
  | 'LATEST_BETTER'
  | 'OLD_BETTER'
  | 'PICK_CHANGED'
  | 'BTTS_DIFF'
  | 'BOTH_WON'
  | 'BOTH_LOST'
  | 'PENDING';

function fmtPct(prob: number | null | undefined, digits = 1): string {
  if (prob === null || prob === undefined || !Number.isFinite(prob)) return '—';
  return `${(prob * 100).toFixed(digits)}%`;
}

function fmtSignedPct(delta: number | null | undefined, digits = 1): string {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return '—';
  const pct = delta * 100;
  return `${pct > 0 ? '+' : ''}${pct.toFixed(digits)}%`;
}

function fmtSignedNum(val: number, digits = 4): string {
  if (!Number.isFinite(val)) return '—';
  return `${val > 0 ? '+' : ''}${val.toFixed(digits)}`;
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderWinnerLabel(winner: BacktestComparisonWinner) {
  if (winner === 'LATEST') {
    return (
      <span className="inline-flex items-center gap-1 text-theme-success font-semibold whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
        <span>Latest</span>
      </span>
    );
  }
  if (winner === 'OLD') {
    return (
      <span className="inline-flex items-center gap-1 text-theme-warning font-semibold whitespace-nowrap">
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span>Old</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-theme-dim font-medium whitespace-nowrap">
      <MinusCircle className="w-3.5 h-3.5 shrink-0" />
      <span>Tie</span>
    </span>
  );
}

function renderOutcomeLabel(outcome: 'WON' | 'LOST' | 'VOID' | 'PENDING') {
  if (outcome === 'WON') {
    return (
      <span className="inline-flex items-center gap-1 text-theme-success font-semibold text-2xs whitespace-nowrap">
        <CheckCircle2 className="w-3 h-3 shrink-0" />
        <span>Hit</span>
      </span>
    );
  }
  if (outcome === 'LOST') {
    return (
      <span className="inline-flex items-center gap-1 text-theme-danger font-semibold text-2xs whitespace-nowrap">
        <XCircle className="w-3 h-3 shrink-0" />
        <span>Miss</span>
      </span>
    );
  }
  if (outcome === 'VOID') {
    return (
      <span className="inline-flex items-center gap-1 text-theme-dim font-medium text-2xs whitespace-nowrap">
        <MinusCircle className="w-3 h-3 shrink-0" />
        <span>Void</span>
      </span>
    );
  }
  return <span className="text-theme-dim text-2xs whitespace-nowrap">Pending</span>;
}

function renderVerdictLabel(verdict: BacktestMatchVerdict) {
  switch (verdict) {
    case 'LATEST_BETTER':
      return (
        <span className="inline-flex items-center gap-1 text-theme-success font-semibold text-xs whitespace-nowrap">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          <span>Latest better</span>
        </span>
      );
    case 'OLD_BETTER':
      return (
        <span className="inline-flex items-center gap-1 text-theme-danger font-semibold text-xs whitespace-nowrap">
          <XCircle className="w-3.5 h-3.5 shrink-0" />
          <span>Old better</span>
        </span>
      );
    case 'BOTH_WON':
      return <span className="text-theme-main text-xs font-medium whitespace-nowrap">Both hit</span>;
    case 'BOTH_LOST':
      return <span className="text-theme-sub text-xs font-medium whitespace-nowrap">Both missed</span>;
    case 'VOID':
      return <span className="text-theme-dim text-xs whitespace-nowrap">Void</span>;
    default:
      return <span className="text-theme-dim text-xs whitespace-nowrap">Pending</span>;
  }
}

export const BacktestComparisonSection: React.FC<BacktestComparisonSectionProps> = ({
  isLoadDataEnabled = true,
  isLoadDataBlocked = false,
  onShowToast,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploadedPayload, setUploadedPayload] = useState<CompactedBacktestPayload | null>(null);
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [uploadedFileMeta, setUploadedFileMeta] = useState<{
    originalBytes: number;
    uploadBytes: number;
    totalInFile: number;
  } | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [useMelbetOdds, setUseMelbetOdds] = useState(true);
  const [useCalibration, setUseCalibration] = useState(true);
  const [maxMatches, setMaxMatches] = useState<number>(250);
  const [engineProfileId, setEngineProfileId] = useState<EngineProfileId>(DEFAULT_ENGINE_PROFILE_ID);

  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<BacktestComparisonReport | null>(null);

  const [matchFilter, setMatchFilter] = useState<MatchFilterMode>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({});

  const sqliteBlocked = isLoadDataBlocked || !isLoadDataEnabled;

  const runComparison = async (opts: {
    payload?: CompactedBacktestPayload;
    useSavedHistory?: boolean;
    label?: string;
    originalBytes?: number;
  }) => {
    if (sqliteBlocked) {
      setError('Turn on Load Data (SQLite DB) before running a backtest comparison.');
      return;
    }
    setError(null);
    setIsRunning(true);
    try {
      let payloadToSend: any = opts.payload;
      if (opts.payload && !opts.useSavedHistory) {
        const bundle = buildBacktestUploadPayload(opts.payload, maxMatches);
        payloadToSend = bundle.payload;
        setUploadedFileMeta((prev) => ({
          originalBytes: opts.originalBytes ?? prev?.originalBytes ?? bundle.serializedBytes,
          uploadBytes: bundle.serializedBytes,
          totalInFile: opts.payload!.sourceTotalInFile,
        }));
      }
      const res = await EngineService.runBacktestComparison({
        payload: payloadToSend,
        useSavedHistory: opts.useSavedHistory,
        sourceLabel: opts.label,
        useMelbetOdds,
        useCalibration,
        maxMatches,
        engineProfileId,
      });
      if (!res.success) {
        setError(res.error || 'Backtest comparison failed.');
        onShowToast?.(res.error || 'Backtest comparison failed.', 'danger');
      } else {
        setReport(res);
        setMatchFilter('ALL');
        setCurrentPage(1);
        setExpandedKeys({});
        const winnerMsg =
          res.summary.overallWinner === 'LATEST'
            ? 'Latest engine performed better'
            : res.summary.overallWinner === 'OLD'
            ? 'Old export performed better'
            : 'Both versions tied';
        onShowToast?.(
          `Backtest complete (${res.summary.settledCount} settled) — ${winnerMsg}.`,
          'success'
        );
      }
    } catch (err: any) {
      const msg = err?.message || 'Unexpected error while running backtest.';
      setError(msg);
      onShowToast?.(msg, 'danger');
    } finally {
      setIsRunning(false);
    }
  };

  const handleFileSelected = async (file: File) => {
    setError(null);
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.json')) {
      setError('Please select a JSON (.json) prediction history export file.');
      return;
    }
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const compacted = compactBacktestExportPayload(parsed);
      if (!compacted) {
        setError('Invalid JSON format or empty file: expected predictions, fixtures, or evaluated records.');
        return;
      }
      setUploadedPayload(compacted);
      setUploadedFileName(file.name);
      await runComparison({ payload: compacted, label: file.name, originalBytes: file.size });
    } catch (err: any) {
      if (err instanceof SyntaxError) {
        setError('Selected file could not be parsed as valid JSON.');
      } else {
        setError(err?.message || 'Failed to read or compact the selected file.');
      }
    }
  };

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await handleFileSelected(file);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      await handleFileSelected(file);
    }
  };

  const handleDownloadReport = () => {
    if (!report) return;
    try {
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const profileSlug = report.options.engineProfileId || 'baseline';
      a.download = `backtest_comparison_${profileSlug}_${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      onShowToast?.('Failed to download comparison JSON.', 'danger');
    }
  };

  const filteredMatches = useMemo(() => {
    if (!report) return [];
    const q = searchQuery.trim().toLowerCase();
    return report.comparisons.filter((row) => {
      if (matchFilter === 'LATEST_BETTER' && row.verdict !== 'LATEST_BETTER') return false;
      if (matchFilter === 'OLD_BETTER' && row.verdict !== 'OLD_BETTER') return false;
      if (matchFilter === 'PICK_CHANGED' && !row.pickChanged) return false;
      if (
        matchFilter === 'BTTS_DIFF' &&
        (row.bttsDelta === null || Math.abs(row.bttsDelta) < 0.01)
      ) {
        return false;
      }
      if (matchFilter === 'BOTH_WON' && row.verdict !== 'BOTH_WON') return false;
      if (matchFilter === 'BOTH_LOST' && row.verdict !== 'BOTH_LOST') return false;
      if (matchFilter === 'PENDING' && row.verdict !== 'PENDING') return false;

      if (q) {
        const hay = `${row.homeTeam} ${row.awayTeam} ${row.leagueName} ${row.league} ${row.oldTipName} ${row.latestTipName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [report, matchFilter, searchQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredMatches.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const pagedMatches = filteredMatches.slice(startIdx, startIdx + pageSize);

  const toggleExpand = (key: string) => {
    setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const oneX2Summary = report?.markets.find((m) => m.key === '1X2');
  const bttsSummary = report?.markets.find((m) => m.key === 'BTTS');
  const o25Summary = report?.markets.find((m) => m.key === 'OVER_25');

  const filterButtons: Array<{ id: MatchFilterMode; label: string; count?: number }> = report
    ? [
        { id: 'ALL', label: 'All', count: report.comparisons.length },
        { id: 'LATEST_BETTER', label: 'Latest better', count: report.summary.latestBetterCount },
        { id: 'OLD_BETTER', label: 'Old better', count: report.summary.oldBetterCount },
        { id: 'PICK_CHANGED', label: 'Pick changed', count: report.summary.pickChangedCount },
        { id: 'BTTS_DIFF', label: 'BTTS shifted' },
        { id: 'BOTH_WON', label: 'Both hit', count: report.summary.bothWonCount },
        { id: 'BOTH_LOST', label: 'Both missed', count: report.summary.bothLostCount },
        ...(report.summary.pendingCount > 0
          ? [{ id: 'PENDING' as const, label: 'Pending', count: report.summary.pendingCount }]
          : []),
      ]
    : [];

  return (
    <div className="space-y-4 font-sans">
      <input
        type="file"
        ref={fileInputRef}
        accept=".json,application/json"
        onChange={handleFileInputChange}
        className="hidden"
        aria-hidden="true"
      />

      {/* Setup & Upload Panel */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!isDragging) setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        className={`rounded-2xl border bg-theme-card p-4 transition-colors duration-150 ${
          isDragging ? 'border-theme-primary bg-theme-primary-subtle/30' : 'border-theme-subdued'
        }`}
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="min-w-0">
            <SectionHeader
              title="Version Backtest Compare"
              icon={<GitCompare className="w-4 h-4" />}
              size="sm"
            />
            <p className="text-xs text-theme-sub mt-1 leading-relaxed">
              Upload an exported prediction history JSON from an older engine version. The latest engine re-runs each match causally against prior results and compares both versions to the actual scores.
            </p>
            {uploadedFileName && (
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-2xs text-theme-dim">
                <span className="truncate font-medium text-theme-main">{uploadedFileName}</span>
                {uploadedFileMeta && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums whitespace-nowrap">
                      {uploadedFileMeta.originalBytes > uploadedFileMeta.uploadBytes * 1.1
                        ? `${fmtBytes(uploadedFileMeta.originalBytes)} → ${fmtBytes(uploadedFileMeta.uploadBytes)}`
                        : fmtBytes(uploadedFileMeta.uploadBytes)}
                      {` · ${uploadedFileMeta.totalInFile.toLocaleString()} rows`}
                    </span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => {
                    setUploadedPayload(null);
                    setUploadedFileName(null);
                    setUploadedFileMeta(null);
                    setReport(null);
                  }}
                  className="text-theme-sub hover:text-theme-main cursor-pointer underline-offset-2 hover:underline whitespace-nowrap"
                >
                  Clear file
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 flex-wrap shrink-0">
            <Button
              variant="inverse"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              disabled={isRunning || sqliteBlocked}
            >
              <Upload className="w-3.5 h-3.5 shrink-0" />
              <span>{uploadedFileName ? 'Choose Different JSON' : 'Upload Export JSON'}</span>
            </Button>

            {uploadedPayload ? (
              <Button
                variant="primary"
                size="sm"
                onClick={() => runComparison({ payload: uploadedPayload, label: uploadedFileName || 'Uploaded Export' })}
                disabled={isRunning || sqliteBlocked}
              >
                <Play className="w-3.5 h-3.5 shrink-0" />
                <span>{isRunning ? 'Running...' : 'Re-run Comparison'}</span>
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => runComparison({ useSavedHistory: true, label: 'Saved Prediction History (DB)' })}
                disabled={isRunning || sqliteBlocked}
              >
                <Play className="w-3.5 h-3.5 shrink-0" />
                <span>{isRunning ? 'Running...' : 'Compare Saved History'}</span>
              </Button>
            )}

            {report && (
              <Button
                variant="secondary"
                size="sm"
                onClick={handleDownloadReport}
                disabled={isRunning}
                title="Download comparison report as JSON"
              >
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span>Export Diff</span>
              </Button>
            )}
          </div>
        </div>

        {/* Options Row */}
        <div className="mt-3 pt-3 border-t border-theme-subdued flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-theme-sub">
          <label className="inline-flex items-center gap-2 cursor-pointer select-none whitespace-nowrap">
            <input
              type="checkbox"
              checked={useMelbetOdds}
              onChange={(e) => setUseMelbetOdds(e.target.checked)}
              className="w-3.5 h-3.5 rounded accent-emerald-500 cursor-pointer"
            />
            <span>Include Melbet odds</span>
          </label>

          <label className="inline-flex items-center gap-2 cursor-pointer select-none whitespace-nowrap">
            <input
              type="checkbox"
              checked={useCalibration}
              onChange={(e) => setUseCalibration(e.target.checked)}
              className="w-3.5 h-3.5 rounded accent-emerald-500 cursor-pointer"
            />
            <span>Apply live calibration</span>
          </label>

          <div className="inline-flex items-center gap-2 whitespace-nowrap">
            <span className="text-theme-dim">Engine profile</span>
            <Select
              selectSize="xs"
              value={engineProfileId}
              onChange={(e) => setEngineProfileId(e.target.value as EngineProfileId)}
              aria-label="Engine profile for backtest comparison"
            >
              {ENGINE_PROFILE_LIST.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.label}
                </option>
              ))}
            </Select>
          </div>

          <div className="inline-flex items-center gap-2 whitespace-nowrap">
            <span className="text-theme-dim">Match limit</span>
            <Select
              selectSize="xs"
              value={maxMatches}
              onChange={(e) => setMaxMatches(Number(e.target.value))}
              aria-label="Maximum matches to re-run"
              className="tabular-nums"
            >
              <option value={50}>50 matches</option>
              <option value={100}>100 matches</option>
              <option value={250}>250 matches</option>
              <option value={500}>500 matches</option>
            </Select>
          </div>
        </div>
        {report && report.options.engineProfileId && report.options.engineProfileId !== engineProfileId && (
          <div className="mt-2 text-2xs text-theme-warning flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>
              Profile selection changed since the last run ({report.summary.engineProfileLabel || report.options.engineProfileId}). Re-run comparison to inspect the new profile.
            </span>
          </div>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/25 text-theme-danger text-sm flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span className="break-words">{error}</span>
          </div>
          <button
            type="button"
            onClick={() => setError(null)}
            className="w-6 h-6 inline-flex items-center justify-center rounded-lg hover:bg-rose-500/15 cursor-pointer shrink-0"
            aria-label="Dismiss error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {isRunning && (
        <LoadingState
          label="Re-running latest engine causally across exported matches..."
          minHeight="min-h-[12rem]"
        />
      )}

      {!isRunning && !report && !error && (
        <EmptyState
          icon={<GitCompare className="w-5 h-5" />}
          title="No backtest comparison run yet"
          description="Drop or upload a JSON file exported from Prediction History to measure whether the latest prediction engine outperforms the older version against actual scores."
          actions={
            <div className="flex items-center gap-2 flex-wrap justify-center">
              <Button
                variant="inverse"
                size="sm"
                onClick={() => fileInputRef.current?.click()}
                disabled={sqliteBlocked}
              >
                <Upload className="w-3.5 h-3.5 shrink-0" />
                <span>Upload Export JSON</span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => runComparison({ useSavedHistory: true, label: 'Saved Prediction History (DB)' })}
                disabled={sqliteBlocked}
              >
                <span>Compare Saved History</span>
              </Button>
            </div>
          }
        />
      )}

      {!isRunning && report && (
        <>
          {/* Verdict Summary Strip */}
          <div className="rounded-2xl border border-theme-subdued bg-theme-card p-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2.5 flex-wrap">
                  <span className="text-sm sm:text-base font-semibold text-theme-main">
                    {report.summary.overallWinner === 'LATEST'
                      ? 'Latest engine outperformed the old version'
                      : report.summary.overallWinner === 'OLD'
                      ? 'Old export outperformed the latest re-run'
                      : 'Both versions performed evenly'}
                  </span>
                  {renderWinnerLabel(report.summary.overallWinner)}
                </div>
                <p className="text-xs text-theme-sub mt-1 leading-relaxed">
                  {report.summary.verdictReason}
                </p>
              </div>
              <div className="text-2xs text-theme-dim tabular-nums whitespace-nowrap shrink-0 flex items-center gap-1.5 flex-wrap sm:justify-end">
                <span>{report.summary.settledCount} settled</span>
                <span aria-hidden="true">·</span>
                <span>{report.summary.pickChangedCount} picks changed</span>
                <span aria-hidden="true">·</span>
                <span>{(report.summary.elapsedMs / 1000).toFixed(2)}s</span>
              </div>
            </div>

            <div className="mt-3 pt-3 border-t border-theme-subdued flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-theme-sub tabular-nums">
              <span>
                Source: <span className="text-theme-main font-medium">{report.sourceLabel}</span>
              </span>
              {report.summary.engineProfileLabel && (
                <>
                  <span aria-hidden="true" className="text-theme-dim">·</span>
                  <span>
                    Profile: <span className="text-theme-main font-medium">{report.summary.engineProfileLabel}</span>
                  </span>
                </>
              )}
              <span aria-hidden="true" className="text-theme-dim">·</span>
              <span>
                Latest better: <span className="text-theme-success font-semibold">{report.summary.latestBetterCount}</span>
              </span>
              <span aria-hidden="true" className="text-theme-dim">·</span>
              <span>
                Old better: <span className="text-theme-danger font-semibold">{report.summary.oldBetterCount}</span>
              </span>
              <span aria-hidden="true" className="text-theme-dim">·</span>
              <span>
                Both hit: <span className="text-theme-main font-medium">{report.summary.bothWonCount}</span>
              </span>
              <span aria-hidden="true" className="text-theme-dim">·</span>
              <span>
                Both missed: <span className="text-theme-sub font-medium">{report.summary.bothLostCount}</span>
              </span>
              {report.summary.h2hBttsActiveCount > 0 && (
                <>
                  <span aria-hidden="true" className="text-theme-dim">·</span>
                  <span>
                    2-season H2H BTTS active: <span className="text-theme-main font-medium">{report.summary.h2hBttsActiveCount}</span>
                  </span>
                </>
              )}
              {report.summary.truncatedCount > 0 && (
                <>
                  <span aria-hidden="true" className="text-theme-dim">·</span>
                  <span>{report.summary.truncatedCount} older rows excluded by match limit</span>
                </>
              )}
            </div>
          </div>

          {/* KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
            <StatTile
              surface="card"
              label="Primary Pick Accuracy"
              value={`${report.summary.latestAccuracyPct.toFixed(1)}%`}
              subValue={`vs ${report.summary.oldAccuracyPct.toFixed(1)}% (${report.summary.accuracyDeltaPct >= 0 ? '+' : ''}${report.summary.accuracyDeltaPct.toFixed(1)}%)`}
              tone={
                report.summary.accuracyDeltaPct > 0
                  ? 'accent'
                  : report.summary.accuracyDeltaPct < 0
                  ? 'danger'
                  : 'default'
              }
            />
            <StatTile
              surface="card"
              label="1X2 Log-Loss (lower better)"
              value={oneX2Summary && oneX2Summary.settledCount > 0 ? oneX2Summary.latestLogLoss.toFixed(4) : '—'}
              subValue={
                oneX2Summary && oneX2Summary.settledCount > 0
                  ? `old ${oneX2Summary.oldLogLoss.toFixed(4)} (${fmtSignedNum(oneX2Summary.logLossDelta)})`
                  : 'No 1X2 baseline'
              }
              tone={
                oneX2Summary && oneX2Summary.settledCount > 0 && oneX2Summary.logLossDelta < -0.0005
                  ? 'accent'
                  : oneX2Summary && oneX2Summary.settledCount > 0 && oneX2Summary.logLossDelta > 0.0005
                  ? 'danger'
                  : 'default'
              }
            />
            <StatTile
              surface="card"
              label="BTTS Brier Score (lower better)"
              value={bttsSummary && bttsSummary.settledCount > 0 ? bttsSummary.latestBrier.toFixed(4) : '—'}
              subValue={
                bttsSummary && bttsSummary.settledCount > 0
                  ? `old ${bttsSummary.oldBrier.toFixed(4)} (${fmtSignedNum(bttsSummary.brierDelta)})`
                  : 'Not in old export'
              }
              tone={
                bttsSummary && bttsSummary.settledCount > 0 && bttsSummary.brierDelta < -0.0005
                  ? 'accent'
                  : bttsSummary && bttsSummary.settledCount > 0 && bttsSummary.brierDelta > 0.0005
                  ? 'danger'
                  : 'default'
              }
            />
            <StatTile
              surface="card"
              label="Over / Under 2.5 Accuracy"
              value={o25Summary && o25Summary.settledCount > 0 ? `${o25Summary.latestAccuracyPct.toFixed(1)}%` : '—'}
              subValue={
                o25Summary && o25Summary.settledCount > 0
                  ? `old ${o25Summary.oldAccuracyPct.toFixed(1)}% (${o25Summary.accuracyDeltaPct >= 0 ? '+' : ''}${o25Summary.accuracyDeltaPct.toFixed(1)}%)`
                  : 'Not in old export'
              }
              tone={
                o25Summary && o25Summary.settledCount > 0 && o25Summary.accuracyDeltaPct > 0
                  ? 'accent'
                  : o25Summary && o25Summary.settledCount > 0 && o25Summary.accuracyDeltaPct < 0
                  ? 'danger'
                  : 'default'
              }
            />
          </div>

          {/* Market-by-Market Table */}
          <div className="rounded-2xl border border-theme-subdued bg-theme-card overflow-hidden">
            <div className="px-4 py-3 border-b border-theme-subdued flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-theme-main">Market-by-Market Comparison</h3>
              <span className="text-2xs text-theme-dim">Lower Brier &amp; Log-Loss is better</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse min-w-[680px]">
                <thead>
                  <tr className="border-b border-theme-subdued text-theme-dim text-left">
                    <th className="py-2.5 px-4 font-medium">Market</th>
                    <th className="py-2.5 px-3 font-medium text-right">Settled</th>
                    <th className="py-2.5 px-3 font-medium text-right">Old Acc</th>
                    <th className="py-2.5 px-3 font-medium text-right">Latest Acc</th>
                    <th className="py-2.5 px-3 font-medium text-right">Δ Acc</th>
                    <th className="py-2.5 px-3 font-medium text-right">Old Brier</th>
                    <th className="py-2.5 px-3 font-medium text-right">Latest Brier</th>
                    <th className="py-2.5 px-3 font-medium text-right">Old Log-Loss</th>
                    <th className="py-2.5 px-3 font-medium text-right">Latest Log-Loss</th>
                    <th className="py-2.5 px-4 font-medium text-right">Better</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-theme-subdued">
                  {report.markets.map((m) => (
                    <tr key={m.key} className="hover:bg-theme-subtle/50 transition-colors">
                      <td className="py-2.5 px-4 font-medium text-theme-main whitespace-nowrap">{m.label}</td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-theme-sub">{m.settledCount}</td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-theme-sub">
                        {m.settledCount > 0 ? `${m.oldAccuracyPct.toFixed(1)}%` : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-theme-main font-semibold">
                        {m.settledCount > 0 ? `${m.latestAccuracyPct.toFixed(1)}%` : '—'}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right tabular-nums font-semibold ${
                          m.settledCount === 0
                            ? 'text-theme-dim'
                            : m.accuracyDeltaPct > 0
                            ? 'text-theme-success'
                            : m.accuracyDeltaPct < 0
                            ? 'text-theme-danger'
                            : 'text-theme-dim'
                        }`}
                      >
                        {m.settledCount > 0
                          ? `${m.accuracyDeltaPct > 0 ? '+' : ''}${m.accuracyDeltaPct.toFixed(1)}%`
                          : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-theme-sub">
                        {m.settledCount > 0 ? m.oldBrier.toFixed(4) : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-theme-main font-medium">
                        {m.settledCount > 0 ? m.latestBrier.toFixed(4) : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-theme-sub">
                        {m.settledCount > 0 ? m.oldLogLoss.toFixed(4) : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-theme-main font-medium">
                        {m.settledCount > 0 ? m.latestLogLoss.toFixed(4) : '—'}
                      </td>
                      <td className="py-2.5 px-4 text-right">
                        {m.settledCount > 0 ? renderWinnerLabel(m.winner) : <span className="text-theme-dim">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Match-by-Match Diff Table */}
          <div className="rounded-2xl border border-theme-subdued bg-theme-card overflow-hidden">
            <div className="p-3.5 border-b border-theme-subdued flex flex-col gap-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-theme-main">Match-by-Match Differences</h3>
                <div className="w-full sm:w-64">
                  <Input
                    inputSize="sm"
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setCurrentPage(1);
                    }}
                    placeholder="Search team, league, pick..."
                    leftIcon={<Search className="w-3.5 h-3.5" />}
                    onClear={() => {
                      setSearchQuery('');
                      setCurrentPage(1);
                    }}
                    aria-label="Search compared matches"
                  />
                </div>
              </div>

              <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
                {filterButtons.map((btn) => {
                  const active = matchFilter === btn.id;
                  return (
                    <button
                      key={btn.id}
                      type="button"
                      onClick={() => {
                        setMatchFilter(btn.id);
                        setCurrentPage(1);
                      }}
                      className={`px-2.5 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-150 tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                        active
                          ? 'bg-theme-subtle text-theme-main border border-theme-subdued'
                          : 'text-theme-sub hover:text-theme-main hover:bg-theme-subtle/50 border border-transparent'
                      }`}
                    >
                      {btn.label}
                      {btn.count !== undefined ? ` (${btn.count})` : ''}
                    </button>
                  );
                })}
              </div>
            </div>

            {pagedMatches.length === 0 ? (
              <div className="p-8 text-center text-xs text-theme-dim">
                No matches match the current filter.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs border-collapse min-w-[780px]">
                  <thead>
                    <tr className="border-b border-theme-subdued text-theme-dim text-left">
                      <th className="py-2.5 pl-4 pr-2 font-medium">Match &amp; Actual Result</th>
                      <th className="py-2.5 px-3 font-medium">Old Pick</th>
                      <th className="py-2.5 px-3 font-medium">Latest Pick</th>
                      <th className="py-2.5 px-3 font-medium text-right">BTTS (Old → Latest)</th>
                      <th className="py-2.5 px-3 font-medium text-right">1X2 Δ</th>
                      <th className="py-2.5 px-3 font-medium">Verdict</th>
                      <th className="py-2.5 pl-2 pr-4 font-medium w-8" aria-label="Expand details" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-theme-subdued">
                    {pagedMatches.map((row: BacktestMatchComparisonItem, idx: number) => {
                      const rowKey = `${row.fixtureId}_${row.matchDate}_${startIdx + idx}`;
                      const isExpanded = Boolean(expandedKeys[rowKey]);
                      const hasScore = row.actualHomeScore !== null && row.actualAwayScore !== null;
                      const max1x2Shift = Math.max(
                        Math.abs(row.latestHomeWinProb - row.oldHomeWinProb),
                        Math.abs(row.latestDrawProb - row.oldDrawProb),
                        Math.abs(row.latestAwayWinProb - row.oldAwayWinProb)
                      );
                      return (
                        <React.Fragment key={rowKey}>
                          <tr
                            onClick={() => toggleExpand(rowKey)}
                            className="hover:bg-theme-subtle/40 transition-colors cursor-pointer"
                          >
                            <td className="py-2.5 pl-4 pr-2 align-top">
                              <div className="flex items-center gap-1.5 font-medium text-theme-main">
                                <TeamName name={row.homeTeam} className="truncate max-w-[130px]" />
                                <span className="text-theme-dim text-2xs">vs</span>
                                <TeamName name={row.awayTeam} className="truncate max-w-[130px]" />
                              </div>
                              <div className="mt-0.5 text-2xs text-theme-dim tabular-nums flex items-center gap-1.5 flex-wrap">
                                <span>{row.matchDate}</span>
                                <span aria-hidden="true">·</span>
                                <span className="truncate max-w-[140px]">{row.leagueName}</span>
                                <span aria-hidden="true">·</span>
                                <span className={hasScore ? 'text-theme-main font-semibold' : ''}>
                                  {hasScore ? `FT ${row.actualHomeScore}-${row.actualAwayScore}` : 'Pending'}
                                </span>
                              </div>
                            </td>

                            <td className="py-2.5 px-3 align-top">
                              <div className="text-theme-main font-medium truncate max-w-[150px]">
                                {row.oldTipName}
                              </div>
                              <div className="mt-0.5 flex items-center gap-2 tabular-nums">
                                <span className="text-2xs text-theme-sub">{fmtPct(row.oldTipProb)}</span>
                                {renderOutcomeLabel(row.oldOutcome)}
                              </div>
                            </td>

                            <td className="py-2.5 px-3 align-top">
                              <div className="text-theme-main font-medium truncate max-w-[150px]">
                                {row.latestTipName}
                                {row.pickChanged && (
                                  <span className="ml-1.5 text-2xs text-theme-info font-normal">changed</span>
                                )}
                              </div>
                              <div className="mt-0.5 flex items-center gap-2 tabular-nums">
                                <span className="text-2xs text-theme-sub">{fmtPct(row.latestTipProb)}</span>
                                {renderOutcomeLabel(row.latestOutcome)}
                              </div>
                            </td>

                            <td className="py-2.5 px-3 text-right align-top tabular-nums">
                              <div className="inline-flex items-center justify-end gap-1 text-theme-main">
                                <span className="text-theme-sub">{fmtPct(row.oldBttsProb)}</span>
                                <ArrowRight className="w-3 h-3 text-theme-dim shrink-0" />
                                <span className="font-semibold">{fmtPct(row.latestBttsProb)}</span>
                              </div>
                              <div className="mt-0.5 text-2xs text-theme-dim">
                                {row.bttsDelta !== null ? (
                                  <span
                                    className={
                                      Math.abs(row.bttsDelta) >= 0.01
                                        ? row.bttsDelta > 0
                                          ? 'text-theme-info'
                                          : 'text-theme-warning'
                                        : ''
                                    }
                                  >
                                    {fmtSignedPct(row.bttsDelta)}
                                  </span>
                                ) : null}
                                {row.h2hBttsTotal ? (
                                  <span>
                                    {row.bttsDelta !== null ? ' · ' : ''}H2H {row.h2hBttsCount}/{row.h2hBttsTotal}
                                  </span>
                                ) : null}
                              </div>
                            </td>

                            <td className="py-2.5 px-3 text-right align-top tabular-nums text-theme-sub">
                              {fmtPct(max1x2Shift)}
                            </td>

                            <td className="py-2.5 px-3 align-top">
                              {renderVerdictLabel(row.verdict)}
                            </td>

                            <td className="py-2.5 pl-2 pr-4 align-top text-theme-dim">
                              {isExpanded ? (
                                <ChevronUp className="w-4 h-4" />
                              ) : (
                                <ChevronDown className="w-4 h-4" />
                              )}
                            </td>
                          </tr>

                          {isExpanded && (
                            <tr className="bg-theme-subtle/30">
                              <td colSpan={7} className="px-4 py-3 text-xs">
                                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                  <div>
                                    <div className="text-2xs font-semibold text-theme-dim mb-1.5">
                                      1X2 &amp; Expected Goals
                                    </div>
                                    <div className="space-y-1 tabular-nums text-theme-sub">
                                      <div className="flex justify-between">
                                        <span>Home Win</span>
                                        <span>
                                          {fmtPct(row.oldHomeWinProb)} → <strong className="text-theme-main">{fmtPct(row.latestHomeWinProb)}</strong>
                                        </span>
                                      </div>
                                      <div className="flex justify-between">
                                        <span>Draw</span>
                                        <span>
                                          {fmtPct(row.oldDrawProb)} → <strong className="text-theme-main">{fmtPct(row.latestDrawProb)}</strong>
                                        </span>
                                      </div>
                                      <div className="flex justify-between">
                                        <span>Away Win</span>
                                        <span>
                                          {fmtPct(row.oldAwayWinProb)} → <strong className="text-theme-main">{fmtPct(row.latestAwayWinProb)}</strong>
                                        </span>
                                      </div>
                                      <div className="flex justify-between">
                                        <span>Expected Goals</span>
                                        <span>
                                          {row.oldHomeXG !== null && row.oldAwayXG !== null
                                            ? `${row.oldHomeXG.toFixed(2)}-${row.oldAwayXG.toFixed(2)}`
                                            : '—'}{' '}
                                          → <strong className="text-theme-main">{row.latestHomeXG.toFixed(2)}-{row.latestAwayXG.toFixed(2)}</strong>
                                        </span>
                                      </div>
                                    </div>
                                  </div>

                                  <div>
                                    <div className="text-2xs font-semibold text-theme-dim mb-1.5">
                                      Goals &amp; BTTS Markets
                                    </div>
                                    <div className="space-y-1 tabular-nums text-theme-sub">
                                      <div className="flex justify-between">
                                        <span>Over 1.5</span>
                                        <span>
                                          {fmtPct(row.oldOver15Prob)} → <strong className="text-theme-main">{fmtPct(row.latestOver15Prob)}</strong>
                                        </span>
                                      </div>
                                      <div className="flex justify-between">
                                        <span>Over 2.5</span>
                                        <span>
                                          {fmtPct(row.oldOver25Prob)} → <strong className="text-theme-main">{fmtPct(row.latestOver25Prob)}</strong>
                                        </span>
                                      </div>
                                      <div className="flex justify-between">
                                        <span>Over 3.5</span>
                                        <span>
                                          {fmtPct(row.oldOver35Prob)} → <strong className="text-theme-main">{fmtPct(row.latestOver35Prob)}</strong>
                                        </span>
                                      </div>
                                      <div className="flex justify-between">
                                        <span>BTTS Yes</span>
                                        <span>
                                          {fmtPct(row.oldBttsProb)} → <strong className="text-theme-main">{fmtPct(row.latestBttsProb)}</strong>
                                        </span>
                                      </div>
                                    </div>
                                  </div>

                                  <div>
                                    <div className="text-2xs font-semibold text-theme-dim mb-1.5">
                                      Same-Pick &amp; H2H BTTS Signal
                                    </div>
                                    <div className="space-y-1 tabular-nums text-theme-sub">
                                      <div className="flex justify-between">
                                        <span>Old pick under latest</span>
                                        <span className="text-theme-main font-medium">
                                          {row.latestProbForOldPick !== null
                                            ? `${fmtPct(row.latestProbForOldPick)} (${fmtSignedPct(row.probDeltaForOldPick)})`
                                            : '—'}
                                        </span>
                                      </div>
                                      <div className="flex justify-between">
                                        <span>2-season H2H BTTS</span>
                                        <span className="text-theme-main font-medium">
                                          {row.h2hBttsTotal
                                            ? `${row.h2hBttsCount}/${row.h2hBttsTotal} (${fmtPct(row.h2hBttsRate, 0)})`
                                            : 'None'}
                                        </span>
                                      </div>
                                      <div className="flex justify-between">
                                        <span>H2H BTTS shift</span>
                                        <span className="text-theme-main font-medium">
                                          {row.h2hBttsAdjustment !== undefined
                                            ? fmtSignedPct(row.h2hBttsAdjustment, 2)
                                            : '0.00%'}
                                        </span>
                                      </div>
                                      <div className="flex justify-between">
                                        <span>Inputs used</span>
                                        <span className="text-theme-main font-medium">
                                          {row.usedHistoricalCount} prior · {row.usedMelbetOdds ? 'Melbet odds' : 'Stats only'}
                                        </span>
                                      </div>
                                    </div>
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {filteredMatches.length > 0 && (
              <PaginationBar
                embedded
                currentPage={safePage}
                totalPages={totalPages}
                totalItems={filteredMatches.length}
                startIndex={startIdx + 1}
                endIndex={Math.min(startIdx + pageSize, filteredMatches.length)}
                pageSize={pageSize}
                onPageChange={setCurrentPage}
                onPageSizeChange={(size) => {
                  setPageSize(size);
                  setCurrentPage(1);
                }}
                itemLabel="matches"
              />
            )}
          </div>
        </>
      )}
    </div>
  );
};
