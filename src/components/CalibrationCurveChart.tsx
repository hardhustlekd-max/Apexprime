import React, { useMemo, useState } from 'react';
import { ComputedCalibrationBucket } from '../core/calibrationMetrics.js';

export interface CalibrationCurveChartProps {
  buckets: ComputedCalibrationBucket<any>[];
  expandedBucketId: string | null;
  onSelectBucket: (bucketId: string) => void;
  bestCalibratedBand: string | null;
  bestCalibratedDelta: number | null;
  largestBand: string | null;
  largestBandCount: number;
}

export const CalibrationCurveChart: React.FC<CalibrationCurveChartProps> = React.memo(({
  buckets,
  expandedBucketId,
  onSelectBucket,
  bestCalibratedBand,
  bestCalibratedDelta,
  largestBand,
  largestBandCount,
}) => {
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  // Ascending probability order for left-to-right reliability plot
  const orderedBuckets = useMemo(() => [...buckets].reverse(), [buckets]);
  const settledBuckets = useMemo(
    () => orderedBuckets.filter((b) => b.settledCount > 0),
    [orderedBuckets]
  );

  const activeBucket = useMemo(() => {
    const id = hoveredId ?? expandedBucketId;
    if (!id) return null;
    return orderedBuckets.find((b) => b.id === id) || null;
  }, [hoveredId, expandedBucketId, orderedBuckets]);

  if (settledBuckets.length === 0) return null;

  // Dynamic coordinate bounds snapped neatly to 10% increments
  const minDomain = Math.max(
    0,
    Math.floor(Math.min(...settledBuckets.map((b) => Math.min(b.avgPredictedProb, b.actualHitRate))) / 10) * 10 - 5
  );
  const clampedMin = Math.min(minDomain, 40);
  const maxDomain = 100;
  const domainSpan = Math.max(20, maxDomain - clampedMin);

  // SVG logical geometry (stretches smoothly via viewBox)
  const W = 760;
  const H = 176;
  const padL = 44;
  const padR = 20;
  const padT = 18;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xInset = 24;

  const yForPct = (pct: number) =>
    padT + plotH - ((Math.min(maxDomain, Math.max(clampedMin, pct)) - clampedMin) / domainSpan) * plotH;

  const xForIndex = (idx: number, total: number) => {
    if (total <= 1) return padL + plotW / 2;
    return padL + xInset + (idx / (total - 1)) * Math.max(1, plotW - xInset * 2);
  };

  const maxSample = Math.max(1, ...orderedBuckets.map((b) => b.sampleCount));

  const yTicks: number[] = [];
  const tickStep = domainSpan <= 40 ? 10 : 20;
  for (let v = Math.ceil(clampedMin / tickStep) * tickStep; v <= maxDomain; v += tickStep) {
    yTicks.push(v);
  }
  if (!yTicks.includes(maxDomain)) yTicks.push(maxDomain);

  // Polyline connecting actual hit rates & ideal predicted targets
  const actualPoints = orderedBuckets
    .map((b, i) => ({ b, x: xForIndex(i, orderedBuckets.length), i }))
    .filter(({ b }) => b.settledCount > 0);

  const actualPath = actualPoints
    .map(({ b, x }, idx) => `${idx === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${yForPct(b.actualHitRate).toFixed(1)}`)
    .join(' ');

  const idealPath = actualPoints
    .map(({ b, x }, idx) => `${idx === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${yForPct(b.avgPredictedProb).toFixed(1)}`)
    .join(' ');

  const dotColor = (tone: ComputedCalibrationBucket['calibrationTone']) => {
    if (tone === 'success' || tone === 'accent') return 'var(--status-success)';
    if (tone === 'warning') return 'var(--status-warning)';
    if (tone === 'danger') return 'var(--status-danger)';
    return 'var(--text-muted)';
  };

  const columnWidth = Math.min(44, Math.max(16, (plotW / Math.max(1, orderedBuckets.length)) * 0.45));

  return (
    <div className="rounded-2xl bg-theme-card border border-theme-subdued px-3.5 py-3 space-y-2">
      {/* Compact Header & Dynamic Readout */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 min-h-[1.5rem]">
        <div className="flex items-center gap-3 flex-wrap text-xs">
          <span className="font-semibold text-theme-main whitespace-nowrap">
            Calibration Curve
          </span>
          <span className="inline-flex items-center gap-1.5 text-theme-sub whitespace-nowrap">
            <span className="w-2.5 h-0.5 bg-theme-success inline-block rounded-full" aria-hidden="true" />
            Actual hit rate
          </span>
          <span className="inline-flex items-center gap-1.5 text-theme-dim whitespace-nowrap">
            <span
              className="w-3 border-t border-dashed border-[var(--text-muted)] inline-block"
              aria-hidden="true"
            />
            Model target
          </span>
        </div>

        <div className="text-xs text-theme-sub tabular-nums truncate">
          {activeBucket && activeBucket.settledCount > 0 ? (
            <span>
              <strong className="text-theme-main font-semibold">{activeBucket.rangeLabel}</strong>
              {' · '}
              Actual <strong className="text-theme-main">{activeBucket.actualHitRate.toFixed(1)}%</strong>
              {' vs '}
              Target {activeBucket.avgPredictedProb.toFixed(1)}%
              {' · '}
              <span
                className={
                  activeBucket.calibrationTone === 'success' || activeBucket.calibrationTone === 'accent'
                    ? 'text-theme-success font-semibold'
                    : activeBucket.calibrationTone === 'warning'
                    ? 'text-theme-warning font-semibold'
                    : activeBucket.calibrationTone === 'danger'
                    ? 'text-theme-danger font-semibold'
                    : 'text-theme-dim'
                }
              >
                {activeBucket.calibrationDelta >= 0 ? '+' : ''}
                {activeBucket.calibrationDelta.toFixed(1)}%
              </span>
              {' · '}
              {activeBucket.sampleCount.toLocaleString()} bets
            </span>
          ) : (
            <span>
              {bestCalibratedBand && bestCalibratedDelta !== null ? (
                <>
                  Tightest fit:{' '}
                  <strong className="text-theme-main font-semibold">{bestCalibratedBand}</strong>{' '}
                  ({bestCalibratedDelta >= 0 ? '+' : ''}
                  {bestCalibratedDelta.toFixed(1)}%)
                </>
              ) : null}
              {bestCalibratedBand && largestBand ? ' · ' : null}
              {largestBand ? (
                <>
                  Top volume:{' '}
                  <strong className="text-theme-main font-semibold">{largestBand}</strong>{' '}
                  ({largestBandCount.toLocaleString()})
                </>
              ) : null}
            </span>
          )}
        </div>
      </div>

      {/* Inline Responsive SVG Chart */}
      <div className="w-full overflow-hidden">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-auto max-h-[11.5rem] block select-none"
          role="img"
          aria-label="Calibration curve comparing predicted probability range against actual hit rate"
        >
          {/* Horizontal hairline gridlines */}
          {yTicks.map((val) => {
            const y = yForPct(val);
            return (
              <g key={val}>
                <line
                  x1={padL}
                  y1={y}
                  x2={W - padR}
                  y2={y}
                  stroke="var(--border-subdued)"
                  strokeWidth="1"
                />
                <text
                  x={padL - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  fill="var(--text-muted)"
                  fontSize="10"
                  className="tabular-nums"
                >
                  {val}%
                </text>
              </g>
            );
          })}

          {/* Subtle Sample Volume Bars along bottom */}
          {orderedBuckets.map((b, i) => {
            const x = xForIndex(i, orderedBuckets.length);
            const barH = b.sampleCount > 0 ? Math.max(4, (b.sampleCount / maxSample) * (plotH * 0.28)) : 0;
            const isActive = hoveredId === b.id || expandedBucketId === b.id;
            return (
              <rect
                key={`vol-${b.id}`}
                x={x - columnWidth / 2}
                y={padT + plotH - barH}
                width={columnWidth}
                height={barH}
                rx="3"
                fill={isActive ? 'var(--accent-default)' : 'var(--bg-subtle)'}
                fillOpacity={isActive ? 0.26 : 0.9}
                className="transition-opacity duration-150"
              />
            );
          })}

          {/* Dashed Model Target Line */}
          {idealPath && (
            <path
              d={idealPath}
              fill="none"
              stroke="var(--text-muted)"
              strokeWidth="1.25"
              strokeDasharray="4 4"
              strokeOpacity="0.85"
            />
          )}

          {/* Solid Actual Hit Rate Line */}
          {actualPath && (
            <path
              d={actualPath}
              fill="none"
              stroke="var(--status-success)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}

          {/* Interactive Data Points & X-axis labels */}
          {orderedBuckets.map((b, i) => {
            const x = xForIndex(i, orderedBuckets.length);
            const hasData = b.settledCount > 0;
            const yActual = hasData ? yForPct(b.actualHitRate) : padT + plotH;
            const yTarget = yForPct(b.avgPredictedProb);
            const isActive = hoveredId === b.id || expandedBucketId === b.id;

            return (
              <g
                key={b.id}
                tabIndex={hasData ? 0 : -1}
                role={hasData ? 'button' : undefined}
                aria-label={
                  hasData
                    ? `${b.rangeLabel}: actual ${b.actualHitRate.toFixed(1)}%, target ${b.avgPredictedProb.toFixed(1)}%, ${b.sampleCount} predictions`
                    : `${b.rangeLabel}: no settled predictions`
                }
                aria-pressed={expandedBucketId === b.id}
                className={hasData ? 'cursor-pointer focus:outline-none' : ''}
                onMouseEnter={() => hasData && setHoveredId(b.id)}
                onMouseLeave={() => setHoveredId(null)}
                onFocus={() => hasData && setHoveredId(b.id)}
                onBlur={() => setHoveredId(null)}
                onClick={() => hasData && onSelectBucket(b.id)}
                onKeyDown={(e) => {
                  if (hasData && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    onSelectBucket(b.id);
                  }
                }}
              >
                {/* Invisible generous hover/click target column */}
                <rect
                  x={x - Math.max(columnWidth / 2, 18)}
                  y={padT}
                  width={Math.max(columnWidth, 36)}
                  height={plotH + padB}
                  fill="transparent"
                />

                {/* Vertical gap stem between actual and target on active state */}
                {hasData && isActive && (
                  <line
                    x1={x}
                    y1={Math.min(yActual, yTarget)}
                    x2={x}
                    y2={Math.max(yActual, yTarget)}
                    stroke={dotColor(b.calibrationTone)}
                    strokeWidth="1.5"
                    strokeOpacity="0.6"
                  />
                )}

                {/* Target hollow marker */}
                {hasData && (
                  <circle
                    cx={x}
                    cy={yTarget}
                    r={isActive ? 3.5 : 2.5}
                    fill="var(--bg-card)"
                    stroke="var(--text-muted)"
                    strokeWidth="1.25"
                  />
                )}

                {/* Actual solid marker */}
                {hasData && (
                  <circle
                    cx={x}
                    cy={yActual}
                    r={isActive ? 5.5 : 4}
                    fill={dotColor(b.calibrationTone)}
                    stroke="var(--bg-card)"
                    strokeWidth="1.75"
                  />
                )}

                {/* X-Axis label */}
                <text
                  x={x}
                  y={H - 8}
                  textAnchor="middle"
                  fill={isActive ? 'var(--text-primary)' : 'var(--text-muted)'}
                  fontWeight={isActive ? '600' : '400'}
                  fontSize="10"
                  className="tabular-nums"
                >
                  {b.shortLabel}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
});

CalibrationCurveChart.displayName = 'CalibrationCurveChart';
