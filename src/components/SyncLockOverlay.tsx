import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Cpu,
  Database,
  WifiOff,
} from 'lucide-react';
import { SyncJobStepRecord } from '../core/types.js';
import { SyncJobState } from '../services/syncJobService.js';
import { Button, Card, ProgressBar } from './ui/index.js';

interface SyncLockOverlayProps {
  job: SyncJobState | null;
  onCancel?: (jobId: string) => void;
  title?: string;
  subtitle?: string;
}

const DEFAULT_FULL_STEP_TITLES = [
  'Database & Cache Preparation',
  'Stale Match Reconciliation',
  'Upcoming Fixtures & Schedule Discovery',
  'Historical Archives & League Results',
  'League Standings Tables',
  'H2H & Tactical Context',
  'Melbet Odds & Shot Telemetry',
  'Live Scores, Calibration & Predictions',
];

const DEFAULT_PREDICTION_STEP_TITLES = [
  'Reconcile Results & Query Slate',
  'Hydrate Odds, H2H & Tactical Context',
  'Calibrate, Predict & Warm Accumulators',
];

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function buildFallbackSteps(job: SyncJobState | null, isPredictionJob: boolean): SyncJobStepRecord[] {
  const titles = isPredictionJob ? DEFAULT_PREDICTION_STEP_TITLES : DEFAULT_FULL_STEP_TITLES;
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

    const actions =
      isCurrent && job?.currentStep
        ? [
            {
              id: 'current',
              text: job.currentStep,
              status: (job.status === 'FAILED' ? 'warn' : 'running') as 'warn' | 'running',
              timestamp: job.lastUpdatedAt || now,
            },
          ]
        : [];

    return {
      stepIndex: stepNumber,
      title: stepTitle,
      status,
      actions,
    };
  });
}

