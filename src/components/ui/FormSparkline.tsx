import React from 'react';
import { Minus, TrendingDown, TrendingUp } from 'lucide-react';
import { TeamFormTrendSummary } from '../../core/types.js';

export interface FormSparklineProps {
  trend: TeamFormTrendSummary;
  teamName?: string;
  size?: 'xs' | 'sm';
  className?: string;
}

export const FormSparkline: React.FC<FormSparklineProps> = ({
  trend,
  teamName,
  size = 'sm',
  className = '',
}) => {
  const { points, results, direction, label } = trend;
  if (!points || points.length < 2) {
    return null;
  }

  const width = size === 'xs' ? 22 : 26;
  const height = size === 'xs' ? 10 : 12;
  const padX = 2;
  const padY = 2;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const coords = points.map((val, idx) => {
    const x = padX + (idx / Math.max(1, points.length - 1)) * innerW;
    const clampedVal = Math.max(0, Math.min(100, val));
    const y = padY + (1 - clampedVal / 100) * innerH;
    return {
      x: Number(x.toFixed(1)),
      y: Number(y.toFixed(1)),
    };
  });

  const polylinePoints = coords.map((c) => `${c.x},${c.y}`).join(' ');
  const lastPoint = coords[coords.length - 1];

  const toneClass =
    direction === 'UP'
      ? 'text-theme-success'
      : direction === 'DOWN'
      ? 'text-theme-danger'
      : 'text-theme-sub';

  const sequenceText = results.join('-');
  const tooltipText = `${teamName ? `${teamName} · ` : ''}Last ${results.length}: ${sequenceText} (${label})`;

  return (
    <span
      className={`inline-flex items-center gap-0.5 shrink-0 select-none ${toneClass} ${className}`}
      title={tooltipText}
      aria-label={tooltipText}
      role="img"
    >
      <svg
        viewBox={`0 0 ${width} ${height}`}
        fill="none"
        aria-hidden="true"
        className="overflow-visible shrink-0"
        style={{
          width: `${width / 16}rem`,
          height: `${height / 16}rem`,
        }}
      >
        <polyline
          fill="none"
          stroke="currentColor"
          strokeWidth={1.4}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeOpacity={0.85}
          points={polylinePoints}
        />
        <circle
          cx={lastPoint.x}
          cy={lastPoint.y}
          r={1.5}
          fill="currentColor"
        />
      </svg>
      {direction === 'UP' ? (
        <TrendingUp className={size === 'xs' ? 'w-2.5 h-2.5 shrink-0' : 'w-3 h-3 shrink-0'} aria-hidden="true" />
      ) : direction === 'DOWN' ? (
        <TrendingDown className={size === 'xs' ? 'w-2.5 h-2.5 shrink-0' : 'w-3 h-3 shrink-0'} aria-hidden="true" />
      ) : (
        <Minus className={size === 'xs' ? 'w-2.5 h-2.5 shrink-0 opacity-75' : 'w-3 h-3 shrink-0 opacity-75'} aria-hidden="true" />
      )}
    </span>
  );
};
