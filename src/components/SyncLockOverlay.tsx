import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Cpu,
  Database,
  Loader2,
  SkipForward,
  WifiOff,
} from 'lucide-react';
import { SyncJobStepRecord } from '../core/types.js';
import { SyncJobState } from '../services/syncJobService.js';
import { Button } from './ui/index.js';

interface SyncLockOverlayProps {
  job: SyncJobState | null;
  onCancel?: (jobId: string) => void;
  title?: string;
  subtitle?: string;
}

const DEFAULT_FULL_STAGE_TITLES = [
  'Prepare & Reconcile',
  'Discover Schedules & History',
  'Enrich Odds, Context & Standings',
  'Calibrate, Predict & Index',
];

const DEFAULT_PREDICTION_STAGE_TITLES = [
  'Reconcile Results & Query Slate',
  'Hydrate Odds & H2H Context',
  'Calibrate, Predict & Warm Accumulators',
];

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatEta(etaSeconds?: number | null): string | null {
  if (etaSeconds === undefined || etaSeconds === null || !Number.isFinite(etaSeconds) || etaSeconds <= 0) {
    return null;
  }
  if (etaSeconds < 60) {
    return `~${Math.max(1, Math.round(etaSeconds))}s left`;
  }
  const mins = Math.floor(etaSeconds / 60);
  const secs = Math.round(etaSeconds % 60);
  return secs > 0 ? `~${mins}m ${String(secs).padStart(2, '0')}s left` : `~${mins}m left`;
}

function buildFallbackSteps(job: SyncJobState | null, isPredictionJob: boolean): SyncJobStepRecord[] {
  const titles = isPredictionJob ? DEFAULT_PREDICTION_STAGE_TITLES : DEFAULT_FULL_STAGE_TITLES;
  const total = job?.totalSteps || titles.length;
  const activeStep = Math.min(total, Math.max(1, job?.stepIndex ?? 1));
  const now = Date.now();

  return titles.slice(0, total).map((stepTitle, idx) => {
    const stepNumber = idx + 1;
    const isCompleted = job?.status === 'COMPLETED' || stepNumber < activeStep;
    const isCurrent = job?.status !== 'COMPLETED' && stepNumber === activeStep;
    const status: SyncJobStepRecord['status'] =
      job?.status === 'FAILED' && isCurrent
        ? 'failed'
        : isCompleted
        ? 'done'
        : isCurrent
        ? 'running'
        : 'pending';

    return {
      stepIndex: stepNumber,
      title: stepTitle,
      status,
      actions:
        isCurrent && job?.currentStep
          ? [
              {
                id: 'current',
                text: job.currentStep,
                status: job.status === 'FAILED' ? 'warn' : 'running',
                timestamp: job.lastUpdatedAt || now,
              },
            ]
          : [],
    };
  });
}

function getStageStatusLabel(step: SyncJobStepRecord): string {
  const hasWarn = step.actions?.some((a) => a.status === 'warn');
  if (step.status === 'done' && hasWarn) return 'Partial';
  switch (step.status) {
    case 'done':
      return 'Done';
    case 'running':
      return 'Running';
    case 'skipped':
      return 'Skipped';
    case 'failed':
      return 'Failed';
    default:
      return 'Queued';
  }
}