export const SyncLockOverlay: React.FC<SyncLockOverlayProps> = ({
  job,
  onCancel,
  title,
  subtitle,
}) => {
  const isPredictionJob = job?.jobType === 'PREDICTIONS';
  const displayTitle = title || (isPredictionJob ? 'Calculate Predictions' : 'Full Data Sync');
  const displaySubtitle =
    subtitle ||
    (isPredictionJob
      ? '3-stage odds hydration & Poisson probability engine'
      : '8-stage historical, schedule, standings & odds pipeline');

  const progress = Math.min(100, Math.max(0, Math.round(job?.progress ?? (isPredictionJob ? 10 : 5))));
  const totalSteps = job?.totalSteps || (isPredictionJob ? 3 : 8);
  const currentStepIndex = Math.min(totalSteps, Math.max(1, job?.stepIndex ?? 1));
  const isJobCompleted = job?.status === 'COMPLETED';
  const isJobFailed = job?.status === 'FAILED';

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!job?.startTime || isJobCompleted || isJobFailed || job?.status === 'CANCELLED') {
      return;
    }
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [job?.startTime, isJobCompleted, isJobFailed, job?.status]);

  const elapsedLabel = useMemo(() => {
    if (!job?.startTime) return '00:00';
    const end = job.endTime || nowMs;
    return formatElapsed(end - job.startTime);
  }, [job?.startTime, job?.endTime, nowMs]);

  const steps = useMemo<SyncJobStepRecord[]>(() => {
    if (Array.isArray(job?.steps) && job.steps.length > 0) {
      return job.steps;
    }
    return buildFallbackSteps(job, isPredictionJob);
  }, [job, isPredictionJob]);

  // Proportional fill inside the currently active stage segment
  const stepSlicePct = 100 / Math.max(1, steps.length);
  const activeStageFillPct = useMemo(() => {
    const startPct = (currentStepIndex - 1) * stepSlicePct;
    const raw = ((progress - startPct) / stepSlicePct) * 100;
    return Math.min(96, Math.max(12, Math.round(raw)));
  }, [currentStepIndex, progress, stepSlicePct]);

  // Streamlined active execution summary line: automatically overwrites previous step with the next one
  const activeSummaryText = useMemo(() => {
    if (isJobCompleted) {
      return job?.message || 'All pipeline stages completed successfully.';
    }
    if (isJobFailed) {
      return job?.error || 'Process encountered an error.';
    }
    const currentStep =
      steps.find((s) => s.stepIndex === currentStepIndex) ||
      steps.find((s) => s.status === 'running');
    const latestAction = currentStep?.actions?.[currentStep.actions.length - 1]?.text;
    const stepTitle = currentStep?.title || '';

    if (latestAction && latestAction !== stepTitle) {
      return `${stepTitle} — ${latestAction}`;
    }
    if (job?.currentStep) {
      return `${stepTitle ? `${stepTitle} — ` : ''}${job.currentStep}`;
    }
    return stepTitle || 'Executing pipeline stage...';
  }, [isJobCompleted, isJobFailed, job?.message, job?.error, job?.currentStep, currentStepIndex, steps]);

  return (
    <Card
      surface="default"
      padding="none"
      radius="2xl"
      className="relative w-full max-w-2xl mx-auto overflow-hidden panel-fade-enter z-30 my-1 shadow-theme-md"
    >
      {/* Top Header & Metrics Section */}
      <div className="p-3.5 sm:p-4 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg border border-theme-subdued bg-theme-subtle text-theme-primary flex items-center justify-center shrink-0 mt-0.5">
              {job?.connectionLost ? (
                <WifiOff className="w-4 h-4 text-theme-warning" aria-hidden="true" />
              ) : isPredictionJob ? (
                <Cpu className="w-4 h-4 text-theme-primary" aria-hidden="true" />
              ) : (
                <Database className="w-4 h-4 text-theme-primary" aria-hidden="true" />
              )}
            </div>
            <div className="min-w-0 space-y-0.5">
              <h3 className="text-sm sm:text-base font-semibold text-theme-main tracking-[-0.015em] truncate">
                {displayTitle}
              </h3>
              <p className="text-2xs sm:text-xs text-theme-sub flex items-center flex-wrap gap-x-2 gap-y-0.5 tabular-nums">
                <span>{displaySubtitle}</span>
                <span aria-hidden="true">·</span>
                <span>Elapsed {elapsedLabel}</span>
                {job?.resumedAt && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-theme-info font-medium">Reconnected</span>
                  </>
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <div className="text-right tabular-nums">
              <div className="text-lg sm:text-xl font-bold tracking-tight text-theme-main leading-none">
                {progress}%
              </div>
              <div className="text-2xs font-medium text-theme-dim mt-0.5">
                Step {currentStepIndex} of {totalSteps}
              </div>
            </div>
            {onCancel && !isJobCompleted && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onCancel(job?.id || '')}
                className="hover:text-theme-danger whitespace-nowrap shrink-0 text-xs py-1 px-2.5"
              >
                <span>Cancel</span>
              </Button>
            )}
          </div>
        </div>

        {job?.connectionLost && (
          <div className="w-full rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-theme-warning flex items-center gap-2">
            <WifiOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>
              {job.connectionStatusMessage ||
                'Connection interrupted — background server job is still running and will resume automatically.'}
            </span>
          </div>
        )}

        {/* Multi-Layer Progress Track with Per-Stage Segmented Strip */}
        <div className="space-y-1.5">
          <ProgressBar
            value={progress}
            size="md"
            trackSurface="subtle"
            animated={!job?.connectionLost && job?.status === 'RUNNING'}
            tone={job?.connectionLost ? 'warning' : isJobFailed ? 'danger' : 'primary'}
            milestones={totalSteps}
          />

          {/* Per-Stage Segmented Progress Ribbon */}
          <div
            className="grid gap-1"
            style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
            aria-label="Pipeline stage progress"
          >
            {steps.map((step) => {
              const isDone = step.status === 'done';
              const isRunning = step.status === 'running';
              const isSkipped = step.status === 'skipped';
              const isFailed = step.status === 'failed';

              return (
                <div
                  key={step.stepIndex}
                  title={`Step ${step.stepIndex}: ${step.title} (${step.status})`}
                  className={`h-1 rounded-[2px] overflow-hidden bg-theme-subtle ${
                    isRunning ? 'ring-1 ring-inset ring-theme-accent bg-theme-primary-subtle' : ''
                  }`}
                >
                  {isDone && <div className="h-full w-full bg-theme-primary" />}
                  {isSkipped && <div className="h-full w-full bg-theme-dim/40" />}
                  {isFailed && <div className="h-full w-full bg-theme-danger" />}
                  {isRunning && (
                    <div
                      className="h-full bg-theme-primary transition-[width] duration-300"
                      style={{ width: `${activeStageFillPct}%` }}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Live Tabular Metrics Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 border border-theme-subdued rounded-lg divide-y sm:divide-y-0 sm:divide-x divide-[var(--border-subdued)] bg-theme-subtle/30 text-xs">
          {isPredictionJob ? (
            <>
              <div className="px-2.5 py-1.5">
                <div className="text-[10px] text-theme-dim uppercase tracking-wider">Upcoming</div>
                <div className="text-xs sm:text-sm font-semibold tabular-nums text-theme-main mt-0.5">
                  {(job?.upcomingCount ?? 0).toLocaleString()}
                </div>
              </div>
              <div className="px-2.5 py-1.5">
                <div className="text-[10px] text-theme-dim uppercase tracking-wider">Predicted</div>
                <div className="text-xs sm:text-sm font-semibold tabular-nums text-theme-primary mt-0.5">
                  {(job?.matchesCount ?? 0).toLocaleString()}
                </div>
              </div>
              <div className="px-2.5 py-1.5">
                <div className="text-[10px] text-theme-dim uppercase tracking-wider">Skipped (&lt;70%)</div>
                <div className="text-xs sm:text-sm font-semibold tabular-nums text-theme-warning mt-0.5">
                  {(job?.skippedCount ?? 0).toLocaleString()}
                </div>
              </div>
              <div className="px-2.5 py-1.5">
                <div className="text-[10px] text-theme-dim uppercase tracking-wider">Stored Total</div>
                <div className="text-xs sm:text-sm font-semibold tabular-nums text-theme-main mt-0.5">
                  {(job?.predictionsCount ?? 0).toLocaleString()}
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="px-2.5 py-1.5">
                <div className="text-[10px] text-theme-dim uppercase tracking-wider">Historical</div>
                <div className="text-xs sm:text-sm font-semibold tabular-nums text-theme-main mt-0.5">
                  {(job?.matchesCount ?? 0).toLocaleString()}
                </div>
              </div>
              <div className="px-2.5 py-1.5">
                <div className="text-[10px] text-theme-dim uppercase tracking-wider">Upcoming</div>
                <div className="text-xs sm:text-sm font-semibold tabular-nums text-theme-primary mt-0.5">
                  {(job?.upcomingCount ?? 0).toLocaleString()}
                </div>
              </div>
              <div className="px-2.5 py-1.5">
                <div className="text-[10px] text-theme-dim uppercase tracking-wider">Live Scores</div>
                <div className="text-xs sm:text-sm font-semibold tabular-nums text-theme-main mt-0.5">
                  {(job?.livePredictionsCount ?? 0).toLocaleString()}
                </div>
              </div>
              <div className="px-2.5 py-1.5">
                <div className="text-[10px] text-theme-dim uppercase tracking-wider">Stage</div>
                <div className="text-xs sm:text-sm font-semibold tabular-nums text-theme-main mt-0.5">
                  {currentStepIndex} / {totalSteps}
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Streamlined Single-Line Execution Summary Overwriting In-Place with Success Icon */}
      <div className="border-t border-theme-subdued px-3.5 sm:px-4 py-2 bg-theme-subtle/40 flex items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className="font-semibold text-theme-dim shrink-0">
            {isJobCompleted ? 'Summary:' : `Step ${currentStepIndex}/${totalSteps}:`}
          </span>
          <span
            className="truncate text-theme-main font-medium"
            title={activeSummaryText}
          >
            {activeSummaryText}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0" title={isJobFailed ? 'Failed' : 'Status complete'}>
          {isJobFailed ? (
            <AlertTriangle className="w-4 h-4 text-theme-danger" aria-hidden="true" />
          ) : (
            <Check className="w-4 h-4 text-theme-success stroke-[2.5]" aria-hidden="true" />
          )}
        </div>
      </div>
    </Card>
  );
};
