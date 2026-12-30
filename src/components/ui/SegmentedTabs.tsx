import React from 'react';

export interface SegmentedTabItem<T extends string = string> {
  id: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  count?: number | string;
  buttonId?: string;
}

export interface SegmentedTabsProps<T extends string = string> {
  items: SegmentedTabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  variant?: 'card' | 'subtle' | 'pill';
  size?: 'xs' | 'sm' | 'md';
  fullWidth?: boolean;
  className?: string;
  ariaLabel?: string;
}

export function SegmentedTabs<T extends string = string>({
  items,
  value,
  onChange,
  variant = 'subtle',
  size = 'sm',
  fullWidth = false,
  className = '',
  ariaLabel = 'Tabs',
}: SegmentedTabsProps<T>) {
  const isPill = variant === 'pill';
  const containerRadiusCls = isPill ? 'rounded-full' : 'rounded-xl';

  const containerBg =
    variant === 'card'
      ? `bg-theme-card border border-theme-subdued p-[0.1875rem] ${containerRadiusCls}`
      : `bg-theme-subtle border border-theme-subdued p-[0.1875rem] ${containerRadiusCls}`;

  const containerSize =
    size === 'xs'
      ? 'h-[1.875rem] min-h-[1.875rem]'
      : size === 'md'
      ? 'h-[2.45rem] min-h-[2.45rem]'
      : 'h-[2.2rem] min-h-[2.2rem]';

  const btnHeight =
    size === 'xs'
      ? 'h-full px-2 text-xs'
      : size === 'md'
      ? 'h-full px-3 sm:px-4 text-sm'
      : 'h-full px-2.5 sm:px-3 text-sm';

  const tabRadiusCls = isPill ? 'rounded-full' : 'rounded-lg';
  const countRadiusCls = isPill ? 'rounded-full' : 'rounded-md';

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`flex items-center gap-0.5 overflow-x-auto no-scrollbar flex-nowrap font-sans ${containerSize} ${containerBg} ${
        fullWidth ? 'w-full' : 'shrink-0'
      } ${className}`}
    >
      {items.map((item) => {
        const isActive = value === item.id;
        return (
          <button
            key={item.id}
            id={item.buttonId}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(item.id)}
            className={`${
              fullWidth ? 'flex-1 min-w-0' : 'shrink-0'
            } ${btnHeight} ${tabRadiusCls} transition-[background-color,color,box-shadow,transform] duration-150 whitespace-nowrap cursor-pointer flex items-center justify-center gap-1.5 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
              isActive
                ? 'bg-theme-card text-theme-main border border-theme-subdued shadow-theme-sm font-semibold'
                : 'border border-transparent text-theme-dim hover:text-theme-main font-medium'
            }`}
          >
            <span className="whitespace-nowrap truncate">{item.label}</span>
            {item.count !== undefined && (
              <span
                className={`${
                  size === 'xs' ? 'h-[0.9375rem] min-w-[0.9375rem] px-1 text-[0.5625rem]' : 'h-[1.125rem] min-w-[1.125rem] px-1.5 text-2xs'
                } ${countRadiusCls} inline-flex items-center justify-center leading-none tabular-nums font-medium shrink-0 ${
                  isActive
                    ? 'bg-theme-subtle text-theme-main'
                    : 'bg-theme-card/70 text-theme-dim'
                }`}
              >
                {item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
