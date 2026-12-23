import React from 'react';

export interface SettingsSectionProps {
  title: string;
  description?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  tone?: 'default' | 'danger';
  className?: string;
}

export const SettingsSection: React.FC<SettingsSectionProps> = ({
  title,
  description,
  action,
  children,
  tone = 'default',
  className = '',
}) => (
  <section className={`space-y-2.5 ${className}`}>
    <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2 px-0.5">
      <div className="min-w-0">
        <h2
          className={`text-sm font-semibold tracking-[-0.015em] ${
            tone === 'danger' ? 'text-theme-danger' : 'text-theme-main'
          }`}
        >
          {title}
        </h2>
        {description && (
          <p className="text-xs text-theme-sub mt-0.5 leading-relaxed">{description}</p>
        )}
      </div>
      {action && <div className="shrink-0 flex items-center gap-2">{action}</div>}
    </div>
    <div
      className={`rounded-2xl bg-theme-card border overflow-hidden divide-y divide-[var(--border-subdued)] ${
        tone === 'danger' ? 'border-[color-mix(in_srgb,var(--status-danger)_28%,transparent)]' : 'border-theme-subdued'
      }`}
    >
      {children}
    </div>
  </section>
);

export interface SettingsRowProps {
  label: React.ReactNode;
  description?: React.ReactNode;
  meta?: React.ReactNode;
  control?: React.ReactNode;
  icon?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}

export const SettingsRow: React.FC<SettingsRowProps> = ({
  label,
  description,
  meta,
  control,
  icon,
  children,
  className = '',
}) => (
  <div className={`px-4 py-3.5 sm:px-5 sm:py-4 ${className}`}>
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div className="flex items-start gap-3 min-w-0 flex-1">
        {icon && (
          <div className="w-8 h-8 rounded-xl bg-theme-subtle text-theme-sub flex items-center justify-center shrink-0 mt-0.5">
            {icon}
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-theme-main">{label}</span>
            {meta}
          </div>
          {description && (
            <p className="text-xs text-theme-sub mt-0.5 leading-relaxed">{description}</p>
          )}
        </div>
      </div>
      {control && <div className="shrink-0 flex items-center gap-2">{control}</div>}
    </div>
    {children && <div className="mt-3">{children}</div>}
  </div>
);

export interface SettingsToggleProps {
  id?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
  stateLabel?: string;
}

export const SettingsToggle: React.FC<SettingsToggleProps> = ({
  id,
  checked,
  onChange,
  disabled = false,
  label,
  stateLabel,
}) => (
  <div className="inline-flex items-center gap-2.5 shrink-0">
    {stateLabel && (
      <span
        className={`text-xs font-medium tabular-nums select-none ${
          checked ? 'text-theme-primary' : 'text-theme-dim'
        }`}
      >
        {stateLabel}
      </span>
    )}
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-card)] disabled:opacity-50 disabled:cursor-not-allowed ${
        checked ? 'bg-theme-primary' : 'bg-theme-subtle border border-theme'
      }`}
    >
      <span
        className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-sm transition-transform duration-150 ${
          checked ? 'translate-x-5' : 'translate-x-0'
        }`}
      />
    </button>
  </div>
);

export interface SettingsMetricItem {
  label: string;
  value: React.ReactNode;
  sublabel?: string;
  tone?: 'default' | 'accent';
}

export interface SettingsMetricStripProps {
  items: SettingsMetricItem[];
  columns?: 3 | 4;
}

export const SettingsMetricStrip: React.FC<SettingsMetricStripProps> = ({
  items,
  columns = 4,
}) => {
  const gridCols =
    columns === 3
      ? 'grid-cols-2 sm:grid-cols-3'
      : 'grid-cols-2 sm:grid-cols-4';

  return (
    <div className={`grid ${gridCols} divide-x divide-y divide-[var(--border-subdued)] bg-theme-card`}>
      {items.map((item) => (
        <div key={item.label} className="px-4 py-3.5 sm:px-5 min-w-0">
          <div className="text-xs font-medium text-theme-dim truncate">{item.label}</div>
          <div
            className={`text-lg font-semibold tabular-nums tracking-[-0.02em] mt-1 truncate ${
              item.tone === 'accent' ? 'text-theme-primary' : 'text-theme-main'
            }`}
          >
            {item.value}
          </div>
          {item.sublabel && (
            <div className="text-2xs text-theme-sub tabular-nums mt-0.5 truncate">
              {item.sublabel}
            </div>
          )}
        </div>
      ))}
    </div>
  );
};