export const SyncLockOverlay: React.FC<SyncLockOverlayProps> = ({
  job,
  onCancel,
  title,
  subtitle,
}) => {
  const isPredictionJob = job?.jobType === 'PREDICTIONS';
  const displayTitle = title || (isPredictionJob ? 'Calculate Predictions' : 'Full Data Sync');
  // Only a blocking full reset keeps the detailed panel; everything else is a slim strip.
  const isBlockingReset = job?.mode === 'reset';

  const progress = Math.min(100, Math.max(0, Math.round(job?.progress ?? (isPredictionJob ? 10 : 4))));
  const totalSteps = job?.totalSteps || (isPredictionJob ? 3 : 4);
  const currentStepIndex = Math.min(totalSteps, Math.max(1, job?.stepIndex ?? 1));
  const isJobCompleted = job?.status === 'COMPLETED';
  const isJobFailed = job?.status === 'FAILED';
  const isRunning = !isJobCompleted && !isJobFailed && job?.status !== 'CANCELLED';

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [expandedStage, setExpandedStage] = useState<number | null>(null);
  const [showAllDetails, setShowAllDetails] = useState(false);

  useEffect(() => {
    if (!job?.startTime || !isRunning) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [job?.startTime, isRunning]);

  const elapsedLabel = useMemo(() => {
    if (!job?.startTime) return '00:00';
    return formatDuration((job.endTime || nowMs) - job.startTime);
  }, [job?.startTime, job?.endTime, nowMs]);

  const etaLabel = useMemo(
    () => (isRunning && !job?.connectionLost ? formatEta(job?.etaSeconds) : null),
    [isRunning, job?.connectionLost, job?.etaSeconds]
  );

  const steps = useMemo<SyncJobStepRecord[]>(() => {
    if (Array.isArray(job?.steps) && job.steps.length > 0) return job.steps;
    return buildFallbackSteps(job, isPredictionJob);
  }, [job, isPredictionJob]);

  const hasAnyWarning = useMemo(
    () => steps.some((s) => s.actions?.some((a) => a.status === 'warn')),
    [steps]
  );

  const stageSlicePct = 100 / Math.max(1, steps.length);
  const activeStageFillPct = useMemo(() => {
    const startPct = (currentStepIndex - 1) * stageSlicePct;
    const raw = ((progress - startPct) / stageSlicePct) * 100;
    return Math.min(96, Math.max(10, Math.round(raw)));
  }, [currentStepIndex, progress, stageSlicePct]);

  const modeLabel =
    job?.mode === 'reset' ? 'Clean reset' : job?.mode === 'merge' ? 'Merge mode' : null;
  const displaySubtitle =
    subtitle ||
    (isBlockingReset
      ? 'Full reset in progress — rebuilding all data from scratch. This usually takes a few minutes; the app is paused until it finishes.'
      : isPredictionJob
      ? '3-stage database prediction engine'
      : `4-stage parallel sync${modeLabel ? ` · ${modeLabel}` : ''}`);

  const activeHeadline = useMemo(() => {
    if (isJobCompleted) return job?.message || 'All stages completed successfully.';
    if (isJobFailed) return job?.error || 'Sync ended with an error.';
    return job?.currentStep || 'Preparing pipeline stage...';
  }, [isJobCompleted, isJobFailed, job?.message, job?.error, job?.currentStep]);

  const metrics = useMemo(() => {
    if (isPredictionJob) {
      return [
        { label: 'Upcoming', value: job?.upcomingCount ?? 0, accent: false },
        { label: 'Predicted', value: job?.matchesCount ?? 0, accent: true },
        { label: 'Skipped (<70%)', value: job?.skippedCount ?? 0, accent: false },
        { label: 'Stored Total', value: job?.predictionsCount ?? 0, accent: false },
      ];
    }
    return [
      { label: 'Historical', value: job?.matchesCount ?? 0, accent: false },
      { label: 'Upcoming', value: job?.upcomingCount ?? 0, accent: false },
      { label: 'Odds Captured', value: job?.oddsCount ?? 0, accent: true },
      { label: 'Live', value: job?.livePredictionsCount ?? 0, accent: false },
    ];
  }, [isPredictionJob, job]);

  // Section 4.3: background jobs get a slim progress strip under the header —
  // the app must NOT be dimmed or blocked while they run. Only a blocking
  // full reset (job.mode === 'reset') keeps the detailed panel, and it must
  // say what is happening. NOTE: App.tsx still applies
  // `pointer-events-none opacity-40` to the main views while isProcessingActive
  // (App.tsx:2447,2508,2522,2535,2553) — that dimming has to be removed there
  // (parent-owned) for the strip to actually leave the app usable.
  if (!isBlockingReset) {
    return (
      <div
        role="status"
        aria-label={`${displayTitle} in progress`}
        className="sticky top-[3.25rem] z-30 w-full bg-theme-card border-b border-theme-subdued"
      >
        <div className="max-w-3xl mx-auto w-full px-4 py-2 flex items-center gap-3">
          <span className="inline-flex items-center gap-2 min-w-0 flex-1 text-xs font-medium text-theme-main truncate">
            {job?.connectionLost ? (
              <WifiOff className="w-3.5 h-3.5 text-theme-warning shrink-0" aria-hidden="true" />
            ) : (
              <Loader2 className="w-3.5 h-3.5 text-theme-primary animate-spin shrink-0" aria-hidden="true" />
            )}
            <span className="truncate" title={activeHeadline}>
              {displayTitle}: {activeHeadline}
            </span>
          </span>
          <span className="text-xs font-mono font-bold text-theme-main tabular-nums shrink-0">
            {progress}%
          </span>
          {etaLabel && (
            <span className="text-xs text-theme-dim tabular-nums shrink-0 hidden sm:inline">
              {etaLabel}
            </span>
          )}
          {onCancel && !isJobCompleted && (
            <Button
              variant="secondary"
              size="xs"
              onClick={() => onCancel(job?.id || '')}
              className="shrink-0"
            >
              Cancel
            </Button>
          )}
        </div>
        <div
          className="h-0.5 w-full bg-theme-subtle"
          role="progressbar"
          aria-valuenow={progress}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`${displayTitle} progress`}
        >
          <div
            className={`h-full transition-[width] duration-300 ease-out ${
              job?.connectionLost ? 'bg-amber-500' : isJobFailed ? 'bg-rose-500' : 'bg-theme-primary'
            }`}
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>
    );
  }

  const toggleStage = (stepIdx: number) => {
    setShowAllDetails(false);
    setExpandedStage((prev) => (prev === stepIdx ? null : stepIdx));
  };

  return (
    <section
      aria-label={displayTitle}
      className="relative w-full max-w-3xl mx-auto rounded-2xl border border-theme-subdued bg-theme-card text-theme-main shadow-theme-md overflow-hidden panel-fade-enter z-30 my-2"
    >
      {/* Header & Dominant Progress Anchor */}
      <div className="px-4 sm:px-6 pt-5 pb-4 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg border border-theme-subdued bg-theme-subtle text-theme-primary flex items-center justify-center shrink-0">
              {job?.connectionLost ? (
                <WifiOff className="w-4 h-4 text-theme-warning" aria-hidden="true" />
              ) : isPredictionJob ? (
                <Cpu className="w-4 h-4" aria-hidden="true" />
              ) : (
                <Database className="w-4 h-4" aria-hidden="true" />
              )}
            </div>
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-semibold tracking-[-0.02em] text-theme-main truncate">
                {displayTitle}
              </h2>
              <p className="text-xs text-theme-sub mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
                <span>{displaySubtitle}</span>
                <span aria-hidden="true">·</span>
                <span>Elapsed {elapsedLabel}</span>
                {etaLabel && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{etaLabel}</span>
                  </>
                )}
                {job?.resumedAt && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-theme-info font-medium">Resumed</span>
                  </>
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <div className="text-right tabular-nums">
              <div className="text-xl sm:text-2xl font-bold leading-none tracking-tight text-theme-main">
                {progress}%
              </div>
              <div className="text-[11px] font-medium text-theme-dim mt-1 whitespace-nowrap">
                Stage {currentStepIndex} of {totalSteps}
              </div>
            </div>
            {onCancel && !isJobCompleted && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onCancel(job?.id || '')}
                className="whitespace-nowrap shrink-0 hover:text-theme-danger"
              >
                Cancel
              </Button>
            )}
          </div>
        </div>

        {/* Connection Interruption Notice */}
        {job?.connectionLost && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-theme-warning flex items-center gap-2">
            <WifiOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>
              {job.connectionStatusMessage ||
                'Connection interrupted — the server sync continues in the background and will reconnect automatically.'}
            </span>
          </div>
        )}

        {/* Unified Progress Track + Segmented Stage Ribbon */}
        <div className="space-y-2">
          <div
            className="h-2 w-full rounded-full bg-theme-subtle overflow-hidden"
            role="progressbar"
            aria-valuenow={progress}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={`${displayTitle} progress`}
          >
            <div
              className={`h-full rounded-full transition-[width] duration-300 ease-out ${
                job?.connectionLost
                  ? 'bg-amber-500'
                  : isJobFailed
                  ? 'bg-rose-500'
                  : 'bg-theme-primary'
              }`}
              style={{ width: `${progress}%` }}
            />
          </div>

          <div
            className="grid gap-1.5"
            style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
            aria-hidden="true"
          >
            {steps.map((step) => {
              const hasWarn = step.actions?.some((a) => a.status === 'warn');
              return (
                <div
                  key={step.stepIndex}
                  className="h-1 rounded-full bg-theme-subtle overflow-hidden"
                >
                  {step.status === 'done' && (
                    <div className={`h-full w-full ${hasWarn ? 'bg-amber-500' : 'bg-theme-primary'}`} />
                  )}
                  {step.status === 'skipped' && <div className="h-full w-full bg-theme-dim/40" />}
                  {step.status === 'failed' && <div className="h-full w-full bg-rose-500" />}
                  {step.status === 'running' && (
                    <div
                      className="h-full bg-theme-primary transition-[width] duration-300 ease-out"
                      style={{ width: `${activeStageFillPct}%` }}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Hairline-Divided Tabular Metrics Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 border-y border-theme-subdued divide-y sm:divide-y-0 sm:divide-x divide-[var(--border-subdued)]">
          {metrics.map((m) => (
            <div key={m.label} className="px-3 py-2.5">
              <div className="text-[11px] font-medium text-theme-dim">{m.label}</div>
              <div
                className={`text-sm sm:text-base font-semibold tabular-nums mt-0.5 ${
                  m.accent ? 'text-theme-primary' : 'text-theme-main'
                }`}
              >
                {m.value.toLocaleString()}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* 4-Stage Pipeline Ledger (Single-Elevation Hairline Rows) */}
      <div className="border-t border-theme-subdued divide-y divide-[var(--border-subdued)]">
        {steps.map((step) => {
          const isDone = step.status === 'done';
          const isActive = step.status === 'running';
          const isFailed = step.status === 'failed';
          const isSkipped = step.status === 'skipped';
          const hasWarn = step.actions?.some((a) => a.status === 'warn');
          const actions = Array.isArray(step.actions) ? step.actions : [];
          const latestAction = actions.length > 0 ? actions[actions.length - 1] : null;
          const isExpanded =
            actions.length > 0 &&
            (showAllDetails || expandedStage === step.stepIndex || (expandedStage === null && isActive));
          const durationMs = step.startedAt
            ? (step.completedAt || nowMs) - step.startedAt
            : null;
          const statusLabel = getStageStatusLabel(step);

          return (
            <div
              key={step.stepIndex}
              className={isActive ? 'bg-theme-subtle/40' : 'bg-transparent'}
            >
              <button
                type="button"
                onClick={() => actions.length > 0 && toggleStage(step.stepIndex)}
                disabled={actions.length === 0}
                aria-expanded={actions.length > 0 ? isExpanded : undefined}
                className={`w-full px-4 sm:px-6 py-3 flex items-center justify-between gap-3 text-left transition-colors ${
                  actions.length > 0 ? 'hover:bg-theme-subtle/60 cursor-pointer' : 'cursor-default'
                }`}
              >
                <div className="flex items-start gap-3 min-w-0 flex-1">
                  <div className="w-5 h-5 mt-0.5 flex items-center justify-center shrink-0">
                    {isDone && !hasWarn && (
                      <Check className="w-4 h-4 text-theme-success stroke-[2.5]" aria-hidden="true" />
                    )}
                    {isDone && hasWarn && (
                      <AlertTriangle className="w-4 h-4 text-theme-warning" aria-hidden="true" />
                    )}
                    {isActive && (
                      <Loader2 className="w-4 h-4 text-theme-primary animate-spin" aria-hidden="true" />
                    )}
                    {isSkipped && (
                      <SkipForward className="w-3.5 h-3.5 text-theme-dim" aria-hidden="true" />
                    )}
                    {isFailed && (
                      <AlertTriangle className="w-4 h-4 text-theme-danger" aria-hidden="true" />
                    )}
                    {step.status === 'pending' && (
                      <span className="text-xs font-medium text-theme-dim tabular-nums">
                        {String(step.stepIndex).padStart(2, '0')}
                      </span>
                    )}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div
                      className={`text-xs sm:text-sm font-semibold truncate ${
                        step.status === 'pending' ? 'text-theme-dim' : 'text-theme-main'
                      }`}
                    >
                      {String(step.stepIndex).padStart(2, '0')}. {step.title}
                    </div>
                    {!isExpanded && latestAction && (
                      <div className="text-[11px] text-theme-sub truncate mt-0.5">
                        {latestAction.text}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-3 shrink-0 tabular-nums">
                  {durationMs !== null && durationMs >= 0 && (
                    <span className="text-[11px] text-theme-dim hidden sm:inline">
                      {formatDuration(durationMs)}
                    </span>
                  )}
                  <span
                    className={`text-[11px] font-medium whitespace-nowrap ${
                      isFailed
                        ? 'text-theme-danger'
                        : isDone && hasWarn
                        ? 'text-theme-warning'
                        : isDone
                        ? 'text-theme-success'
                        : isActive
                        ? 'text-theme-primary'
                        : 'text-theme-dim'
                    }`}
                  >
                    {statusLabel}
                  </span>
                  {actions.length > 0 && (
                    isExpanded ? (
                      <ChevronUp className="w-3.5 h-3.5 text-theme-dim" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5 text-theme-dim" aria-hidden="true" />
                    )
                  )}
                </div>
              </button>

              {isExpanded && actions.length > 0 && (
                <div className="pl-12 pr-4 sm:pr-6 pb-3 space-y-1.5">
                  {actions.map((action) => (
                    <div
                      key={action.id}
                      className="flex items-center justify-between gap-3 text-xs text-theme-sub"
                    >
                      <span className="truncate">{action.text}</span>
                      <span
                        className={`text-[11px] shrink-0 whitespace-nowrap ${
                          action.status === 'warn'
                            ? 'text-theme-warning'
                            : action.status === 'done'
                            ? 'text-theme-success'
                            : action.status === 'running'
                            ? 'text-theme-primary'
                            : 'text-theme-dim'
                        }`}
                      >
                        {action.status === 'warn'
                          ? 'Partial'
                          : action.status === 'done'
                          ? 'Done'
                          : action.status === 'running'
                          ? 'Active'
                          : 'Skipped'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Quiet Footer Summary & Optional Details Toggle */}
      <div className="border-t border-theme-subdued bg-theme-subtle/30 px-4 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="min-w-0 flex-1 flex items-center gap-2 text-theme-sub">
          {isJobFailed ? (
            <AlertTriangle className="w-3.5 h-3.5 text-theme-danger shrink-0" aria-hidden="true" />
          ) : isJobCompleted && hasAnyWarning ? (
            <AlertTriangle className="w-3.5 h-3.5 text-theme-warning shrink-0" aria-hidden="true" />
          ) : isJobCompleted ? (
            <Check className="w-3.5 h-3.5 text-theme-success shrink-0" aria-hidden="true" />
          ) : (
            <Loader2 className="w-3.5 h-3.5 text-theme-primary animate-spin shrink-0" aria-hidden="true" />
          )}
          <span className="truncate text-theme-main font-medium" title={activeHeadline}>
            {activeHeadline}
          </span>
        </div>

        <div className="flex items-center gap-3 shrink-0 tabular-nums text-[11px] text-theme-dim">
          {typeof job?.memoryRssMB === 'number' && job.memoryRssMB > 0 && (
            <span>RAM {job.memoryRssMB} MB</span>
          )}
          <button
            type="button"
            onClick={() => {
              setExpandedStage(null);
              setShowAllDetails((prev) => !prev);
            }}
            className="text-theme-sub hover:text-theme-main font-medium underline-offset-2 hover:underline cursor-pointer whitespace-nowrap"
          >
            {showAllDetails ? 'Collapse stages' : 'Expand all'}
          </button>
        </div>
      </div>
    </section>
  );
};
